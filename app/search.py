"""Find the chunks that best answer a question.

The app searches by meaning (vectors) and puts code the question names outright first ("default" mode).
Keyword search, fusion and reranking are the usual next steps, but they scored worse here, so only
evals/run.py uses them. See evals/results/retrieval.md.
"""

import re
from functools import lru_cache

from app import config, db, llm

CANDIDATES = 20
COLUMNS = "c.id, f.path, c.symbol, c.start_line, c.end_line, c.content"


def names_in(question):
    """Words that look like code: open_session, Config.from_file, `flash`, run(), or a question of one word."""
    words = re.findall(r"[A-Za-z_$][\w$]*(?:\.[\w$]+)*", question)
    return [
        w for w in words
        if "_" in w or "." in w or re.search("[a-z][A-Z]", w) or len(words) == 1 or f"`{w}`" in question or f"{w}(" in question
    ]


def named_chunks(repo_id, question):
    """Chunks holding the definitions of functions and classes that the question mentions by name."""
    names = names_in(question)
    return names and db.query(
        f"""SELECT {COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
            JOIN LATERAL (SELECT * FROM chunks WHERE file_id = s.file_id AND s.start_line BETWEEN start_line AND end_line
                          ORDER BY start_line DESC LIMIT 1) c ON true
            WHERE s.repo_id = %s AND (s.qualname = ANY(%s) OR s.name = ANY(%s))
            ORDER BY f.path ~ '(^|/)tests?/', s.qualname <> ALL(%s), s.id LIMIT 3""",
        (repo_id, names, names, names),
    )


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


def search(repo_id, question, k=6, mode="default"):
    if mode == "default":
        rows = [*named_chunks(repo_id, question), *vector_search(repo_id, question)]
        return list({r["id"]: r for r in rows}.values())[:k]
    if mode == "vector":
        return vector_search(repo_id, question)[:k]
    if mode == "keyword":
        return keyword_search(repo_id, question)[:k]
    rows = vector_search(repo_id, question)
    if mode in ("hybrid", "hybrid + rerank"):
        rows = fuse(rows, keyword_search(repo_id, question))[:CANDIDATES]
    return (rerank(question, rows) if mode.endswith("rerank") and rows else rows)[:k]
