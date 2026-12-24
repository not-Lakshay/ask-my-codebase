"""Split source files into chunks that are small enough to search and big enough to mean something."""

from dataclasses import dataclass

MAX_LINES = 80
OVERLAP = 10


@dataclass
class Chunk:
    symbol: str  # "Flask.route" for code, "" when the chunk is just a window of lines
    start: int  # 1-based, inclusive
    end: int
    content: str


def _windows(lines, start, end, symbol=""):
    """Cut lines start..end into pieces of MAX_LINES that overlap, dropping blank ones."""
    while start <= end:
        stop = min(start + MAX_LINES - 1, end)
        text = "\n".join(lines[start - 1 : stop])
        if text.strip():
            yield Chunk(symbol, start, stop, text)
        if stop == end:
            return
        start = stop + 1 - OVERLAP


def _blocks(definitions):
    """Yield (symbol, first line, last line). Small classes stay whole; large ones are split by method."""
    done = 0
    for i, d in enumerate(definitions):
        if d.end <= done:
            continue  # already inside a class that was kept whole
        end = d.end
        if d.kind == "class" and d.end - d.start >= MAX_LINES:
            following = definitions[i + 1] if i + 1 < len(definitions) else None
            if following and following.start <= d.end:
                end = following.start - 1  # just the class header; its methods come next
        start = max(d.start, done + 1)
        if start <= end:
            yield d.qualname, start, end
            done = end


def chunk_file(text, definitions=()):
    """Cut a file at its definitions. Without any, the whole file becomes overlapping windows."""
    # split("\n"), not splitlines(): parsers and GitHub do not count form feeds as line breaks
    lines = text.split("\n")
    chunks, next_line = [], 1
    for symbol, start, end in _blocks(definitions):
        chunks += _windows(lines, next_line, start - 1)  # code between definitions
        chunks += _windows(lines, start, end, symbol)
        next_line = end + 1
    return chunks + list(_windows(lines, next_line, len(lines)))
