"""Clone a repo, work out which files changed, and store their chunks. Also the background job worker."""

import logging
import os
import re
import subprocess
import threading

from app import config, db, graph, llm
from app.chunking import chunk_file
from app.parsing import Structure, parse

GITHUB_URL = re.compile(r"https://github\.com/([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?/?")
TEXT_FILES = tuple(
    ".py .js .jsx .mjs .cjs .ts .tsx .java .go .rs .c .h .cpp .hpp .cs .rb .php .kt .swift .scala .sh .ps1 .sql "
    ".html .css .vue .svelte .md .rst .txt .toml .yaml .yml .json Dockerfile Makefile".split()
)
SKIP = re.compile(r"(^|/)(node_modules|vendor|dist|build)/|(^|/)(package-lock\.json|pnpm-lock\.yaml)$|\.min\.(js|css)$")
MAX_FILE_BYTES = 300_000
MAX_LINE_CHARS = 2_000  # longer lines mean minified or generated files
MAX_FILES = 5_000
BATCH = 32


def clean_url(url):
    """Return the canonical GitHub URL, or raise ValueError. This is the only input that reaches git."""
    m = GITHUB_URL.fullmatch(url.strip())
    if not m or m[2] in (".", ".."):
        raise ValueError("Use a URL like https://github.com/owner/repo")
    return f"https://github.com/{m[1]}/{m[2]}"


def repo_dir(repo_id):
    return config.DATA_DIR / "repos" / str(repo_id)


def _git(*args, cwd=None):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"}
    r = subprocess.run(
        ["git", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", *args],
        cwd=cwd, env=env, capture_output=True, encoding="utf-8", timeout=600,
    )
    if r.returncode:
        raise RuntimeError(f"git {args[0]} failed: {r.stderr.strip()[-300:]}")
    return r.stdout


def _checkout(url, folder, ref):
    """Shallow-fetch one commit. The same steps work for the first clone and for updates."""
    folder.mkdir(parents=True, exist_ok=True)
    _git("init", "-q", cwd=folder)
    _git("fetch", "-q", "--depth", "1", url, ref, cwd=folder)
    _git("reset", "-q", "--hard", "FETCH_HEAD", cwd=folder)
    return _git("rev-parse", "HEAD", cwd=folder).strip()


def _tracked_files(folder):
    """{path: git blob hash}. Git has already hashed every file, so unchanged files cost nothing."""
    files = {}
    for entry in _git("ls-files", "-s", "-z", cwd=folder).split("\0")[:-1]:
        meta, path = entry.split("\t", 1)
        mode, sha, _ = meta.split()
        # 100644/100755 are regular files. Symlinks could point outside the repo, so they are skipped.
        if mode.startswith("100") and path.endswith(TEXT_FILES) and not SKIP.search(path):
            files[path] = sha
    return files


def _read(path):
    if path.stat().st_size > MAX_FILE_BYTES:
        return ""
    try:
        text = path.read_bytes().decode("utf-8").replace("\r\n", "\n")
    except UnicodeDecodeError:
        return ""
    if "\0" in text or any(len(line) > MAX_LINE_CHARS for line in text.split("\n")):
        return ""
    return text


def search_words(text):
    """Add the parts of identifiers, so that "session" finds open_session and SessionMixin."""
    parts = re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+", text)
    return text + " " + " ".join(parts)


def _save_structure(conn, repo_id, file_id, found):
    ids = [
        conn.execute(
            """INSERT INTO symbols (repo_id, file_id, qualname, name, kind, start_line, end_line)
               VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (repo_id, file_id, d.qualname, d.qualname.rpartition(".")[2], d.kind, d.start, d.end),
        ).fetchone()["id"]
        for d in found.definitions
    ]
    conn.cursor().executemany(
        """INSERT INTO refs (repo_id, file_id, symbol_id, kind, target, line, name, alias, load_time)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
        [(repo_id, file_id, None if r.inside is None else ids[r.inside], r.kind, r.target, r.line, r.name, r.alias, r.when)
         for r in found.refs],
    )


def index_repo(repo_id, url, ref="HEAD", by_function=True, progress=lambda text: None):
    progress("Fetching code")
    folder = repo_dir(repo_id)
    commit = _checkout(url, folder, ref)
    current = _tracked_files(folder)
    if len(current) > MAX_FILES:
        raise RuntimeError(f"Repo has {len(current)} text files; the limit is {MAX_FILES}")

    stored = {r["path"]: r["sha"] for r in db.query("SELECT path, sha FROM files WHERE repo_id = %s", (repo_id,))}
    gone = [p for p in stored if p not in current]
    db.query("DELETE FROM files WHERE repo_id = %s AND path = ANY(%s)", (repo_id, gone))

    changed = [p for p in current if stored.get(p) != current[p]]
    for n, path in enumerate(changed, 1):
        progress(f"Indexing file {n} of {len(changed)}")
        text = _read(folder / path)
        found = parse(path, text) if by_function else Structure()
        chunks = chunk_file(text, found.definitions)
        vectors = []
        for i in range(0, len(chunks), BATCH):
            vectors += llm.embed([f"{path} {c.symbol}\n{c.content}" for c in chunks[i : i + BATCH]])
        # One transaction per file: a crash leaves whole files behind, and the next run skips those.
        with db.pool.connection() as conn:
            conn.execute("DELETE FROM files WHERE repo_id = %s AND path = %s", (repo_id, path))
            file_id = conn.execute(
                "INSERT INTO files (repo_id, path, sha) VALUES (%s, %s, %s) RETURNING id", (repo_id, path, current[path])
            ).fetchone()["id"]
            _save_structure(conn, repo_id, file_id, found)
            conn.cursor().executemany(
                """INSERT INTO chunks (repo_id, file_id, symbol, start_line, end_line, content, embedding, words)
                   VALUES (%s, %s, %s, %s, %s, %s, %s,
                           setweight(to_tsvector('english', %s), 'A') || to_tsvector('english', %s))""",
                [
                    (repo_id, file_id, c.symbol, c.start, c.end, c.content, v,
                     search_words(f"{path} {c.symbol}"), search_words(c.content))
                    for c, v in zip(chunks, vectors)
                ],
            )
    progress("Building dependency graph")
    graph.build(repo_id)  # always, in case an earlier run stopped just before this line
    db.query("UPDATE repos SET commit = %s WHERE id = %s", (commit, repo_id))
    db.query("DELETE FROM answers WHERE repo_id = %s", (repo_id,))
    return len(changed)


def enqueue(url):
    """Add a repo, or refresh it. Returns the repo id. Does nothing if a job is already waiting."""
    with db.pool.connection() as conn:
        repo_id = conn.execute(
            "INSERT INTO repos (url) VALUES (%s) ON CONFLICT (url) DO UPDATE SET url = excluded.url RETURNING id", (url,)
        ).fetchone()["id"]
        conn.execute("INSERT INTO jobs (repo_id) VALUES (%s) ON CONFLICT DO NOTHING", (repo_id,))
    return repo_id


def run_next_job():
    """Claim and run one job. Returns False when the queue is empty."""
    # SKIP LOCKED lets several workers claim different jobs without waiting for each other.
    claimed = db.query(
        """UPDATE jobs SET status = 'running' WHERE id = (
               SELECT id FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
           ) RETURNING id, repo_id, (SELECT url FROM repos WHERE repos.id = repo_id) AS url"""
    )
    if not claimed:
        return False
    job = claimed[0]
    report = lambda text: db.query("UPDATE jobs SET progress = %s WHERE id = %s", (text, job["id"]))
    try:
        changed = index_repo(job["repo_id"], job["url"], progress=report)
        status, message = "done", f"{changed} files updated"
    except Exception as e:
        logging.exception("Indexing %s failed", job["url"])
        status, message = "failed", str(e)
    db.query("UPDATE jobs SET status = %s, progress = %s, finished_at = now() WHERE id = %s", (status, message, job["id"]))
    return True


def start_worker(stop: threading.Event):
    # shortcut: assumes one worker process, track a heartbeat per job before running several
    db.query("UPDATE jobs SET status = 'queued' WHERE status = 'running'")

    def loop():
        while not stop.is_set():
            try:
                busy = run_next_job()
            except Exception:
                logging.exception("Worker error")
                busy = False
            if not busy:
                stop.wait(1)

    thread = threading.Thread(target=loop, daemon=True)
    thread.start()
    return thread
