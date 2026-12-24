"""Real Postgres and real git; only the models are replaced."""

import json
import subprocess

import pytest
from fastapi.testclient import TestClient

from app import answer, db, indexer, llm, main, search
from tests.conftest import fake_embed

pytestmark = pytest.mark.usefixtures("database")


@pytest.fixture(autouse=True)
def fakes(monkeypatch):
    embedded = []

    def embed(texts):
        embedded.extend(texts)
        return fake_embed(texts)

    monkeypatch.setattr(llm, "embed", embed)
    main._recent.clear()
    return embedded


@pytest.fixture
def origin(tmp_path):
    """A small git repo to index, and a function that commits changes to it."""
    def commit(**files):
        for name, text in files.items():
            path = tmp_path / f"{name}.py"
            path.unlink(missing_ok=True) if text is None else path.write_text(text, "utf-8")
        for args in (["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]):
            subprocess.run(["git", *args], cwd=tmp_path, check=True)

    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    return str(tmp_path), commit


def run_jobs():
    while indexer.run_next_job():
        pass


def test_reindexing_only_touches_changed_files(origin, fakes):
    url, commit = origin
    commit(login="def check_password(): pass", cart="def add_item(): pass", old="def gone(): pass")
    repo_id = indexer.enqueue(url)
    run_jobs()
    assert search.keyword_search(repo_id, "where is the password checked")[0]["path"] == "login.py"

    fakes.clear()
    commit(cart="def remove_item(): pass", old=None)
    assert indexer.enqueue(url) == repo_id
    run_jobs()
    assert len(fakes) == 1 and "remove_item" in fakes[0]
    assert {r["path"] for r in db.query("SELECT path FROM files WHERE repo_id = %s", (repo_id,))} == {"login.py", "cart.py"}


def test_a_repo_is_queued_once_and_failures_are_reported(tmp_path):
    url = str(tmp_path / "missing")
    repo_id = indexer.enqueue(url)
    indexer.enqueue(url)
    assert len(db.query("SELECT 1 FROM jobs WHERE repo_id = %s", (repo_id,))) == 1
    run_jobs()
    job = db.query("SELECT status, progress FROM jobs WHERE repo_id = %s", (repo_id,))[0]
    assert job["status"] == "failed" and "git fetch failed" in job["progress"]


def test_ask_streams_caches_and_forgets_after_an_update(origin, monkeypatch):
    url, commit = origin
    commit(login="def check_password(): pass")
    repo_id = indexer.enqueue(url)
    run_jobs()
    calls = []

    def chat(messages, tools=None):
        calls.append(messages)
        yield {"message": {"content": "In login.py "}}
        yield {"message": {"content": "[1]"}, "done": True, "prompt_eval_count": 5, "eval_count": 2}

    monkeypatch.setattr(llm, "chat", chat)
    client = TestClient(main.app)  # no "with", so the background worker stays off

    def ask():
        r = client.post("/api/ask", json={"repo_id": repo_id, "question": "Where is the password checked?"})
        assert r.status_code == 200
        return [json.loads(line) for line in r.text.splitlines()]

    first, second = ask(), ask()
    assert answer.collect(first)["text"] == answer.collect(second)["text"] == "In login.py [1]"
    assert answer.collect(second)["sources"][0]["path"] == "login.py"
    assert not first[-1]["cached"] and second[-1]["cached"] and len(calls) == 1
    stats = client.get("/api/stats").json()
    assert stats["requests"] == 2 and stats["cache_hit_percent"] == 50 and stats["tokens_in"] == 5

    commit(login="def check_password(): return 1")
    indexer.enqueue(url)
    run_jobs()
    assert not ask()[-1]["cached"]


def test_agent_uses_tools_then_answers_and_cannot_read_outside_the_repo(origin, monkeypatch):
    url, commit = origin
    commit(login="def check_password(): pass")
    repo_id = indexer.enqueue(url)
    run_jobs()
    call = lambda name, **args: {"function": {"name": name, "arguments": args}}
    turns = iter([
        {"tool_calls": [call("search_code", query="password"), call("read_file")]},
        {"tool_calls": [call("read_file", path="../../pg/pg_hba.conf"), call("read_file", path="login.py", start_line=99)]},
        {"content": "It is in login.py [1]"},
    ])
    seen = []

    def chat(messages, tools=None):
        seen.append([m["content"] for m in messages if m["role"] == "tool"])
        yield {"message": next(turns), "done": True}

    monkeypatch.setattr(llm, "chat", chat)
    result = answer.collect(answer._agent(repo_id, "Where?", answer.Sources()))
    assert result["text"] == "It is in login.py [1]" and len(result["steps"]) == 4
    assert "check_password" in seen[-1][0]
    assert seen[-1][1].startswith("Bad arguments")
    assert seen[-1][2].startswith("No such file")
    assert "check_password" in seen[-1][3]


def test_impact_api_and_find_usages_cite_the_calling_line(index_files):
    repo_id = index_files({"a.py": "def save():\n    pass\n", "b.py": "from a import save\n\ndef run():\n    save()\n"})
    client = TestClient(main.app)
    symbol = client.get(f"/api/repos/{repo_id}/symbols", params={"q": "save"}).json()[0]
    users = client.get(f"/api/repos/{repo_id}/impact", params={"symbol_id": symbol["id"]}).json()
    assert [(u["path"], u["line"], u["symbol"], u["code"], u["confirmed"]) for u in users] == [
        ("b.py", 1, None, "from a import save", True), ("b.py", 4, "run", "save()", True)]
    assert client.get(f"/api/repos/{repo_id}/impact", params={"path": "a.py"}).json()[0]["path"] == "b.py"
    assert client.get(f"/api/repos/{repo_id}/impact").status_code == 422
    assert len(client.get(f"/api/repos/{repo_id}/graph").json()["links"]) == 1

    text = answer._run_tool(repo_id, "find_usages", {"name": "save"}, answer.Sources())
    assert "Confirmed. run (call, line 4)" in text and "[2] b.py" in text


def test_a_named_function_is_found_first(index_files):
    repo_id = index_files({f"f{i}.py": f"def thing_{i}():\n    pass\n" for i in range(12)})
    assert search.search(repo_id, "What does thing_7 do?")[0]["path"] == "f7.py"


def test_agent_is_forced_to_stop(monkeypatch):
    offered = []

    def chat(messages, tools=None):
        offered.append(bool(tools))
        looping = {"tool_calls": [{"function": {"name": "list_files", "arguments": {"text": ""}}}]}
        yield {"message": looping if tools else {"content": "Best guess"}, "done": True}

    monkeypatch.setattr(llm, "chat", chat)
    assert answer.collect(answer._agent(0, "Loop?", answer.Sources()))["text"] == "Best guess"
    assert offered == [True] * answer.MAX_AGENT_STEPS + [False]


def test_api_rejects_bad_input():
    client = TestClient(main.app)
    assert client.post("/api/repos", json={"url": "file:///etc"}).status_code == 422
    assert client.post("/api/ask", json={"repo_id": 99999, "question": "Anything?"}).status_code == 404
    assert client.get("/").status_code == 200
