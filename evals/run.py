"""Measure quality on questions written for this project about Flask 3.1.0.

    python -m evals.run retrieval   does search find the right function?
    python -m evals.run answers     does the final answer cite the right function?
    python -m evals.run reset       forget the indexed copies, after changing how code is cut up

Results are printed and saved to evals/results/.
"""

import json
import re
import sys
import time
from pathlib import Path

from app import config, db
from app.answer import Sources, _agent, _rag, collect
from app.indexer import index_repo
from app.search import search

URL = "https://github.com/pallets/flask"
COMMIT = "ab8149664182b662453a563161aa89013c806dc9"  # 3.1.0, pinned so scores stay comparable
HERE = Path(__file__).parent
QUESTIONS = json.loads((HERE / "questions.json").read_text("utf-8"))  # "where is X done?"
CALLERS = json.loads((HERE / "callers.json").read_text("utf-8"))  # "what calls X?"


def build(by_function):
    """Index Flask under its own name. It has no job, so it stays out of the app's repo list."""
    name = f"eval:flask:{'functions' if by_function else 'windows'}"
    repo_id = db.query(
        "INSERT INTO repos (url) VALUES (%s) ON CONFLICT (owner, url) DO UPDATE SET url = excluded.url RETURNING id", (name,)
    )[0]["id"]
    index_repo(repo_id, URL, COMMIT, by_function)
    return repo_id


def is_right(chunk, question):
    return chunk["path"] == question["path"] and question["line"] in chunk["content"]


def retrieval():
    repos = {"fixed windows": build(False), "functions": build(True)}
    setups = [("fixed windows", "vector"), ("functions", "vector"), ("functions", "keyword"),
              ("functions", "hybrid"), ("functions", "hybrid + rerank"), ("functions", "vector + rerank"), ("functions", "default")]
    search(repos["functions"], "warm up", mode="vector + rerank")  # load models before timing anything
    table = ["| Asking by | Chunks | Search | Right in top 1 | Right in top 5 | MRR | Average time |", "|---|---|---|---|---|---|---|"]
    for by, chunks, mode in [("meaning", *s) for s in setups] + [("name", *s) for s in setups[1:]]:
        ranks, started = [], time.perf_counter()
        for q in QUESTIONS:
            text = q["q"] if by == "meaning" else f"What does {re.search(r'(?:def|class) (\w+)', q['line'])[1]}() do?"
            found = search(repos[chunks], text, k=10, mode=mode)
            ranks.append(next((i for i, c in enumerate(found, 1) if is_right(c, q)), None))
        ms = (time.perf_counter() - started) * 1000 / len(QUESTIONS)
        top = lambda k: sum(r is not None and r <= k for r in ranks)
        mrr = sum(1 / r for r in ranks if r) / len(ranks)
        table.append(f"| {by} | {chunks} | {mode} | {top(1)}/30 | {top(5)}/30 | {mrr:.2f} | {ms:.0f} ms |")
        print(table[-1], flush=True)
        print("   missed top 5:", [q["line"][:32] for q, r in zip(QUESTIONS, ranks) if r is None or r > 5], flush=True)
    return table


def answers():
    repo_id = build(True)
    table = ["| Questions | Mode | Cites the right code | Average time | Average tokens read |", "|---|---|---|---|---|"]
    collect(_rag(repo_id, "warm up", Sources()))  # load models before timing anything
    transcripts = []
    runs = [(s, qs, name, run) for s, qs in (("where is it done", QUESTIONS), ("what calls it", CALLERS))
            for name, run in (("rag", _rag), ("agent", _agent))]
    for subject, questions, name, run in runs:
        right, tokens, started = 0, 0, time.perf_counter()
        for q in questions:
            asked = time.perf_counter()
            result = collect(run(repo_id, q["q"], Sources()))
            ms = round((time.perf_counter() - asked) * 1000)
            cited = {int(n) for group in re.findall(r"\[(\d+(?:, ?\d+)*)\]", result["text"]) for n in group.split(",")}
            ok = any(is_right(s, q) for i, s in enumerate(result["sources"], 1) if i in cited)
            right += ok
            tokens += result["in"]
            transcripts.append({"question": q["q"], "mode": name, "right": ok, "total_ms": ms, **result})
            print(name, "ok  " if ok else "MISS", len(result["steps"]), "steps |", q["q"], flush=True)
        seconds = (time.perf_counter() - started) / len(questions)
        table.append(f"| {subject} | {name} | {right}/{len(questions)} | {seconds:.1f} s | {tokens // len(questions)} |")
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / "answers.json").write_text(json.dumps(transcripts, indent=1), "utf-8")
    return table


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else ""
    if what not in ("retrieval", "answers", "reset"):
        sys.exit(__doc__)
    db.start()
    if what == "reset":
        db.query("DELETE FROM repos WHERE url LIKE 'eval:%%'")
        sys.exit()
    table = {"retrieval": retrieval, "answers": answers}[what]()
    text = f"Models: {config.CHAT_MODEL}, {config.EMBED_MODEL}, {config.RERANK_MODEL}\n\n" + "\n".join(table) + "\n"
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / f"{what}.md").write_text(text, "utf-8")
    print("\n" + text)
