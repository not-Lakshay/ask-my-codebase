"""Everything that talks to Ollama."""

import json

import httpx

from app import config

client = httpx.Client(base_url=config.OLLAMA_URL, timeout=httpx.Timeout(300, connect=5))


def embed(texts):
    r = client.post("/api/embed", json={"model": config.EMBED_MODEL, "input": texts})
    r.raise_for_status()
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
    with client.stream("POST", "/api/chat", json=body) as r:
        if r.is_error:
            r.read()
            raise RuntimeError(f"Ollama: {r.text}")
        for line in r.iter_lines():
            part = json.loads(line)
            if "error" in part:
                raise RuntimeError(f"Ollama: {part['error']}")
            yield part
