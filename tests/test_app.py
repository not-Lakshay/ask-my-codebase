import pytest
from fastapi import HTTPException

from app import main
from app.answer import Sources, collect
from app.chunking import MAX_LINES, OVERLAP, chunk_file
from app.graph import find_cycles
from app.indexer import clean_url, search_words
from app.parsing import parse
from app.search import fuse, names_in


def chunks_of(path, code):
    return chunk_file(code, parse(path, code).definitions)


def test_python_is_split_by_function_and_no_line_is_lost():
    code = "import os\n\n@cache\ndef a():\n    return 1\n\nclass B:\n    def c(self):\n        pass\n\nprint(1)"
    chunks = chunks_of("x.py", code)
    assert [(c.symbol, c.start, c.end) for c in chunks] == [("", 1, 2), ("a", 3, 5), ("B", 7, 9), ("", 10, 11)]


def test_large_class_is_opened_into_methods():
    body = "\n".join(f"        x = {i}" for i in range(50))
    chunks = chunks_of("x.py", f"class Big:\n    y = 1\n    def a(self):\n{body}\n    def b(self):\n{body}")
    assert [c.symbol for c in chunks] == ["Big", "Big.a", "Big.b"]


def test_windows_overlap_and_cover_everything():
    chunks = chunks_of("notes.md", "\n".join(f"line {i}" for i in range(1, 201)))
    assert chunks[0].end == MAX_LINES
    assert chunks[1].start == MAX_LINES + 1 - OVERLAP
    assert chunks[-1].end == 200


def test_broken_and_empty_files_do_not_fail():
    assert chunks_of("x.py", "def broken(:\n\ndef fine():\n    pass")[-1].end == 4
    assert chunks_of("x.py", "") == []


def test_only_github_urls_are_accepted():
    assert clean_url(" https://github.com/pallets/flask.git ") == "https://github.com/pallets/flask"
    for bad in ("--upload-pack=x", "file:///c:/x", "http://github.com/a/b", "https://github.com/a/..",
                "https://github.com.evil.com/a/b", "https://github.com/a/b/tree/main", "https://github.com/a/b\n-x"):
        with pytest.raises(ValueError):
            clean_url(bad)


def test_identifiers_are_split_into_words():
    assert {"Session", "Mixin", "open", "session", "HTTP", "Error"} <= set(search_words("SessionMixin open_session HTTPError").split())


def test_fusion_prefers_results_found_by_both():
    a, b, c = {"id": 1}, {"id": 2}, {"id": 3}
    assert fuse([a, b], [b, c])[0] == b


def test_a_source_keeps_its_number():
    row = {"path": "a.py", "symbol": "f", "start_line": 1, "end_line": 2, "content": "x"}
    sources = Sources()
    sources.add(row)
    sources.add({**row, "path": "b.py"})
    assert sources.add(row).startswith("[1] a.py")
    assert len(sources.items) == 2


def test_text_before_a_tool_call_is_not_the_answer():
    events = [{"type": "token", "text": "Let me look"}, {"type": "step", "tool": "search_code", "args": {}},
              {"type": "token", "text": "It is in a.py"}]
    assert collect(events)["text"] == "It is in a.py"


def test_rate_limit_blocks_then_recovers(monkeypatch):
    class Client:
        host = "test-client"

    class Request:
        client = Client
        headers = {}

    now = [1000.0]
    monkeypatch.setattr(main.time, "monotonic", lambda: now[0])
    for _ in range(main.config.RATE_LIMIT_PER_MINUTE):
        main.rate_limit(Request)
    with pytest.raises(HTTPException) as e:
        main.rate_limit(Request)
    assert e.value.status_code == 429
    now[0] += 61
    main.rate_limit(Request)


def parsed(path, code):
    found = parse(path, code)
    return found, {(r.kind, r.target, r.name, r.alias, r.when) for r in found.refs}


def test_python_structure():
    found, refs = parsed("a.py", """
import os.path as p
from ..core import save as store, Base
if TYPE_CHECKING:
    from .types import Row

@cached
class Child(Base, mixins.Extra):
    size = 1
    # explains run
    def run(self, helper):
        from .late import thing
        self.stop()
        helper()
        helper.go()
        store()
""")
    assert [(d.qualname, d.kind, d.start, d.end) for d in found.definitions] == [("Child", "class", 7, 16), ("Child.run", "method", 10, 16)]
    assert refs == {
        ("import", "os.path", None, "p", "load"), ("import", "..core", "save", "store", "load"),
        ("import", "..core", "Base", "Base", "load"), ("import", ".types", "Row", "Row", "typing"),
        ("import", ".late", "thing", "thing", "lazy"), ("inherit", "Base", None, None, "load"),
        ("inherit", "mixins.Extra", None, None, "load"), ("call", "cached", None, None, "load"),
        ("call", "self.stop", None, None, "load"), ("call", "store", None, None, "load"),
        ("call", "?.go", None, None, "load"),  # helper is a parameter, so nobody knows what it is
    }


def test_a_reassigned_name_is_not_trusted():
    _, refs = parsed("a.py", "class A:\n    def make(cls):\n        cls.setup()\n    def other(self):\n        cls = pick()\n        return cls()")
    assert refs == {("call", "cls.setup", None, None, "load"), ("call", "pick", None, None, "load")}


def test_javascript_structure():
    found, refs = parsed("a.jsx", """
import React, { useState as state } from 'react'
import * as api from './api'
export { x } from './x'
const { a, b: c } = require('./lib'), d = require('./lib').d
/** Shows a page. */
export default class Page extends React.Component {
  load = () => { api.get(); this.go() }
  render() { return <div><Button /></div> }
}
const twice = n => n(n)
app.use = function use() { new Thing() }
module.exports = twice
""")
    assert [(d.qualname, d.start) for d in found.definitions] == [("Page", 6), ("Page.load", 8), ("Page.render", 9), ("twice", 11), ("app.use", 12)]
    assert refs == {
        ("import", "react", "default", "React", "load"), ("import", "react", "useState", "state", "load"),
        ("import", "./api", None, "api", "load"), ("import", "./x", "x", "x", "load"),
        ("import", "./lib", "a", "a", "load"), ("import", "./lib", "b", "c", "load"), ("import", "./lib", "d", "d", "load"),
        ("inherit", "React.Component", None, None, "load"), ("call", "api.get", None, None, "load"),
        ("call", "this.go", None, None, "load"), ("call", "Button", None, None, "load"), ("call", "Thing", None, None, "load"),
        ("export", "Page", None, None, "load"), ("export", "twice", None, None, "load"),
    }


def test_cycles():
    assert find_cycles([(1, 2), (2, 3), (3, 1), (3, 4), (5, 6), (6, 5), (7, 1)]) == [[1, 2, 3], [5, 6]]
    assert find_cycles([(1, 2), (1, 3), (2, 3)]) == []
    assert find_cycles([(i, i + 1) for i in range(5000)] + [(5000, 0)]) == [list(range(5001))]


def test_only_code_like_words_count_as_names():
    assert names_in("What does open_session do in Config.from_file and MethodView?") == ["open_session", "Config.from_file", "MethodView"]
    assert names_in("How do I run the app and flash a message?") == []
    assert names_in("flash") == ["flash"] and names_in("what is run() for") == ["run"]
