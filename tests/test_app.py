import pytest
from fastapi import HTTPException

from app import main
from app.answer import Sources, collect
from app.chunking import MAX_LINES, OVERLAP, chunk_file
from app.indexer import clean_url, search_words
from app.search import fuse


def test_python_is_split_by_function_and_no_line_is_lost():
    code = "import os\n\n@cache\ndef a():\n    return 1\n\nclass B:\n    def c(self):\n        pass\n\nprint(1)"
    chunks = chunk_file("x.py", code)
    assert [(c.symbol, c.start, c.end) for c in chunks] == [("", 1, 2), ("a", 3, 5), ("B", 7, 9), ("", 10, 11)]


def test_large_class_is_opened_into_methods():
    body = "\n".join(f"        x = {i}" for i in range(50))
    chunks = chunk_file("x.py", f"class Big:\n    y = 1\n    def a(self):\n{body}\n    def b(self):\n{body}")
    assert [c.symbol for c in chunks] == ["Big", "Big.a", "Big.b"]


def test_windows_overlap_and_cover_everything():
    chunks = chunk_file("notes.md", "\n".join(f"line {i}" for i in range(1, 201)))
    assert chunks[0].end == MAX_LINES
    assert chunks[1].start == MAX_LINES + 1 - OVERLAP
    assert chunks[-1].end == 200


def test_broken_python_falls_back_to_windows():
    assert chunk_file("x.py", "def broken(:\n")[0].symbol == ""
    assert chunk_file("x.py", "") == []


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

    now = [1000.0]
    monkeypatch.setattr(main.time, "monotonic", lambda: now[0])
    for _ in range(main.config.RATE_LIMIT_PER_MINUTE):
        main.rate_limit(Request)
    with pytest.raises(HTTPException) as e:
        main.rate_limit(Request)
    assert e.value.status_code == 429
    now[0] += 61
    main.rate_limit(Request)
