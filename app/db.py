import atexit

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from app import config

# No index on chunks.embedding: an exact scan has perfect recall and is fast at this size.
# shortcut: every search scans all of a repo's chunks, add an HNSW index past ~100k chunks per repo
SCHEMA = f"""
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS repos (
    id serial PRIMARY KEY,
    owner text NOT NULL DEFAULT '',  -- a visitor's secret id, or '' when the app is not public
    url text NOT NULL,
    commit text,
    used_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS files (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    path text NOT NULL,
    sha text NOT NULL,
    content text NOT NULL DEFAULT '',  -- kept here because an online server loses its disk whenever it sleeps
    UNIQUE (repo_id, path)
);
CREATE TABLE IF NOT EXISTS chunks (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    file_id int NOT NULL REFERENCES files ON DELETE CASCADE,
    symbol text NOT NULL,
    start_line int NOT NULL,
    end_line int NOT NULL,
    content text NOT NULL,
    embedding vector({config.EMBED_DIM}) NOT NULL,
    words tsvector NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_repo ON chunks (repo_id);
CREATE INDEX IF NOT EXISTS chunks_file ON chunks (file_id);
CREATE INDEX IF NOT EXISTS chunks_words ON chunks USING gin (words);
CREATE TABLE IF NOT EXISTS symbols (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    file_id int NOT NULL REFERENCES files ON DELETE CASCADE,
    qualname text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    start_line int NOT NULL,
    end_line int NOT NULL
);
CREATE INDEX IF NOT EXISTS symbols_file ON symbols (file_id);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols (repo_id, name);
-- What each file mentions, exactly as written. Kept so that one changed file does not mean re-parsing all.
CREATE TABLE IF NOT EXISTS refs (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    file_id int NOT NULL REFERENCES files ON DELETE CASCADE,
    symbol_id int REFERENCES symbols ON DELETE CASCADE,
    kind text NOT NULL,
    target text NOT NULL,
    line int NOT NULL,
    name text,
    alias text,
    load_time text NOT NULL
);
CREATE INDEX IF NOT EXISTS refs_repo ON refs (repo_id);
CREATE INDEX IF NOT EXISTS refs_file ON refs (file_id);
CREATE INDEX IF NOT EXISTS refs_symbol ON refs (symbol_id);
-- The dependency graph: refs resolved to what they point at. Rebuilt whenever a repo changes.
CREATE TABLE IF NOT EXISTS edges (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    kind text NOT NULL,
    from_file int NOT NULL REFERENCES files ON DELETE CASCADE,
    from_symbol int REFERENCES symbols ON DELETE CASCADE,
    to_file int NOT NULL REFERENCES files ON DELETE CASCADE,
    to_symbol int REFERENCES symbols ON DELETE CASCADE,
    line int NOT NULL,
    confirmed bool NOT NULL,
    load_time text NOT NULL
);
CREATE INDEX IF NOT EXISTS edges_repo ON edges (repo_id);
CREATE INDEX IF NOT EXISTS edges_from_file ON edges (from_file);
CREATE INDEX IF NOT EXISTS edges_to_file ON edges (to_file);
CREATE INDEX IF NOT EXISTS edges_from_symbol ON edges (from_symbol);
CREATE INDEX IF NOT EXISTS edges_to_symbol ON edges (to_symbol);
CREATE TABLE IF NOT EXISTS jobs (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'queued',
    progress text NOT NULL DEFAULT '',
    attempts int NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
);
-- At most one unfinished job per repo, enforced by the database rather than by app code.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active ON jobs (repo_id) WHERE status IN ('queued', 'running');
CREATE TABLE IF NOT EXISTS answers (
    key text PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    events jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
    id serial PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    mode text NOT NULL,
    cached bool NOT NULL,
    first_token_ms int,
    total_ms int NOT NULL,
    tokens_in int NOT NULL,
    tokens_out int NOT NULL
);
-- What each visitor, and everyone together, has used today.
CREATE TABLE IF NOT EXISTS daily (
    day date NOT NULL,
    who text NOT NULL,
    what text NOT NULL,
    used int NOT NULL,
    PRIMARY KEY (day, who, what)
);
-- Databases made before the app could be public.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS owner text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS used_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE repos DROP CONSTRAINT IF EXISTS repos_url_key;
ALTER TABLE files ADD COLUMN IF NOT EXISTS content text NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS repos_owner_url ON repos (owner, url);
"""

_server = None  # keeps the bundled Postgres alive; it stops when this process exits
pool: ConnectionPool | None = None


def start():
    global _server, pool
    if pool:
        return
    url = config.DATABASE_URL
    if not url:
        import pixeltable_pgserver

        config.DATA_DIR.mkdir(parents=True, exist_ok=True)
        _server = pixeltable_pgserver.get_server(config.DATA_DIR / "pg")
        url = _server.get_uri()
    # check: an online database drops idle connections when it goes to sleep
    pool = ConnectionPool(url, kwargs={"row_factory": dict_row}, check=ConnectionPool.check_connection, open=True)
    atexit.register(pool.close)
    with pool.connection() as conn:
        conn.execute(SCHEMA)


def query(sql, params=()):
    with pool.connection() as conn:
        cur = conn.execute(sql, params)
        return cur.fetchall() if cur.description else []
