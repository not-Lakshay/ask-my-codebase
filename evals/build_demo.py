"""Build the static demo in public/ from the answers recorded by `python -m evals.run answers`."""

import json
import shutil

from app import db, graph
from app.indexer import repo_dir
from app.main import repo_impact
from evals.run import COMMIT, HERE, URL, build

NOTE = ("Recorded demo on Flask 3.1.0: real answers from a small local model to all 40 test questions, "
        "including the ones it got wrong. The map and impact are complete for src/.")

db.start()
repo_id = build(True)
# Someone may still read the recorded graph for months, so leave out what is not Flask itself.
symbols = [s for s in graph.find_symbols(repo_id, "", limit=100_000) if s["path"].startswith("src/")]
drawn = graph.file_graph(repo_id)
impact = {s["id"]: repo_impact(repo_id, symbol_id=s["id"]) for s in symbols}
impact |= {f["path"]: repo_impact(repo_id, path=f["path"]) for f in drawn["files"]}
demo = {
    "repo": {"id": 1, "url": URL, "commit": COMMIT, "status": "done", "progress": "", "files": len(drawn["files"])},
    "graph": drawn, "symbols": symbols, "answers": json.loads((HERE / "results" / "answers.json").read_text("utf-8")),
}

public = HERE.parent / "public"
shutil.copytree(HERE.parent / "app" / "static", public, dirs_exist_ok=True)
shutil.copy(repo_dir(repo_id) / "LICENSE.txt", public / "flask-license.txt")  # the demo shows Flask's code
page = (public / "index.html").read_text("utf-8")
marker = '<script src="map.js">'
assert page.count(marker) == 1
(public / "index.html").write_text(page.replace(marker, f"<script>window.DEMO = {json.dumps(NOTE)}</script>\n{marker}"), "utf-8")
(public / "demo.json").write_text(json.dumps(demo), "utf-8")
(public / "impact.json").write_text(json.dumps(impact), "utf-8")
print(f"Wrote {len(demo['answers'])} answers and {len(impact)} impact reports to {public}")
