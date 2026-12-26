# Codebase Intelligence

Point it at a GitHub repo, or upload a folder or .zip. It explains the project first, to beginners and developers alike:

- **Read** a summary: what the project is, and what each part of it does. Every explanation comes at three levels: new to code, learning, developer.
- **Ask** questions in plain English and get answers that link to the exact lines they came from.
- **See** how the files depend on each other as a small 3D world: folders are islands, files are buildings (taller when more files use them), dependencies are arcs. There is a flat map too, which is used when a device cannot show 3D.
- **Check impact** before changing a file or function: everything that depends on it, with the line that proves it.

Everything runs on your own computer with free local models. No API key. It can also run [online for other people](docs/DEPLOY.md), with hosted models.

**[Use it online](https://codebase-intelligence-ch5t.onrender.com)** with your own project. It sleeps when nobody uses it, so the first visit can take a minute.

**[Try the demo](https://ask-my-codebase.vercel.app)**, which opens at once. It is a recording: full maps of [Flask](https://github.com/pallets/flask), [Express](https://github.com/expressjs/express) and [Click](https://github.com/pallets/click) with real answers, but no live model, because Vercel cannot run one.

![The Flask source as a 3D world at night: folders are islands, files are buildings. One file is marked blue, and everything that depends on it is red](docs/screenshot.jpg)

## Run it

You need Python 3.12 or newer, [uv](https://docs.astral.sh/uv/), git and [Ollama](https://ollama.com). It was built and tested on Windows 11 with an RTX 4060 (8 GB).

```
ollama pull qwen3.5:4b
ollama pull qwen3-embedding:0.6b
uv sync
uv run uvicorn app.main:app --port 8010
```

Open http://localhost:8010, then paste a GitHub link or upload a project. Postgres comes bundled as a Python package, so there is no database to install. Data is kept in `.ask-my-codebase` in your home folder.

Settings are environment variables: `CHAT_MODEL`, `EMBED_MODEL`, `OLLAMA_URL`, `DATABASE_URL`, `AMC_DATA_DIR` and `RATE_LIMIT_PER_MINUTE`. For an online copy also `PUBLIC`, `AI_URL` and `AI_KEY`; see [docs/DEPLOY.md](docs/DEPLOY.md).

## How well it works

30 hand-written questions about Flask 3.1.0 of the kind "where is X done?", and 10 of the kind "what calls X?". An answer counts only if it points at the one place marked as right.

**Search:** is the right function in the results?

| Asking by | Chunks | Search | Right in top 1 | Right in top 5 | MRR | Average time |
|---|---|---|---|---|---|---|
| meaning | fixed windows | vector | 6/30 | 21/30 | 0.40 | 60 ms |
| meaning | functions | vector | 17/30 | 28/30 | 0.69 | 57 ms |
| meaning | functions | keyword | 2/30 | 11/30 | 0.19 | 7 ms |
| meaning | functions | hybrid | 9/30 | 21/30 | 0.48 | 79 ms |
| meaning | functions | hybrid + rerank | 12/30 | 21/30 | 0.53 | 714 ms |
| meaning | functions | vector + rerank | 12/30 | 20/30 | 0.52 | 829 ms |
| meaning | functions | default | 17/30 | 28/30 | 0.69 | 60 ms |
| name | functions | vector | 13/30 | 28/30 | 0.64 | 53 ms |
| name | functions | keyword | 14/30 | 26/30 | 0.61 | 1 ms |
| name | functions | hybrid | 17/30 | 27/30 | 0.72 | 70 ms |
| name | functions | hybrid + rerank | 24/30 | 30/30 | 0.88 | 763 ms |
| name | functions | vector + rerank | 21/30 | 28/30 | 0.80 | 731 ms |
| name | functions | default | 26/30 | 30/30 | 0.92 | 79 ms |

**Answers:** does the final answer cite the right function?

| Questions | Mode | Cites the right code | Average time | Average tokens read |
|---|---|---|---|---|
| where is it done | rag | 27/30 | 4.6 s | 2319 |
| where is it done | agent | 28/30 | 5.0 s | 2880 |
| what calls it | rag | 5/10 | 4.4 s | 1822 |
| what calls it | agent | 10/10 | 4.1 s | 2564 |

This is a small test: a difference of two or three could be luck. "Default" is what the app uses. Times are from the laptop below.

Keyword search ("hybrid" mixes it with vector search) and reranking are common advice. On plain-English questions each made results worse on its own: from 28 right in the top 5 to 21 with keyword search, and to 20 with reranking. So the app uses neither. It searches by meaning, and looks names up directly in its table of functions.

Switching the parser from Python's own to tree-sitter left the search scores [unchanged](evals/results/retrieval-before-tree-sitter.md). Run it yourself with `uv run python -m evals.run retrieval` or `answers`.

## Main design decisions

- **Code is cut at functions**, not every N lines. This helped more than anything else.
- **Every dependency is labelled confirmed or inferred**, and a chain is only as certain as its weakest link.
- **Postgres does everything:** vectors, graph, job queue and cache. No Redis or separate vector database.
- **Only changed files are re-indexed**, found by comparing git's own file hashes.
- **The agent always starts from real search results.** When it could choose, it sometimes answered from memory. Questions about callers start with a lookup in the graph, for the same reason.

The reasons and alternatives are in the [study guide](docs/STUDY_GUIDE.md).

## What it does not do

- Dependencies are read from Python and JavaScript only. Other languages can be asked about but have no map.
- A link is **confirmed** when the name was followed to one definition, and **inferred** when only the method name matches. Functions passed around as values, and code chosen while the program runs, are not seen.
- Each question stands alone. There are no follow-ups.
- There are no accounts. On your own computer, everyone who can open the app sees and can remove every project. With `PUBLIC=1` each browser has its own private projects, and loses them if its cookies are cleared.

## Learn how it works

[docs/STUDY_GUIDE.md](docs/STUDY_GUIDE.md) walks through the code, the design decisions, and common questions.

## Tests

```
uv run pytest
```

They use a real Postgres and real git, with the models replaced by fakes.
