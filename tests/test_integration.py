"""Real Postgres and real git; only the models are replaced."""

import io
import json
import subprocess
import threading
import time
import zipfile

import httpx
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


def test_an_uploaded_folder_is_indexed_and_the_same_name_replaces_it(fakes):
    client = TestClient(main.app)
    send = lambda files: client.put("/api/uploads", params={"name": "shop <1>"}, json=files)
    repo_id = send({"shop/.gitignore": "cart.py", "shop/cart.py": "def add_item(): pass", "shop/a/pay.py": "from cart import add_item\nadd_item()",
                    "shop/logo.png": "x", "shop/node_modules/x.js": "x"}).json()["id"]
    assert send({"a.py": "x = 1"}).status_code == 422  # the first one is still waiting
    run_jobs()
    repo = next(r for r in client.get("/api/repos").json() if r["id"] == repo_id)
    assert (repo["url"], repo["status"], repo["files"]) == ("upload:shop 1", "done", 2)
    assert client.get(f"/api/repos/{repo_id}/file", params={"path": "a/pay.py"}).json()["text"].startswith("from cart")
    assert client.get(f"/api/repos/{repo_id}/file", params={"path": "../1/a.py"}).status_code == 404
    assert client.get(f"/api/repos/{repo_id}/impact", params={"path": "cart.py"}).json()[0]["path"] == "a/pay.py"

    fakes.clear()
    assert send({"shop/cart.py": "def add_item(): pass", "shop/new.py": "def fresh(): pass"}).json()["id"] == repo_id
    run_jobs()
    assert len(fakes) == 1 and "fresh" in fakes[0]
    assert {r["path"] for r in db.query("SELECT path FROM files WHERE repo_id = %s", (repo_id,))} == {"cart.py", "new.py"}

    indexer.enqueue("upload:shop 1")
    assert client.delete(f"/api/repos/{repo_id}").status_code == 409  # a job is waiting
    run_jobs()
    assert client.delete(f"/api/repos/{repo_id}").status_code == 204
    assert not indexer.repo_dir(repo_id).exists() and not indexer._upload_file(repo_id).exists()
    assert not db.query("SELECT 1 FROM chunks WHERE repo_id = %s", (repo_id,))


def test_a_hostile_zip_cannot_write_outside_its_folder():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        for path in ("ok/main.py", "../evil.py", "/evil.py", "C:/evil.py", "ok/../../evil.py", "..\\evil.py", "ok/.git/hooks/evil.sh",
                     "GIT~1/evil.py", "ok/nul.py", "ok/a.py:evil.py", "ok/main.py./evil.py"):
            z.writestr(path, "x = 1")
        z.writestr("ok/huge.py", "x" * (indexer.MAX_FILE_BYTES + 1))
    client = TestClient(main.app)
    put = lambda body: client.put("/api/uploads", params={"name": "zip"}, content=body, headers={"Content-Type": "application/zip"})
    repo_id = put(data.getvalue()).json()["id"]
    run_jobs()
    assert [r["path"] for r in db.query("SELECT path FROM files WHERE repo_id = %s", (repo_id,))] == ["main.py"]
    assert not list(indexer.config.DATA_DIR.rglob("*evil*"))
    assert put(b"not a zip").status_code == 422
    assert client.put("/api/uploads", params={"name": "x"}, json={"a.py": 1}).status_code == 422


def test_an_upload_over_the_limit_is_refused(monkeypatch):
    monkeypatch.setattr(indexer, "MAX_UPLOAD_BYTES", 10)
    assert TestClient(main.app).put("/api/uploads", params={"name": "x"}, json={"a.py": "x" * 50}).status_code == 413


def test_the_graph_follows_changes_and_deletions(origin):
    url, commit = origin

    def links():
        run_jobs()
        return {(r["a"], r["b"], r["line"]) for r in db.query(
            """SELECT a.path AS a, b.path AS b, e.line FROM edges e JOIN files a ON a.id = e.from_file
               JOIN files b ON b.id = e.to_file WHERE e.repo_id = %s""", (repo_id,))}

    commit(a="def f(): pass", b="from a import f\nf()", c="from b import f", broken="def oops(:\n  (")
    repo_id = indexer.enqueue(url)
    assert links() == {("b.py", "a.py", 1), ("b.py", "a.py", 2), ("c.py", "a.py", 1)}  # c gets f through b
    assert db.query("SELECT 1 FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.path = 'broken.py' AND c.repo_id = %s", (repo_id,))

    commit(b="def f(): pass")  # c.py did not change, but what its import means did
    indexer.enqueue(url)
    assert links() == {("c.py", "b.py", 1)}

    commit(b=None)
    indexer.enqueue(url)
    assert links() == set()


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


def test_the_reader_level_the_guided_path_and_file_questions(index_files, monkeypatch):
    repo_id = index_files({"README.md": "# Shop\nSells tea.", "shop/cart.py": "def add_item(): pass", "shop/pay.py": "from shop.cart import add_item\nadd_item()",
                           "shop/__init__.py": "", "tests/test_cart.py": "x = 1"})
    db.query("UPDATE repos SET commit = 'abc' WHERE id = %s", (repo_id,))
    prompts = []

    def chat(messages, tools=None):
        prompts.append([m["content"] for m in messages])
        yield {"message": {"content": "Tea [1]"}, "done": True}

    monkeypatch.setattr(llm, "chat", chat)
    client = TestClient(main.app)
    ask = lambda **body: client.post("/api/ask", json={"repo_id": repo_id, **body})
    assert ask(step=1, level="beginner").status_code == 200
    rules, question = prompts[-1]
    assert "never written code" in rules and "Sells tea." in question and "* `shop`: 3 files" in question and "* `tests`" in question
    assert question.index("`shop`") < question.index("`tests`") and "shop/cart.py (used by 1 files)" in question

    ask(step=1, level="developer")
    ask(step=1, level="beginner")
    assert len(prompts) == 2 and "a developer" in prompts[-1][0]  # each level has its own answer, and is asked only once

    ask(path="shop/cart.py")
    assert "def add_item" in prompts[-1][1] and "1 files use shop/cart.py directly: shop/pay.py" in prompts[-1][1]
    assert [ask(path="../secret").status_code, ask().status_code, ask(step=9).status_code, ask(question="What?", level="x").status_code] == [404, 422, 422, 422]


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


def test_find_usages_does_not_hide_callers_beyond_the_limit(index_files):
    callers = "\n".join(f"def user_{i}():\n    save()\n" for i in range(answer.MAX_USAGES + 3))
    repo_id = index_files({"a.py": f"def save():\n    pass\n\n{callers}"})
    text = answer._run_tool(repo_id, "find_usages", {"name": "save"}, answer.Sources())
    assert all(f"user_{i} " in text for i in range(answer.MAX_USAGES + 3))


def test_the_agent_gets_the_callers_when_the_question_asks_for_them(index_files, monkeypatch):
    repo_id = index_files({"a.py": "class Signer:\n    def save(self): pass\n", "b.py": "from a import Signer\n\ndef run():\n    Signer()\n"})
    prompts = []

    def chat(messages, tools=None):
        prompts.append(messages[-1]["content"])
        yield {"message": {"content": "b.py"}, "done": True}

    monkeypatch.setattr(llm, "chat", chat)
    ask = lambda question: answer.collect(answer._agent(repo_id, question, answer.Sources()))["steps"]
    assert ask("What depends on the Signer class?")[0]["args"] == {"name": "Signer"} and "Confirmed. run (call, line 4)" in prompts[-1]
    assert not ask("What does Signer do?") and not ask("Which Things are used?")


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
    assert client.get("/app.js").headers["cache-control"] == "no-cache"


def test_a_job_interrupted_by_a_crash_runs_after_a_restart(origin):
    url, commit = origin
    commit(a="def f(): pass")
    repo_id = indexer.enqueue(url)
    db.query("UPDATE jobs SET status = 'running' WHERE repo_id = %s", (repo_id,))  # as a crash leaves it
    stop = threading.Event()
    worker = indexer.start_worker(stop)
    for _ in range(100):
        status = db.query("SELECT status FROM jobs WHERE repo_id = %s", (repo_id,))[0]["status"]
        if status == "done":
            break
        time.sleep(0.1)
    stop.set()
    worker.join()
    assert status == "done"


def test_a_question_without_ollama_gets_a_clear_error(index_files, monkeypatch):
    repo_id = index_files({"a.py": "def save(): pass"})
    monkeypatch.setattr(llm, "client", httpx.Client(base_url="http://127.0.0.1:9"))  # nothing listens there
    lines = TestClient(main.app).post("/api/ask", json={"repo_id": repo_id, "question": "What is saved?"}).text.splitlines()
    assert json.loads(lines[-1])["type"] == "error" and "Cannot reach Ollama" in lines[-1]
