"""Fetch a repo or unpack an upload, work out which files changed, and store their chunks. Also the background job worker."""

import io
import logging
import os
import re
import shutil
import stat
import subprocess
import threading
import zipfile
import zlib

from app import config, db, graph, llm
from app.chunking import chunk_file
from app.parsing import Structure, parse

GITHUB_URL = re.compile(r"https://github\.com/([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?/?")
TEXT_FILES = tuple(
    ".py .js .jsx .mjs .cjs .ts .tsx .java .go .rs .c .h .cpp .hpp .cs .rb .php .kt .swift .scala .sh .ps1 .sql "
    ".html .css .vue .svelte .md .rst .txt .toml .yaml .yml .json Dockerfile Makefile".split()
)
SKIP = re.compile(r"(^|/)(node_modules|vendor|dist|build|\.?venv|site-packages|\.next|\.git)/|(^|/)(package-lock\.json|pnpm-lock\.yaml)$|\.min\.(js|css)$")
MAX_FILE_BYTES = 300_000
MAX_LINE_CHARS = 2_000  # longer lines mean minified or generated files
MAX_FILES = 1_000 if config.PUBLIC else 5_000
MAX_UPLOAD_BYTES = 10_000_000 if config.PUBLIC else 50_000_000
MAX_PROJECT_BYTES = 3_000_000 if config.PUBLIC else 50_000_000  # the text that gets read, after skipping
MAX_CHUNKS = 5_000 if config.PUBLIC else 100_000  # per project, so that one cannot push out everybody else's
MAX_CLONE_BYTES = 100_000_000  # when public: the largest file git may write, which includes the download
MAX_ATTEMPTS = 3
UPLOAD = "upload:"  # stands where a GitHub URL would, followed by the project's name
# Names Windows cannot store or treats specially, and git's own files, which could change what git runs.
UNSAFE_PART = re.compile(r'[<>:"|?*\x00-\x1f]|[. ]$|^\.git|^git~|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)', re.I)
BATCH = 32


def clean_url(url):
    """Return the canonical GitHub URL, or raise ValueError. This is the only input that reaches git."""
    m = GITHUB_URL.fullmatch(url.strip())
    if not m or m[2] in (".", ".."):
        raise ValueError("Use a URL like https://github.com/owner/repo")
    return f"https://github.com/{m[1]}/{m[2]}"


def repo_dir(repo_id):
    return config.DATA_DIR / "repos" / str(repo_id)


def _upload_file(repo_id):
    return config.DATA_DIR / "uploads" / f"{repo_id}.zip"


def _wanted(path):
    return path.endswith(TEXT_FILES) and not SKIP.search(path)


def _safe(path):
    return all(part and not UNSAFE_PART.search(part) for part in path.split("/"))


def files_in_zip(data):
    """{path: bytes} of the text files in a zip somebody else made. Raises ValueError if it cannot be used."""
    files, room = {}, MAX_UPLOAD_BYTES
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            for entry in z.infolist():
                path = entry.filename.replace("\\", "/")
                if entry.is_dir() or entry.file_size > MAX_FILE_BYTES or not _wanted(path):
                    continue
                with z.open(entry) as f:
                    files[path] = f.read(MAX_FILE_BYTES + 1)  # the size a zip claims may be a lie
                room -= len(files[path])
                if room < 0 or len(files) > MAX_FILES:
                    raise ValueError("That project is too large.")
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError, EOFError, zlib.error):
        raise ValueError("That zip file could not be read. It may be damaged or have a password.")
    return files


def add_upload(name, files, owner=""):
    """Queue uploaded files, {path: bytes}, as a project. The same name again replaces it. Returns the repo id."""
    name = re.sub(r"[^\w .-]", "", name).strip()[:80] or "Project"
    files = {path: data for path, data in files.items() if _wanted(path) and _safe(path)}
    while files and all("/" in p for p in files) and len({p.split("/")[0] for p in files}) == 1:
        files = {p.split("/", 1)[1]: data for p, data in files.items()}  # drop folders that hold everything
    if not files:
        raise ValueError("No code or text files were found in it.")
    if len(files) > MAX_FILES:
        raise ValueError(f"That project has {len(files)} text files; the limit is {MAX_FILES}.")
    url = UPLOAD + name
    busy = db.query("""SELECT 1 FROM jobs j JOIN repos r ON r.id = j.repo_id
                       WHERE r.owner = %s AND r.url = %s AND j.status IN ('queued', 'running')""", (owner, url))
    if busy:
        raise ValueError(f"{name} is still being read. Try again when it is done.")
    repo_id = _repo_id(url, owner)
    target = _upload_file(repo_id)
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target.with_suffix(".part"), "w", zipfile.ZIP_DEFLATED) as z:
        for path, data in files.items():
            z.writestr(path, data)
    os.replace(target.with_suffix(".part"), target)
    return enqueue(url, owner)


def _git(*args, cwd=None):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"}
    # A stranger may name a huge repo: the shell stops git before it fills the server.
    limit = ["sh", "-c", f'ulimit -f {MAX_CLONE_BYTES // 512}; exec "$@"', "sh"] if config.PUBLIC else []
    r = subprocess.run(
        [*limit, "git", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", *args],
        cwd=cwd, env=env, capture_output=True, encoding="utf-8", timeout=600,
    )
    if limit and r.returncode and "index-pack" in r.stderr:
        raise RuntimeError("This project is too large to download here.")
    if r.returncode:
        raise RuntimeError(f"git {args[0]} failed: {r.stderr.strip()[-300:]}")
    return r.stdout


def _checkout(url, folder, ref):
    """Shallow-fetch one commit. The same steps work for the first clone and for updates."""
    folder.mkdir(parents=True, exist_ok=True)
    _git("init", "-q", cwd=folder)
    if url.startswith(UPLOAD):
        return _unpack(_upload_file(folder.name), folder)
    _git("fetch", "-q", "--depth", "1", url, ref, cwd=folder)
    _git("reset", "-q", "--hard", "FETCH_HEAD", cwd=folder)
    return _git("rev-parse", "HEAD", cwd=folder).strip()


def _unpack(upload, folder):
    """Replace the files with the uploaded ones. Git then hashes them, so the rest works as for a clone."""
    for old in folder.iterdir():
        if old.name != ".git":
            shutil.rmtree(old) if old.is_dir() else old.unlink()
    if not upload.exists():
        raise RuntimeError("The uploaded files are gone, because the server restarted. Upload the project again.")
    with zipfile.ZipFile(upload) as z:  # written by add_upload, so its paths are already checked
        z.extractall(folder)
    _git("add", "--all", "--force", cwd=folder)  # --force: a project's own .gitignore must not hide files
    return _git("write-tree", cwd=folder).strip()


def _tracked_files(folder):
    """{path: git blob hash}. Git has already hashed every file, so unchanged files cost nothing."""
    files = {}
    for entry in _git("ls-files", "-s", "-z", cwd=folder).split("\0")[:-1]:
        meta, path = entry.split("\t", 1)
        mode, sha, _ = meta.split()
        # 100644/100755 are regular files. Symlinks could point outside the repo, so they are skipped.
        if mode.startswith("100") and _wanted(path):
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
    progress("Getting the code")
    folder = repo_dir(repo_id)
    commit = _checkout(url, folder, ref)
    current = _tracked_files(folder)
    if len(current) > MAX_FILES:
        raise RuntimeError(f"Repo has {len(current)} text files; the limit is {MAX_FILES}")
    size = sum(s for p in current if (s := (folder / p).stat().st_size) <= MAX_FILE_BYTES)
    if size > MAX_PROJECT_BYTES:
        raise RuntimeError(f"This project has {size / 1e6:.1f} MB of text; the limit is {MAX_PROJECT_BYTES / 1e6:.0f} MB")

    stored = {r["path"]: r["sha"] for r in db.query("SELECT path, sha FROM files WHERE repo_id = %s", (repo_id,))}
    gone = [p for p in stored if p not in current]
    db.query("DELETE FROM files WHERE repo_id = %s AND path = ANY(%s)", (repo_id, gone))

    changed = [p for p in current if stored.get(p) != current[p]]
    total = db.query("SELECT count(*) AS n FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.repo_id = %s AND f.path <> ALL(%s)",
                     (repo_id, changed))[0]["n"]
    for n, path in enumerate(changed, 1):
        progress(f"Indexing file {n} of {len(changed)}")
        text = _read(folder / path)
        found = parse(path, text) if by_function else Structure()
        chunks = chunk_file(text, found.definitions)
        total += len(chunks)
        if total > MAX_CHUNKS:
            raise RuntimeError(f"This project has too many functions and sections; the limit is {MAX_CHUNKS}")
        vectors = []
        for i in range(0, len(chunks), BATCH):
            vectors += llm.embed([f"{path} {c.symbol}\n{c.content}" for c in chunks[i : i + BATCH]])
        # One transaction per file: a crash leaves whole files behind, and the next run skips those.
        with db.pool.connection() as conn:
            conn.execute("DELETE FROM files WHERE repo_id = %s AND path = %s", (repo_id, path))
            file_id = conn.execute(
                "INSERT INTO files (repo_id, path, sha, content) VALUES (%s, %s, %s, %s) RETURNING id",
                (repo_id, path, current[path], text),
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


def remove(repo_id):
    """Forget a project and delete its files. Raises ValueError while it is being read."""
    gone = db.query(
        """DELETE FROM repos r WHERE id = %s AND NOT EXISTS
               (SELECT 1 FROM jobs WHERE repo_id = r.id AND status IN ('queued', 'running')) RETURNING id""", (repo_id,))
    if not gone:
        raise ValueError("This project is still being read, or is already gone.")
    _delete_folder(repo_id)
    _upload_file(repo_id).unlink(missing_ok=True)


def _delete_folder(repo_id):
    def retry(delete, path, error):  # git marks its files read-only, which stops Windows from deleting them
        os.chmod(path, stat.S_IWRITE)
        delete(path)

    if repo_dir(repo_id).exists():
        shutil.rmtree(repo_dir(repo_id), onexc=retry)


def file_text(repo_id, path):
    """The text of an indexed file, or None. Empty for files that were skipped as too large or generated."""
    found = db.query("SELECT content FROM files WHERE repo_id = %s AND path = %s", (repo_id, path))
    return found[0]["content"] if found else None


def _repo_id(url, owner=""):
    return db.query(
        """INSERT INTO repos (owner, url) VALUES (%s, %s)
           ON CONFLICT (owner, url) DO UPDATE SET used_at = now() RETURNING id""", (owner, url))[0]["id"]


def enqueue(url, owner=""):
    """Add a repo, or refresh it. Returns the repo id. Does nothing if a job is already waiting."""
    repo_id = _repo_id(url, owner)
    db.query("INSERT INTO jobs (repo_id) VALUES (%s) ON CONFLICT DO NOTHING", (repo_id,))
    return repo_id


def make_room():
    """Delete projects nobody has opened for a while, and the ones opened longest ago when the database is nearly full."""
    old = db.query(
        """SELECT id FROM (
               SELECT id, used_at, sum((SELECT count(*) FROM chunks WHERE repo_id = r.id)) OVER (ORDER BY used_at DESC, id) AS stored
               FROM repos r) sizes
           WHERE used_at < now() - make_interval(days => %s) OR stored > %s""", (config.KEEP_DAYS, config.MAX_STORED_CHUNKS))
    for repo in old:
        try:
            remove(repo["id"])
        except ValueError:
            pass  # waiting to be read, so somebody wants it
    db.query("DELETE FROM daily WHERE day < now() - interval '2 days'")


def run_next_job():
    """Claim and run one job. Returns False when the queue is empty."""
    # SKIP LOCKED lets several workers claim different jobs without waiting for each other.
    claimed = db.query(
        """UPDATE jobs SET status = 'running', attempts = attempts + 1 WHERE id = (
               SELECT id FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
           ) RETURNING id, repo_id, (SELECT url FROM repos WHERE repos.id = repo_id) AS url"""
    )
    if not claimed:
        return False
    job = claimed[0]
    report = lambda text: db.query("UPDATE jobs SET progress = %s WHERE id = %s", (text, job["id"]))
    try:
        if config.PUBLIC:
            make_room()
        changed = index_repo(job["repo_id"], job["url"], progress=report)
        status, message = "done", f"{changed} files updated"
    except Exception as e:
        logging.exception("Indexing %s failed", job["url"])
        known = isinstance(e, (RuntimeError, llm.ModelError))  # others may hold details of the server
        status, message = "failed", str(e) if known else "Something went wrong. The server log has the details."
    db.query("UPDATE jobs SET status = %s, progress = %s, finished_at = now() WHERE id = %s", (status, message, job["id"]))
    if config.PUBLIC:  # everything needed later is in the database, so strangers' code does not stay on the disk
        _delete_folder(job["repo_id"])
        if status == "done":
            _upload_file(job["repo_id"]).unlink(missing_ok=True)
    return True


def start_worker(stop: threading.Event):
    # shortcut: assumes one worker process, track a heartbeat per job before running several
    # A project that brings the server down must not do so again on every restart.
    db.query("""UPDATE jobs SET status = 'failed', finished_at = now(), progress = 'The server stopped each time it read this project.'
                WHERE status = 'running' AND attempts >= %s""", (MAX_ATTEMPTS,))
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
