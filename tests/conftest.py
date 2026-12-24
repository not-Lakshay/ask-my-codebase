import json

import pytest

from app import config, db, indexer, llm


def fake_embed(texts):
    """Needs no model: a vector that depends only on the length of the text."""
    return [json.dumps([1.0 if i == len(t) % config.EMBED_DIM else 0.0 for i in range(config.EMBED_DIM)]) for t in texts]


@pytest.fixture(scope="session")
def database(tmp_path_factory):
    config.DATA_DIR = tmp_path_factory.mktemp("data")
    config.DATABASE_URL = None
    db.start()


@pytest.fixture(scope="module")
def index_files(database):
    """Index a dictionary of files as a repo, without git. Returns the repo id."""
    def index(files):
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(llm, "embed", fake_embed)
            patch.setattr(indexer, "_checkout", lambda url, folder, ref: "abc123")
            patch.setattr(indexer, "_tracked_files", lambda folder: {path: str(hash(text)) for path, text in files.items()})
            repo_id = db.query("INSERT INTO repos (url) VALUES (gen_random_uuid()::text) RETURNING id")[0]["id"]
            for path, text in files.items():
                target = indexer.repo_dir(repo_id) / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text, "utf-8")
            indexer.index_repo(repo_id, "")
        return repo_id
    return index
