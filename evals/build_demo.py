"""Build the static demo in public/ from the answers recorded by `python -m evals.run answers`."""

import json
from pathlib import Path

from evals.run import COMMIT, HERE, URL

NOTE = ("This is a recorded demo on Flask 3.1.0: real answers from a local 4B model to all 30 eval questions, "
        "including the ones it got wrong. Clone the project to ask your own.")

page = (HERE.parent / "app" / "static" / "index.html").read_text("utf-8")
answers = json.loads((HERE / "results" / "answers.json").read_text("utf-8"))
repo = {"id": 1, "url": URL, "commit": COMMIT, "status": "done", "progress": "", "files": 0, "chunks": 0}

public = HERE.parent / "public"
public.mkdir(exist_ok=True)
marker = "<script>\n"
assert page.count(marker) == 1
(public / "index.html").write_text(page.replace(marker, f"<script>\nwindow.DEMO = {json.dumps(NOTE)}\n"), "utf-8")
(public / "demo.json").write_text(json.dumps({"repo": repo, "answers": answers}), "utf-8")
print(f"Wrote {len(answers)} answers to {public}")
