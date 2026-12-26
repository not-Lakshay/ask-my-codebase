import os
from pathlib import Path

DATA_DIR = Path(os.getenv("AMC_DATA_DIR", Path.home() / ".ask-my-codebase"))
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()  # unset: start the bundled Postgres. strip: see AI_KEY
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434")
AI_URL = os.getenv("AI_URL", "").strip()  # an online service that speaks the OpenAI format; unset: use Ollama
AI_KEY = os.getenv("AI_KEY", "").strip()  # strip: keys are often pasted with a space or a line break
CHAT_MODEL = os.getenv("CHAT_MODEL", "qwen3.5:4b")
EMBED_MODEL = os.getenv("EMBED_MODEL", "qwen3-embedding:0.6b")
EMBED_DIM = 1024  # must match EMBED_MODEL; changing either means re-indexing
RERANK_MODEL = "jinaai/jina-reranker-v1-turbo-en"
CONTEXT_TOKENS = 16384
RATE_LIMIT_PER_MINUTE = int(os.getenv("RATE_LIMIT_PER_MINUTE", "10"))

# On when strangers can reach the app: every visitor gets private projects, and the limits below apply.
PUBLIC = os.getenv("PUBLIC") == "1"
# Per day, (one visitor, one network address, everyone together). They keep the site inside the free plans of the services it uses.
DAILY_QUESTIONS = (25, 50, 100)  # an agent answer counts as 3, a repeated question as 0
DAILY_PROJECTS = (5, 10, 30)
PROXY_SECRET = os.getenv("PROXY_SECRET", "").strip()  # Vercel sends it too, to prove that the address it reports is real
KEEP_DAYS = 7  # projects nobody opens for this long are deleted
MAX_STORED_CHUNKS = 50_000  # about 550 MB of database; past it, the projects opened longest ago go first
