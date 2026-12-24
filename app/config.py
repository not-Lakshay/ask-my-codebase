import os
from pathlib import Path

DATA_DIR = Path(os.getenv("AMC_DATA_DIR", Path.home() / ".ask-my-codebase"))
DATABASE_URL = os.getenv("DATABASE_URL")  # unset: start the bundled Postgres
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434")
CHAT_MODEL = os.getenv("CHAT_MODEL", "qwen3.5:4b")
EMBED_MODEL = os.getenv("EMBED_MODEL", "qwen3-embedding:0.6b")
EMBED_DIM = 1024  # must match EMBED_MODEL; changing either means re-indexing
RERANK_MODEL = "jinaai/jina-reranker-v1-turbo-en"
CONTEXT_TOKENS = 16384
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "10"))
