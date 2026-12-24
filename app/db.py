from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from app import config

# No index on chunks.embedding: an exact scan has perfect recall and is fast at this size.
# shortcut: every search scans all of a repo's chunks, add an HNSW index past ~100k chunks per repo
SCHEMA = f"""
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS repos (
    id serial PRIMARY KEY,
    url text UNIQUE NOT NULL,
    commit text
);
CREATE TABLE IF NOT EXISTS files (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    path text NOT NULL,
    sha text NOT NULL,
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
CREATE TABLE IF NOT EXISTS jobs (
    id serial PRIMARY KEY,
    repo_id int NOT NULL REFERENCES repos ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'queued',
    progress text NOT NULL DEFAULT '',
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
    pool = ConnectionPool(url, kwargs={"row_factory": dict_row}, open=True)
    with pool.connection() as conn:
        conn.execute(SCHEMA)


def query(sql, params=()):
    with pool.connection() as conn:
        cur = conn.execute(sql, params)
        return cur.fetchall() if cur.description else []
