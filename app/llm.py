"""Everything that talks to the models: Ollama on this computer, or an online service in the OpenAI format."""

import json
import logging
import time
from contextlib import contextmanager

import httpx

from app import config

client = httpx.Client(
    base_url=config.AI_URL or config.OLLAMA_URL, timeout=httpx.Timeout(300, connect=5),
    headers={"Authorization": f"Bearer {config.AI_KEY}"} if config.AI_KEY else {},
)
MAX_EMBED_CHARS = 16_000  # Ollama shortens long texts itself; online services refuse them
MAX_ANSWER_TOKENS = 2_000


class ModelError(Exception):
    """A model problem the user can fix; the message is safe to show them."""


@contextmanager
def _post(path, body):
    try:
        for wait in (1, 4, 0):
            with client.stream("POST", path, json=body) as r:
                if not r.is_error:
                    yield r
                    return
                r.read()
                if not config.AI_URL:
                    raise ModelError(f"Ollama: {r.text[:300]}")
                logging.warning("AI service: %s %s", r.status_code, r.text[:500])
                if "daily free allocation" in r.text:
                    raise ModelError("Today's free AI allowance is used up. It starts again at midnight UTC.")
                if not wait or r.status_code != 429 and r.status_code < 500:
                    raise ModelError("The AI service is busy. Try again in a minute." if r.status_code == 429
                                     else f"The AI service could not answer (error {r.status_code}).")
            time.sleep(wait)
    except httpx.TransportError as e:
        raise ModelError("Cannot reach the AI service. Try again in a minute." if config.AI_URL
                         else f"Cannot reach Ollama at {config.OLLAMA_URL}. Is it running?") from e


def embed(texts):
    if config.AI_URL:
        with _post("/embeddings", {"model": config.EMBED_MODEL, "input": [t[:MAX_EMBED_CHARS] for t in texts]}) as r:
            r.read()
            vectors = [d["embedding"] for d in r.json()["data"]]
    else:
        with _post("/api/embed", {"model": config.EMBED_MODEL, "input": texts}) as r:
            r.read()
            vectors = r.json()["embeddings"]
    # pgvector accepts the text form "[0.1, 0.2]"
    return [json.dumps(v) for v in vectors]


def embed_query(question):
    # Qwen3 embeddings expect an instruction on the query side only
    return embed([f"Instruct: Given a question about a codebase, retrieve the code that answers it\nQuery:{question}"])[0]


def chat(messages, tools=None):
    """Stream one model turn as Ollama message parts, whichever service answers. The last part carries token counts."""
    if config.AI_URL:
        yield from _chat_online(messages, tools)
        return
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


def _with_call_ids(messages):
    """Ollama matches a tool's result to its call by order; the OpenAI format wants ids, and arguments as text."""
    ids = iter(())
    for n, m in enumerate(messages):
        if m.get("tool_calls"):
            calls = [
                {"id": f"call_{n}_{i}", "type": "function",
                 "function": {"name": c["function"]["name"], "arguments": json.dumps(c["function"]["arguments"])}}
                for i, c in enumerate(m["tool_calls"])
            ]
            ids = iter([c["id"] for c in calls])
            m = {**m, "tool_calls": calls}
        elif m["role"] == "tool":
            m = {"role": "tool", "tool_call_id": next(ids), "content": m["content"]}
        yield m


def _arguments(text):
    try:
        args = json.loads(text or "{}")
    except ValueError:
        args = None
    return args if isinstance(args, dict) else {}  # the tool then reports what is missing, and the model tries again


def _chat_online(messages, tools):
    body = {
        "model": config.CHAT_MODEL,
        "messages": list(_with_call_ids(messages)),
        "temperature": 0,
        "max_tokens": MAX_ANSWER_TOKENS,
        "stream": True,
        "stream_options": {"include_usage": True},
        "chat_template_kwargs": {"enable_thinking": False},
    }
    if tools:
        body["tools"] = tools
    calls, usage = {}, {}
    with _post("/chat/completions", body) as r:
        for line in r.iter_lines():
            if not line.startswith("data:") or line[5:].strip() == "[DONE]":
                continue
            part = json.loads(line[5:])
            if "error" in part:
                logging.warning("AI service: %s", line[:500])
                raise ModelError("The AI service stopped in the middle of the answer. Try again.")
            usage = part.get("usage") or usage
            for choice in part.get("choices") or []:
                delta = choice.get("delta") or {}
                if delta.get("content"):
                    yield {"message": {"content": delta["content"]}}
                for piece in delta.get("tool_calls") or []:  # a call arrives in pieces that share an index
                    call = calls.setdefault(piece.get("index", 0), {"name": "", "arguments": ""})
                    for key in call:
                        call[key] += (piece.get("function") or {}).get(key) or ""
    yield {
        "message": {"tool_calls": [{"function": {"name": c["name"], "arguments": _arguments(c["arguments"])}} for c in calls.values()]},
        "done": True, "prompt_eval_count": usage.get("prompt_tokens", 0), "eval_count": usage.get("completion_tokens", 0),
    }
