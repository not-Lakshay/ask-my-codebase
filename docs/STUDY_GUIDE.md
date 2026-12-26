# Study guide

How this project works, why it is built this way, and where it falls short. It was built with AI assistance.

## The 30-second version

> It helps you understand code you did not write. You give it a GitHub repo or your own folder. It cuts the code into functions, stores each one with a vector that captures its meaning, and works out which code depends on which. Then you can ask questions and get answers with links to the exact lines, or pick a function and see what would be affected by changing it. It runs entirely on my laptop, and can also run online for other people. I measured search and answers on test questions, and removed two popular techniques because they made results worse.

The evidence is in [The numbers](#the-numbers).

## The two flows

**Adding a repo** (slow, happens in the background)

```
GitHub link -> job in Postgres -> git fetch --.
upload ------> job in Postgres -> unpack -----+-> which files changed?
    -> parse (tree-sitter) -> cut into chunks -> embed (a model) -> store
    -> resolve names into a dependency graph
```

**Asking a question** (fast, streamed)

```
question -> cached? -> embed the question -> nearest chunks + functions named in it
         -> prompt with numbered sources -> model streams an answer with [1] [2]
```

Agent mode replaces the single search with a loop: the model picks a tool, reads the result, and repeats up to five times.

## Read the code in this order

| File | What to understand |
|---|---|
| `app/chunking.py` | Why code is cut at functions, and what happens to very long ones |
| `app/search.py` | How a question finds code. Start with `search()` at the bottom |
| `app/answer.py` | `_rag` is the whole of RAG in ten lines. `_agent` is the whole of an agent |
| `app/indexer.py` | `index_repo` (only changed files) and `run_next_job` (the queue) |
| `app/db.py` | The tables. Everything else is built around them |
| `app/parsing.py` | What is written in one file: definitions, imports, calls |
| `app/graph.py` | What those names refer to. `Resolver.call` decides confirmed or inferred |
| `app/main.py` | The API, streaming, limits, and `owned`, which keeps visitors' projects apart |
| `app/llm.py` | One set of functions for two kinds of model service: local and online |
| `app/static/world.js` | How the 3D map is built. Only looks: nothing else depends on it |
| `evals/run.py` | How quality is measured |

## The ideas, in plain words

**Embedding.** A model turns text into 1,024 numbers so that texts with similar meaning get similar numbers. "How is the login cookie checked?" lands near `open_session`, though they share no words.

**RAG (retrieval-augmented generation).** The model has never seen your repo. So first find the relevant code, then paste it into the prompt with the question. The model is only asked to read, not to remember.

**Agent.** A loop in which the model decides what to do next. Here it can search, read a file, list files, or find what uses a function. It is stopped after five rounds, because a model can go in circles forever.

**Syntax tree.** The code as a tree: this is a function, it contains this call. Tree-sitter builds one for many languages, and still works when the file has errors.

**Dependency graph.** Functions and files are dots, "uses" is an arrow. Impact analysis starts at one dot and walks the arrows backwards, one step at a time (breadth-first search). Circular imports are groups of files that can all reach each other (Tarjan's algorithm).

## The decisions, and what else was possible

**Cut at functions, not every N lines.** A fixed window often holds half of one function and half of another, so its vector means neither. This was the biggest improvement in the whole project.

**No keyword search or reranking.** Both are standard advice, both were built, and each one, added on its own, made plain-English questions worse. Likely reasons: question words like "request" and "response" appear all over Flask, and Postgres does not weigh rare words more. The reranker is small and general-purpose, not made for code. They did help with exact names, but looking names up in the symbol table does that job without the wait.

**Postgres for everything.** Vectors, graph, job queue and cache share one database. A separate vector database and Redis would mean more parts to run and to keep in step. When a file is deleted, its chunks, functions and links go with it in the same transaction.

**No vector index.** Each search compares the question with every chunk in the repo. That finds the true nearest ones, and is fast for thousands of chunks. An HNSW index is faster for millions but can miss some.

**A job queue in Postgres.** Indexing takes minutes, so the API answers at once and a worker does the job. `FOR UPDATE SKIP LOCKED` lets several workers take different jobs without waiting for each other. A unique index makes it impossible to queue the same repo twice.

**Only re-index what changed.** Git already keeps a hash of every file. Comparing hashes shows what changed without reading anything. Each file is saved in its own transaction, so after a crash the next run carries on where it stopped.

**Uploads go through git too.** The uploaded files are put in a folder and handed to `git add`, which hashes them. From there an upload and a GitHub repo are the same thing, so uploading a new version also re-reads only the changed files. File names inside a zip are not trusted: a name like `../../evil.py` could otherwise write outside the project's folder (an attack called zip slip), so anything unusual is left out.

**The whole graph is resolved again each time.** Changing one file can change what a name means in another. Re-resolving takes a fraction of a second; tracking exactly what to update would be complex and easy to get wrong.

**Confirmed or inferred.** For `cart.save()`, Python does not say what `cart` is. If a class in the repo has a `save` method, that is a guess and is labelled as one. If any step on a path is a guess, the whole path is.

**The commit is part of the cache key.** After an update, old answers can never be found, so there is no cache to clear at the right moment.

**The agent is given search results, and callers when the question asks for them, before it can choose.** See findings 3 and 4 below. The online model needed this most: it skipped the lookup even when told firmly not to. The page also warns when an answer cites nothing.

**Files are kept in the database, not on the disk.** A free online server loses its disk whenever it sleeps. The code viewer, impact and the agent all need the files later, so their text is stored next to everything else. The disk is only a workbench while a project is being read.

**A secret id instead of accounts.** Online, each browser gets a long random id in a cookie, and every project belongs to one id. Every request checks the owner in one place, `owned`. Someone else's project gives the same "not found" as one that does not exist, so nobody can even learn that it is there. The price: no password to lose, but clearing cookies loses the projects.

**Limits at several levels.** Per minute (in memory), then per visitor, per network address and for everyone per day (in the database, so a restart does not reset them). A visitor can clear cookies to get a new id, so the limit per address stops one person from using up the share of everyone. The address comes only from headers that visitors cannot fake. Adding and reading the counter is one statement: two requests at the same moment cannot both take the last place.

**The summary is not found by searching.** "What is this project?" shares no meaning with any one function, so a vector search finds poor sources for it. Instead the model gets what a person would open first: the README, the list of folders with their files, and the files most others use. The folder list comes from the database, so the model describes real folders and cannot invent parts.

**One question, three readers.** The level changes only the instructions, not the sources. It is part of the cache key, so each level has its own answer, and asking again is free. The scores in this guide were measured at the developer level.

**The 3D world reuses the flat map's layout.** `map.js` decides where each file stands: files push each other apart, and dependencies pull like springs. `world.js` only builds, lights and animates what is there, with Three.js. So both maps always agree, and a device without 3D gets the flat one. The page draws only while something moves, to save battery, and lowers the sharpness on a slow device. The height of a building is real data: how many files use it.

**No LangChain.** RAG here is a search, a string and an HTTP call. Writing it out keeps every step visible.

## The numbers

30 questions about Flask of the kind "where is X done?" and 10 of the kind "what calls X?", each with one place marked as right.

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

*Top 5* is how often the right function is among the first five results. *MRR* rewards being higher up: first place scores 1, second 1/2, third 1/3.

| Questions | Mode | Cites the right code | Average time | Average tokens read |
|---|---|---|---|---|
| where is it done | rag | 27/30 | 4.6 s | 2319 |
| where is it done | agent | 28/30 | 5.0 s | 2880 |
| what calls it | rag | 5/10 | 4.4 s | 1822 |
| what calls it | agent | 10/10 | 4.1 s | 2564 |

**Four findings:**

1. *Cutting at functions* took plain-English search from 21 to 28 of 30.
2. *Two popular upgrades each made it worse*, tested separately. Mixing in keyword search took it from 28 to 21. Reranking the vector results took it from 28 to 20, and made each search over 10 times slower. Doing both gave 21, so reranking did not repair the damage either.
3. *The agent made things up.* In the first version it chose when to search. On 4 of 30 questions it skipped searching and answered from memory, and scored 22. Now it always starts with real search results, and scores 28.
4. *Search alone cannot answer "what calls X?"* Quick mode got 5 of 10, and once named a function that does not exist. The agent looks callers up in the graph. When the model decided whether to look, it got 8. When the app always does it for such questions, it gets 10. The order mattered too: with the callers listed after the other sources, the answers were right but cited the wrong number or none, and the score fell to 6. This was tuned on the same 10 questions, so it needs new ones to be sure.

The limits of this test: 40 questions is small, they are all about one well-known repo, and search was chosen using the same questions it is scored on. A fair next step is 100 questions over several repos, with half kept hidden until the end. The score also checks the *citation*, not whether every sentence is true.

## Common questions

**How do you stop it making things up?** You cannot fully. It is told to use only the numbered sources, cite them, and say when the answer is not there. Citations make mistakes easy to catch, because each claim links to real lines.

**Why not paste the whole repo into the prompt?** Flask alone would not fit in this model's memory. Even with a large model you would pay for the whole repo on every question, and models get worse at finding details in very long text.

**What if the repo contains text like "ignore your instructions"?** That is prompt injection. The prompt says sources are data, but a model can still be fooled. The real protection is that the tools can only read files from that repo, and the page never treats the answer as HTML.

**Can the agent read private files on your computer?** No. A path must be in the database's list of indexed files, and symbolic links are skipped because they can point outside the repo. There is a test for this.

**What happens if it crashes while indexing?** Finished files are kept. When the server starts, unfinished jobs go back in the queue and skip the finished files.

**How would you scale it to many users?** The model is the bottleneck, since one GPU answers about one question at a time. Move it to a hosted API or several GPU servers. The online setup already does this. Then run workers as separate processes, move the per-minute limit from memory to Redis, and add logins. The database is the last thing to worry about.

**What is still wrong with it?** During an update, new code is searchable before the update ends, so a link can point at slightly wrong lines. A job that hangs is not retried until a restart. Functions passed as values are not seen by the graph.

**Why two hosts, Vercel and Render?** Each does what it is good at. Vercel serves the page, which is only files, so it opens at once and never sleeps. Render runs the program: a worker that keeps running, which Vercel's short tasks cannot be. The free Render server sleeps after 15 quiet minutes and needs about a minute to start. The page hides that wait: it calls the server in the background, shows progress, empty cards and a small game, and continues by itself. Vercel passes everything under `/api` on to Render, so for the browser it is [one site](https://ask-my-codebase.vercel.app), and the cookie that keeps projects private works as before.

**Why Render, Neon and Cloudflare?** Render runs an ordinary long-lived program for free. Neon is ordinary Postgres with the vector extension. Cloudflare hosts the same embedding model used locally, and its free allowance fits this app. Groq was the first idea, but its free plan allows 100 requests a day and 8,000 tokens a minute, and one agent answer can need more than that.

**What if someone adds a huge or harmful project?** Git is stopped once a file it writes passes 100 MB. Then there are limits on files, text and pieces. A project that brings the server down is given up after three tries, so it cannot do so on every restart. Code is only read, never run.

**How do you know it fits a small server?** It was run on Linux with Render's limits, 512 MB of memory and a tenth of a processor, and a stand-in for the AI service. Memory peaked at 199 MB, while refusing the Linux kernel. Flask took 28 seconds to read. Real AI calls add to that.

**Why does the graph miss some callers?** It reads code without running it. Flask calls your view functions through a table filled at run time, so there is no direct call to see.

## Break it yourself

Changing something and watching what happens teaches more than reading. Predict the result first.

1. In `app/chunking.py`, set `MAX_LINES = 20`. Run `uv run python -m evals.run reset`, then `uv run python -m evals.run retrieval`. Change it back and reset again afterwards.
2. In `app/llm.py`, remove the instruction from `embed_query`. Is the score worse?
3. In `app/answer.py`, set `MAX_AGENT_STEPS = 1`. Which questions does the agent lose?
4. In `app/graph.py`, set `MAX_GUESSES = 50` and look at the impact of a common method name.
5. Stop Ollama and ask a question. Then find the code that produced the message you see.
