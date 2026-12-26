"""Build the static demo in public/: three projects with full maps, and answers recorded from the real model.

Flask's answers come from `python -m evals.run answers`. The others are asked here, unless already saved.
"""

import json
import shutil
import time

from app import db, graph
from app.answer import READERS, STEPS, Sources, _agent, _rag, collect
from app.indexer import index_repo, repo_dir
from app.main import repo_file, repo_impact
from evals.run import COMMIT, HERE, URL, build

NOTE = ("This online version is a recording. The maps and impact are complete, and the answers are real ones from a small "
        "local model, so some are wrong. To add your own project, use the full app.")
OTHERS = {
    "https://github.com/expressjs/express": ("43fca52d28a422c8be48fd489cbd4f2d6152bab6", "LICENSE", [
        "What happens when a request comes in?", "How does Express send a JSON response?", "How are view templates found and rendered?",
        "How does it decide whether a cached response is still fresh?", "Where are the default settings of an app set?"]),
    "https://github.com/pallets/click": ("433aba86a63681012bf7173a8881d3aca0ecc9e8", "LICENSE.txt", [
        "How does a decorated function become a command?", "How are command line options parsed?", "How does Click ask the user for missing input?",
        "How is the help page put together?", "How does it run a command inside a test?"]),
}


def record(repo_id, url, questions):
    """Answers for one project, asked once and then kept in evals/results/."""
    saved = HERE / "results" / f"demo-{url.rpartition('/')[2]}.json"
    if saved.exists():
        return json.loads(saved.read_text("utf-8"))
    collect(_rag(repo_id, "warm up", Sources()))
    answers = []
    for question in questions:
        for mode, run in (("rag", _rag), ("agent", _agent)):
            started = time.perf_counter()
            result = collect(run(repo_id, question, Sources()))
            answers.append({"question": question, "mode": mode, "total_ms": round((time.perf_counter() - started) * 1000), **result})
    saved.write_text(json.dumps(answers, indent=1), "utf-8")
    return answers


def guide(repo_id, url):
    """The summary and the guided path at every level, asked once and then kept in evals/results/."""
    saved = HERE / "results" / f"guide-{url.rpartition('/')[2]}.json"
    if not saved.exists():
        answers = []
        for step, question in enumerate(STEPS):
            for level in READERS:
                started = time.perf_counter()
                result = collect(_rag(repo_id, question, Sources(), level, step=step))
                answers.append({"step": step, "level": level, "total_ms": round((time.perf_counter() - started) * 1000), **result})
        saved.write_text(json.dumps(answers, indent=1), "utf-8")
    return json.loads(saved.read_text("utf-8"))


def shown(path):
    """Left out: tests, docs and examples, which would make the download several times larger."""
    return path.startswith(("src/", "lib/")) or "/" not in path


public = HERE.parent / "public"
data = public / "demo"
shutil.rmtree(data, ignore_errors=True)
shutil.copytree(HERE.parent / "app" / "static", public, dirs_exist_ok=True)
data.mkdir()
write = lambda name, content: (data / name).write_text(json.dumps(content), "utf-8")

db.start()
projects = []
for number, url in enumerate([*OTHERS, URL], 1):
    if url == URL:
        repo_id, commit, licence, answers = build(True), COMMIT, "LICENSE.txt", json.loads((HERE / "results" / "answers.json").read_text("utf-8"))
    else:
        commit, licence, questions = OTHERS[url]
        # Like the eval copies, it has no job, so it stays out of the app's list of projects.
        repo_id = db.query("INSERT INTO repos (url) VALUES (%s) ON CONFLICT (owner, url) DO UPDATE SET url = excluded.url RETURNING id",
                           (f"demo:{url}",))[0]["id"]
        index_repo(repo_id, url, commit)
        answers = record(repo_id, url, questions)
    answers = answers + guide(repo_id, url)
    drawn = graph.file_graph(repo_id)
    symbols = [s for s in graph.find_symbols(repo_id, "", limit=100_000) if shown(s["path"])]
    impact = {s["id"]: repo_impact(repo_id, symbol_id=s["id"]) for s in symbols}
    impact |= {f["path"]: repo_impact(repo_id, path=f["path"]) for f in drawn["files"]}
    # Every file the demo can link to: on the map, cited, or using something that is on the map.
    linked = {f["path"] for f in drawn["files"]} | {s["path"] for a in answers for s in a["sources"]} | {r["path"] for rows in impact.values() for r in rows}
    files = db.query("SELECT count(*)::int AS n FROM files WHERE repo_id = %s", (repo_id,))[0]["n"]
    projects.append({"id": number, "url": url, "commit": commit, "status": "done", "progress": "", "files": files})
    write(f"{number}-graph.json", drawn)
    write(f"{number}-impact.json", impact)
    write(f"{number}-files.json", {path: repo_file(repo_id, path)["text"] for path in sorted(linked)})
    write(f"{number}.json", {"symbols": symbols, "answers": answers})
    shutil.copy(repo_dir(repo_id) / licence, data / f"{url.rpartition('/')[2]}-license.txt")  # the demo shows its code
    print(url, len(answers), "answers,", len(impact), "impact reports,", len(linked), "files", flush=True)
write("projects.json", projects)

page = (public / "index.html").read_text("utf-8")
marker = '<script src="map.js'
assert page.count(marker) == 1
(public / "index.html").write_text(page.replace(marker, f"<script>window.DEMO = {json.dumps(NOTE)}</script>\n{marker}"), "utf-8")
