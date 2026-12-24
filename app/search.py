"""Find the chunks that best answer a question: vector + keyword search, merged, then reranked."""

import re
from functools import lru_cache

from app import config, db, llm

CANDIDATES = 20
MODES = ("vector", "keyword", "hybrid", "rerank")

COLUMNS = "c.id, f.path, c.symbol, c.start_line, c.end_line, c.content"


def vector_search(repo_id, question):
    return db.query(
        f"""SELECT {COLUMNS} FROM chunks c JOIN files f ON f.id = c.file_id
            WHERE c.repo_id = %s ORDER BY c.embedding <=> %s::vector LIMIT %s""",
        (repo_id, llm.embed_query(question), CANDIDATES),
    )


def keyword_search(repo_id, question):
    # Any word may match; ranking puts chunks that match more of them first.
    terms = " or ".join(re.findall(r"\w+", question))
    return db.query(
        f"""SELECT {COLUMNS} FROM chunks c JOIN files f ON f.id = c.file_id, websearch_to_tsquery('english', %s) q
            WHERE c.repo_id = %s AND c.words @@ q ORDER BY ts_rank(c.words, q, 1) DESC, c.id LIMIT %s""",
        (terms, repo_id, CANDIDATES),
    )


def fuse(*rankings):
    """Reciprocal rank fusion: merge by position, because the two kinds of score are not comparable."""
    scores, rows = {}, {}
    for ranking in rankings:
        for rank, row in enumerate(ranking, 1):
            scores[row["id"]] = scores.get(row["id"], 0) + 1 / (60 + rank)
            rows[row["id"]] = row
    return [rows[i] for i in sorted(scores, key=scores.get, reverse=True)]


@lru_cache(maxsize=1)
def _reranker():
    from fastembed.rerank.cross_encoder import TextCrossEncoder

    return TextCrossEncoder(config.RERANK_MODEL, cache_dir=str(config.DATA_DIR / "models"))


def rerank(question, rows):
    """A cross-encoder reads question and chunk together: more accurate, too slow for the whole repo."""
    scores = list(_reranker().rerank(question, [f"{r['path']} {r['symbol']}\n{r['content']}" for r in rows]))
    return [r for _, r in sorted(zip(scores, rows), key=lambda pair: pair[0], reverse=True)]


def search(repo_id, question, k=6, mode="rerank"):
    if mode == "vector":
        return vector_search(repo_id, question)[:k]
    if mode == "keyword":
        return keyword_search(repo_id, question)[:k]
    rows = fuse(vector_search(repo_id, question), keyword_search(repo_id, question))[:CANDIDATES]
    return (rerank(question, rows) if mode == "rerank" and rows else rows)[:k]
