"""What changes when the app is public: private projects, limits, room, and the online AI format."""

import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import answer, config, db, indexer, llm, main
from tests.conftest import fake_embed

pytestmark = pytest.mark.usefixtures("database")


@pytest.fixture
def public(monkeypatch):
    monkeypatch.setattr(config, "PUBLIC", True)
    monkeypatch.setattr(llm, "embed", fake_embed)
    main._recent.clear()
    db.query("DELETE FROM repos")
    db.query("DELETE FROM daily")


def browser():
    client = TestClient(main.app, base_url="https://testserver")
    client.get("/")
    return client


def upload(client, name="shop", files=None):
    return client.put("/api/uploads", params={"name": name}, json=files or {"a.py": "def save(): pass", "b.py": "from a import save\nsave()"})


def run_jobs():
    while indexer.run_next_job():
        pass


def test_visitors_cannot_see_or_touch_each_others_projects(public):
    ann, bob = browser(), browser()
    mine = upload(ann).json()["id"]
    theirs = upload(bob).json()["id"]  # the same name, yet a different project
    run_jobs()
    assert mine != theirs and [r["id"] for r in ann.get("/api/repos").json()] == [mine]

    paths = [f"/api/repos/{mine}/{rest}" for rest in ("graph", "symbols?q=save", "impact?path=a.py", "file?path=a.py")]
    assert [ann.get(p).status_code for p in paths] == [200] * 4
    assert [bob.get(p).status_code for p in paths] == [404] * 4
    assert bob.post("/api/ask", json={"repo_id": mine, "question": "What is saved?"}).status_code == 404
    assert bob.delete(f"/api/repos/{mine}").status_code == 404
    assert ann.delete(f"/api/repos/{mine}").status_code == 204


def test_a_browser_without_an_id_is_turned_away_and_an_id_is_kept(public):
    assert TestClient(main.app).get("/api/repos").status_code == 401
    ann = browser()
    cookie = ann.cookies["visitor"]
    assert "set-cookie" not in ann.get("/").headers and ann.cookies["visitor"] == cookie
    elsewhere = TestClient(main.app, base_url="https://testserver")  # the page came from another host
    elsewhere.get("/api/upload-rules")
    assert elsewhere.get("/api/repos").json() == [] and "set-cookie" not in elsewhere.get("/api/upload-rules").headers


def test_files_can_be_read_after_the_server_lost_its_disk(public):
    ann = browser()
    repo_id = upload(ann).json()["id"]
    run_jobs()
    assert not indexer.repo_dir(repo_id).exists() and not indexer._upload_file(repo_id).exists()
    assert ann.get(f"/api/repos/{repo_id}/file?path=a.py").json()["text"] == "def save(): pass"
    assert ann.get(f"/api/repos/{repo_id}/impact?path=a.py").json()[0]["code"] == "from a import save"
    assert "def save" in answer._run_tool(repo_id, "read_file", {"path": "a.py"}, answer.Sources())


def test_daily_limits_hold_for_one_visitor_and_for_everyone(public, monkeypatch):
    monkeypatch.setattr(config, "DAILY_PROJECTS", (2, 100, 3))
    ann, bob = browser(), browser()
    assert [upload(ann, n).status_code for n in "abc"] == [202, 202, 429]
    assert [upload(bob, n).status_code for n in "ab"] == [202, 429]
    assert "This free site" in upload(browser(), "a").json()["detail"]

    monkeypatch.setattr(config, "DAILY_QUESTIONS", (3, 100, 100))
    monkeypatch.setattr(llm, "chat", lambda messages, tools=None: iter([{"message": {"content": "Yes"}, "done": True}]))
    run_jobs()
    repo_id = ann.get("/api/repos").json()[0]["id"]
    ask = lambda mode: ann.post("/api/ask", json={"repo_id": repo_id, "question": "Is it saved?", "mode": mode}).status_code
    assert [ask("agent"), ask("agent"), ask("rag")] == [200, 200, 429]  # asking again costs nothing


def test_new_cookies_and_faked_addresses_do_not_reset_the_limits(public, monkeypatch):
    monkeypatch.setattr(config, "DAILY_PROJECTS", (5, 2, 100))
    real = {"CF-Connecting-IP": "198.51.100.7"}
    send = lambda headers: browser().put("/api/uploads", params={"name": "a"}, json={"a.py": "x = 1"}, headers=headers).status_code
    assert [send({**real, "X-Forwarded-For": f"203.0.113.{n}"}) for n in range(3)] == [202, 202, 429]
    assert send({"CF-Connecting-IP": "198.51.100.8"}) == 202
    assert not db.query("SELECT 1 FROM daily WHERE who LIKE '%%198.51%%'")


def test_the_address_is_only_taken_from_vercel_with_the_secret(monkeypatch):
    def seen(**headers):
        raw = [(k.replace("_", "-").encode(), v.encode()) for k, v in headers.items()]
        return main.address(main.Request({"type": "http", "client": ("10.0.0.1", 1), "headers": raw}))

    through_vercel = {"cf_connecting_ip": "198.51.100.7", "x_forwarded_for": "192.0.2.1, 198.51.100.7"}
    assert seen(**through_vercel, x_proxy_secret="") == "198.51.100.7"  # no secret is set
    monkeypatch.setattr(config, "PROXY_SECRET", "s3cret")
    assert seen(**through_vercel, x_proxy_secret="s3cret") == "192.0.2.1"
    assert seen(**through_vercel, x_proxy_secret="wrong") == seen(**through_vercel) == "198.51.100.7"
    assert seen(cf_connecting_ip="2001:db8::1") == seen(cf_connecting_ip="2001:db8::2") != seen(cf_connecting_ip="2001:db8:0:1::1")
    assert seen(x_forwarded_for="192.0.2.1") == "10.0.0.1"


def test_other_sites_cannot_frame_the_page(public):
    assert browser().get("/").headers["X-Frame-Options"] == "DENY"


def test_unused_projects_make_room_for_new_ones(public, monkeypatch):
    ann = browser()
    old, idle, recent = (upload(ann, n).json()["id"] for n in ("old", "idle", "recent"))
    run_jobs()
    db.query("UPDATE repos SET used_at = now() - interval '8 days' WHERE id = %s", (old,))
    db.query("UPDATE repos SET used_at = now() - interval '1 day' WHERE id = %s", (idle,))
    indexer.make_room()
    assert {r["id"] for r in db.query("SELECT id FROM repos")} == {idle, recent}
    monkeypatch.setattr(config, "MAX_STORED_CHUNKS", 3)  # each project has two
    indexer.make_room()
    assert {r["id"] for r in db.query("SELECT id FROM repos")} == {recent}


def test_a_project_that_keeps_stopping_the_server_is_given_up(public):
    import threading

    repo_id = upload(browser()).json()["id"]
    db.query("UPDATE jobs SET status = 'running', attempts = %s WHERE repo_id = %s", (indexer.MAX_ATTEMPTS, repo_id))
    stop = threading.Event()
    stop.set()
    indexer.start_worker(stop).join()
    assert db.query("SELECT status FROM jobs WHERE repo_id = %s", (repo_id,))[0]["status"] == "failed"


@pytest.mark.parametrize("limit", ["MAX_PROJECT_BYTES", "MAX_CHUNKS"])
def test_a_project_that_is_too_large_is_refused(public, monkeypatch, limit):
    monkeypatch.setattr(indexer, limit, 1)
    ann = browser()
    upload(ann)
    run_jobs()
    assert "the limit is" in ann.get("/api/repos").json()[0]["progress"]


# ---- The OpenAI format ----


@pytest.fixture
def service(monkeypatch):
    """An online AI service that gives prepared replies and remembers what it was sent."""
    replies, sent = [], []

    def reply(request):
        sent.append(json.loads(request.content))
        return replies.pop(0)

    monkeypatch.setattr(config, "AI_URL", "https://ai.test/v1")
    monkeypatch.setattr(llm, "client", httpx.Client(base_url="https://ai.test/v1", transport=httpx.MockTransport(reply)))
    monkeypatch.setattr(llm.time, "sleep", lambda seconds: None)
    return replies, sent


def stream(*parts):
    return httpx.Response(200, text="".join(f"data: {json.dumps(p)}\n\n" for p in parts) + "data: [DONE]\n\n")


def test_the_agent_works_with_an_online_model(service, public):
    replies, sent = service
    ann = browser()
    repo_id = upload(ann).json()["id"]
    run_jobs()
    piece = lambda **call: {"choices": [{"delta": {"tool_calls": [{"index": 0, **call}]}}]}
    replies += [
        stream(piece(id="x", function={"name": "read_file", "arguments": '{"path": '}), piece(function={"arguments": '"a.py"}'})),
        stream(piece(id="y", function={"name": "read_file", "arguments": '{"path'})),
        stream({"choices": [{"delta": {"content": "It is saved "}}]}, {"choices": [{"delta": {"content": "[1]"}}]},
               {"choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 2}}),
    ]
    result = answer.collect(answer._agent(repo_id, "What is saved?", answer.Sources()))
    assert (result["text"], result["in"], result["out"], len(result["steps"])) == ("It is saved [1]", 7, 2, 2)
    call, tool_result, _, broken = sent[-1]["messages"][2:]
    assert call["tool_calls"][0]["id"] == tool_result["tool_call_id"]
    assert json.loads(call["tool_calls"][0]["function"]["arguments"]) == {"path": "a.py"} and "def save" in tool_result["content"]
    assert broken["content"].startswith("Bad arguments")


def test_online_embeddings_are_shortened_and_retried(service):
    replies, sent = service
    replies += [httpx.Response(429, text="Capacity temporarily exceeded"), httpx.Response(200, json={"data": [{"embedding": [0.5, 1]}]})]
    assert llm.embed(["x" * 99_999]) == ["[0.5, 1]"]
    assert len(sent) == 2 and len(sent[-1]["input"][0]) == llm.MAX_EMBED_CHARS


@pytest.mark.parametrize("status, text, message, calls", [
    (429, "You have used up your daily free allocation of 10,000 neurons.", "midnight UTC", 1),
    (429, "slow down", "busy", 3),
    (401, "secret detail", "error 401", 1),
])
def test_online_errors_are_clear_and_hide_details(service, status, text, message, calls):
    replies, sent = service
    replies += [httpx.Response(status, text=text)] * 3
    with pytest.raises(llm.ModelError, match=message) as e:
        llm.embed(["x"])
    assert "secret" not in str(e.value) and len(sent) == calls
