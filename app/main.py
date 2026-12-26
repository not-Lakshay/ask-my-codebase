import hashlib
import ipaddress
import json
import logging
import secrets
import threading
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, TypeAdapter, ValidationError

from app import config, db, graph, indexer
from app.answer import STEPS, ask, saved
from app.llm import ModelError


@asynccontextmanager
async def lifespan(app):
    db.start()
    stop = threading.Event()
    indexer.start_worker(stop)
    yield
    stop.set()


STATIC = Path(__file__).parent / "static"
app = FastAPI(title="Codebase Intelligence", lifespan=lifespan)


@app.middleware("http")
async def protect(request: Request, call_next):
    """No other site may show this one in a frame, and browsers must not guess file types."""
    response = await call_next(request)
    response.headers.update(PROTECTION)
    return response


PROTECTION = {
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}

# shortcut: counts live in this process, move them to Redis when running more than one
_recent = defaultdict(deque)


def address(request: Request):
    """The visitor's network address, only from headers that a visitor cannot fake."""
    # Cloudflare, in front of Render, sets this one itself and refuses requests that bring their own.
    found = request.headers.get("cf-connecting-ip") or request.client.host
    if config.PROXY_SECRET and secrets.compare_digest(request.headers.get("x-proxy-secret", "").encode(), config.PROXY_SECRET.encode()):
        # The page is on Vercel, which passes requests on. It puts the visitor first, whatever they sent themselves.
        found = request.headers.get("x-forwarded-for", found).split(",")[0].strip()
    try:
        ip = ipaddress.ip_address(found)
    except ValueError:
        return found
    # One home connection gets a whole /64 of IPv6 addresses, so that counts as one visitor.
    return str(ipaddress.ip_network((ip, 64), strict=False)) if ip.version == 6 else found


def address_id(request: Request):
    """Stands for the address in the database, which should not hold real ones."""
    key = hashlib.sha256((config.DATABASE_URL or "").encode()).digest()
    return "address:" + hashlib.blake2b(address(request).encode(), key=key, digest_size=16).hexdigest()


def rate_limit(request: Request):
    """Sliding window: at most N requests per client in any 60 seconds."""
    if len(_recent) > 10_000:
        _recent.clear()  # so that a flood of addresses cannot fill the memory
    now, calls = time.monotonic(), _recent[address(request)]
    while calls and calls[0] <= now - 60:
        calls.popleft()
    if len(calls) >= config.RATE_LIMIT_PER_MINUTE:
        wait = int(60 - (now - calls[0])) + 1
        raise HTTPException(429, f"Too many requests. Try again in {wait} seconds.", {"Retry-After": str(wait)})
    calls.append(now)


VISITOR_ID_LENGTH = 43  # 32 random bytes, far too many to guess


def visitor(request: Request):
    """Whose projects to show. When public, each browser holds a secret id in a cookie, which home() hands out."""
    if not config.PUBLIC:
        return ""
    who = request.cookies.get("visitor", "")
    if len(who) < VISITOR_ID_LENGTH:
        raise HTTPException(401, "Reload this page to start. It needs cookies, to keep your projects private.")
    return who


def owned(repo_id: int, who: str = Depends(visitor)):
    """The project, if it belongs to this visitor. Other people's look exactly like ones that do not exist."""
    repo = db.query("UPDATE repos SET used_at = now() WHERE id = %s AND owner = %s RETURNING id, commit", (repo_id, who))
    if not repo:
        raise HTTPException(404, "No such project")
    return repo[0]


def spend(request, who, what, limits, amount=1):
    """Count something towards today's limits, or refuse it."""
    if not config.PUBLIC:
        return
    for name, limit in zip((who, address_id(request), "everyone"), limits):
        # Adding and reading in one statement: requests that arrive together cannot slip past the limit.
        used = db.query(
            """INSERT INTO daily VALUES ((now() AT TIME ZONE 'utc')::date, %s, %s, %s)
               ON CONFLICT (day, who, what) DO UPDATE SET used = daily.used + excluded.used RETURNING used""", (name, what, amount))[0]["used"]
        if used > limit:
            whose = "This free site has reached its limit" if name == "everyone" else "You have reached the limit"
            raise HTTPException(429, f"{whose} of {limit} {what} a day. It starts again at midnight UTC.")


class RepoIn(BaseModel):
    url: str = Field(max_length=300)


_Files = TypeAdapter(dict[str, str])


class QuestionIn(BaseModel):
    repo_id: int
    question: str = Field("", max_length=1000)
    mode: Literal["rag", "agent"] = "rag"
    level: Literal["beginner", "learner", "developer"] = "developer"
    step: int | None = Field(None, ge=0, lt=len(STEPS))  # a step of the guided path, instead of a question
    path: str | None = None  # explain this file, instead of a question


@app.get("/api/repos")
def list_repos(who: str = Depends(visitor)):
    return db.query(
        """SELECT r.id, r.url, r.commit, j.status, j.progress,
                  (SELECT count(*) FROM files WHERE repo_id = r.id) AS files,
                  (SELECT count(*) FROM chunks WHERE repo_id = r.id) AS chunks
           FROM repos r JOIN LATERAL (SELECT * FROM jobs WHERE repo_id = r.id ORDER BY id DESC LIMIT 1) j ON true
           WHERE r.owner = %s ORDER BY r.id""", (who,)
    )


@app.post("/api/repos", status_code=202, dependencies=[Depends(rate_limit)])
def add_repo(body: RepoIn, request: Request, who: str = Depends(visitor)):
    """Queue indexing and return at once. Posting the same URL again refreshes that repo."""
    try:
        url = indexer.clean_url(body.url)
    except ValueError as e:
        raise HTTPException(422, str(e))
    spend(request, who, "projects", config.DAILY_PROJECTS)
    return {"id": indexer.enqueue(url, who)}


@app.delete("/api/repos/{repo_id}", status_code=204, dependencies=[Depends(owned)])
def remove_repo(repo_id: int):
    try:
        indexer.remove(repo_id)
    except ValueError as e:
        raise HTTPException(409, str(e))


def welcome(request: Request, response: Response):
    """Give a new browser its secret id. The page may be served by another host, so its first API call does this too."""
    if config.PUBLIC and len(request.cookies.get("visitor", "")) < VISITOR_ID_LENGTH:
        # Lax, not strict: following a link to this site must not hand out a new id and lose the old one.
        response.set_cookie("visitor", secrets.token_urlsafe(32), max_age=31_536_000, secure=True, httponly=True, samesite="lax")


@app.get("/api/upload-rules", dependencies=[Depends(welcome)])
def upload_rules(response: Response):
    """The first thing a page asks for: which files are worth sending, and how this server is set up."""
    response.headers["Cache-Control"] = "private, no-store"
    return {"endings": indexer.TEXT_FILES, "skip": indexer.SKIP.pattern, "max_file_bytes": indexer.MAX_FILE_BYTES,
            "max_bytes": indexer.MAX_UPLOAD_BYTES, "public": config.PUBLIC, "keep_days": config.KEEP_DAYS}


# PUT rather than POST: browsers never let another website send one here without asking first.
@app.put("/api/uploads", status_code=202, dependencies=[Depends(rate_limit)])
async def upload(request: Request, name: str, who: str = Depends(visitor)):
    """Add a project from this computer. The body is a zip file, or JSON of the form {path: text}."""
    body = bytearray()
    async for part in request.stream():
        body += part
        if len(body) > indexer.MAX_UPLOAD_BYTES:
            raise HTTPException(413, f"That is over the limit of {indexer.MAX_UPLOAD_BYTES // 1_000_000} MB.")

    def save():
        if request.headers.get("content-type") == "application/json":
            files = {path: text.encode() for path, text in _Files.validate_json(bytes(body)).items()}
        else:
            files = indexer.files_in_zip(body)
        spend(request, who, "projects", config.DAILY_PROJECTS)
        return indexer.add_upload(name, files, who)

    try:
        return {"id": await run_in_threadpool(save)}
    except ValidationError:
        raise HTTPException(422, "Send files as {path: text}.")
    except ValueError as e:
        raise HTTPException(422, str(e))


@app.get("/api/repos/{repo_id}/file", dependencies=[Depends(owned)])
def repo_file(repo_id: int, path: str):
    """One file as text. Only files that were indexed can be opened."""
    text = indexer.file_text(repo_id, path)
    if text is None:
        raise HTTPException(404, "No such file")
    return {"text": text}


@app.post("/api/ask", dependencies=[Depends(rate_limit)])
def ask_question(body: QuestionIn, request: Request, who: str = Depends(visitor)):
    """Stream the answer as one JSON event per line."""
    repo = owned(body.repo_id, who)
    if not repo["commit"]:
        raise HTTPException(409, "This repo is still being indexed")
    question = body.question
    if body.step is not None:
        question = STEPS[body.step]
    elif body.path is not None:
        if indexer.file_text(body.repo_id, body.path) is None:
            raise HTTPException(404, "No such file")
        question = f"What does the file {body.path} do, and why does this project need it?"
    elif len(question.strip()) < 3:
        raise HTTPException(422, "Ask a question of at least 3 letters.")
    how = (body.mode, body.level, body.step, body.path)
    if not saved(repo, question, *how)[1]:  # an answer that is already there costs nothing
        spend(request, who, "questions", config.DAILY_QUESTIONS, 3 if body.mode == "agent" else 1)

    def lines():
        try:
            for event in ask(repo, question, *how):
                yield json.dumps(event) + "\n"
        except Exception as e:
            logging.exception("Answer failed")
            message = str(e) if isinstance(e, ModelError) else "Something went wrong. The server log has the details."
            yield json.dumps({"type": "error", "message": message}) + "\n"

    return StreamingResponse(lines(), media_type="application/x-ndjson")


@app.get("/api/repos/{repo_id}/graph", dependencies=[Depends(owned)])
def repo_graph(repo_id: int):
    return graph.file_graph(repo_id)


@app.get("/api/repos/{repo_id}/symbols", dependencies=[Depends(owned)])
def repo_symbols(repo_id: int, q: str):
    """Functions and classes to choose from when asking what a change affects."""
    return graph.find_symbols(repo_id, q)


@app.get("/api/repos/{repo_id}/impact", dependencies=[Depends(owned)])
def repo_impact(repo_id: int, path: str | None = None, symbol_id: int | None = None):
    """What depends on one file or one symbol, each with the line of code that shows it."""
    if (path is None) == (symbol_id is None):
        raise HTTPException(422, "Give either a path or a symbol_id")
    results, lines = graph.impact(repo_id, path, symbol_id), {}
    for r in results:
        if r["path"] not in lines:
            lines[r["path"]] = indexer.file_text(repo_id, r["path"]).split("\n")
        r["code"] = "".join(lines[r["path"]][r["line"] - 1 : r["line"]]).strip()
    return results


@app.get("/api/stats")
def stats():
    return db.query(
        """SELECT count(*) AS requests,
                  coalesce(round(100.0 * count(*) FILTER (WHERE cached) / nullif(count(*), 0)), 0)::int AS cache_hit_percent,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY first_token_ms) AS first_token_p50_ms,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY first_token_ms) AS first_token_p95_ms,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE NOT cached) AS total_p50_ms,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms) FILTER (WHERE NOT cached) AS total_p95_ms,
                  coalesce(sum(tokens_in), 0)::int AS tokens_in, coalesce(sum(tokens_out), 0)::int AS tokens_out
           FROM requests"""
    )[0]


@app.get("/")
@app.get("/index.html", include_in_schema=False)
def home(request: Request):
    page = FileResponse(STATIC / "index.html", headers={"Cache-Control": "private, no-cache"})
    welcome(request, page)
    return page


class FreshFiles(StaticFiles):
    """Browsers keep files but ask each time whether they changed. Otherwise an update mixes new pages with old scripts."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", FreshFiles(directory=STATIC, html=True))  # last, so that /api wins
