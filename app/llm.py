"""Everything that talks to Ollama."""

import json
from contextlib import contextmanager

import httpx

from app import config

client = httpx.Client(base_url=config.OLLAMA_URL, timeout=httpx.Timeout(300, connect=5))


class ModelError(Exception):
    """A model problem the user can fix; the message is safe to show them."""


@contextmanager
def _post(path, body):
    try:
        with client.stream("POST", path, json=body) as r:
            if r.is_error:
                r.read()
                raise ModelError(f"Ollama: {r.text[:300]}")
            yield r
    except httpx.TransportError as e:
        raise ModelError(f"Cannot reach Ollama at {config.OLLAMA_URL}. Is it running?") from e


def embed(texts):
    with _post("/api/embed", {"model": config.EMBED_MODEL, "input": texts}) as r:
        r.read()
        # pgvector accepts the text form "[0.1, 0.2]"
        return [json.dumps(v) for v in r.json()["embeddings"]]


def embed_query(question):
    # Qwen3 embeddings expect an instruction on the query side only
    return embed([f"Instruct: Given a question about a codebase, retrieve the code that answers it\nQuery:{question}"])[0]


def chat(messages, tools=None):
    """Stream one model turn as the raw Ollama message parts. The last part carries token counts."""
    body = {
        "model": config.CHAT_MODEL,
        "messages": messages,
        "tools": tools or [],
        "think": False,
        "options": {"temperature": 0, "num_ctx": config.CONTEXT_TOKENS},
    }
    with _post("/api/chat", body) as r:
        for line in r.iter_lines():
            part = json.loads(line)
            if "error" in part:
                raise ModelError(f"Ollama: {part['error']}")
            yield part
