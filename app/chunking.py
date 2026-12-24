"""Split source files into chunks that are small enough to search and big enough to mean something."""

import ast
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


def _python_blocks(body, prefix=""):
    """Yield (symbol, first line, last line) for functions and classes, opening up large classes."""
    for node in body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        start = min([node.lineno, *(d.lineno for d in node.decorator_list)])
        symbol = prefix + node.name
        if isinstance(node, ast.ClassDef) and node.end_lineno - start >= MAX_LINES:
            inner = list(_python_blocks(node.body, symbol + "."))
            header_end = inner[0][1] - 1 if inner else node.end_lineno
            yield symbol, start, header_end
            yield from inner
        else:
            yield symbol, start, node.end_lineno


def chunk_file(path, text, by_function=True):
    # split("\n"), not splitlines(): ast and GitHub do not count form feeds as line breaks
    lines = text.split("\n")
    blocks = []
    # shortcut: only Python is split by function, use tree-sitter when other languages matter
    if by_function and path.endswith(".py"):
        try:
            blocks = list(_python_blocks(ast.parse(text).body))
        except (SyntaxError, ValueError, RecursionError):
            pass  # not valid for this Python version: fall back to windows
    chunks, next_line = [], 1
    for symbol, start, end in blocks:
        chunks += _windows(lines, next_line, start - 1)  # code between functions
        chunks += _windows(lines, start, end, symbol)
        next_line = end + 1
    return chunks + list(_windows(lines, next_line, len(lines)))
