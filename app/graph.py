"""The dependency graph: what each name refers to, which imports form cycles, and what a change affects.

Every edge is either
  confirmed  the name was followed through scopes, imports and base classes to one definition, or
  inferred   the code calls x.save() on a value of unknown type, and some class here has a save() method.
"""

import posixpath
import re
from collections import defaultdict

from app import db

MAX_GUESSES = 3  # a method name shared by more classes than this says nothing about which one is meant
# Methods every dict, list, string or array has: x.get() is far more likely to be one of those.
COMMON_METHODS = {n for t in (dict, list, set, str, bytes) for n in dir(t)} | set(
    "push shift slice map filter forEach reduce concat then catch toString call apply bind on emit set has delete".split()
)
TEST_FILE = re.compile(r"(^|/)(tests?|__tests__)/|(^|/)test_|[._](test|spec)\.")
JS_ENDINGS = ("", ".js", ".jsx", ".mjs", ".cjs", "/index.js", "/index.jsx")


class Resolver:
    """Looks names up in one repo. A place is (file id, symbol id), with symbol id None for a whole file."""

    def __init__(self, files, symbols, refs):
        self.paths = {f["id"]: f["path"] for f in files}
        self.ids = {f["path"]: f["id"] for f in files}
        self.modules = self._python_modules()
        self.symbols = {s["id"]: s for s in symbols}
        self.defined = defaultdict(dict)  # file -> qualname -> symbol id. The last one wins, as when code runs.
        self.methods = defaultdict(list)  # method name -> symbols
        for s in symbols:
            self.defined[s["file_id"]][s["qualname"]] = s["id"]
        for file, names in self.defined.items():
            for symbol in names.values():
                if self.symbols[symbol]["kind"] == "method":
                    self.methods[self.symbols[symbol]["name"]].append((file, symbol))
        self.imported = defaultdict(dict)  # file -> local name -> (file or None if external, name)
        self.stars = defaultdict(list)  # file -> files it does "import *" from
        self.bases = defaultdict(list)  # class symbol -> base class names
        self.default = {}  # JavaScript file -> name of its default export
        for r in refs:
            if r["kind"] == "inherit":
                self.bases[r["symbol_id"]].append(r["target"])
            elif r["kind"] == "export":
                self.default[r["file_id"]] = r["target"]
            elif r["kind"] == "import":
                module = self.module(r["file_id"], r["target"])
                if r["name"] == "*":
                    self.stars[r["file_id"]] += [module] if module else []
                elif r["alias"]:
                    self.imported[r["file_id"]][r["alias"]] = (module, r["name"])

    def _python_modules(self):
        """Dotted module name -> file. A package starts at its topmost folder with an __init__.py."""
        modules, clashes = {}, set()
        for path, file in self.ids.items():
            if not path.endswith(".py"):
                continue
            parts = path[:-3].split("/")
            root = len(parts) - 1
            while root and "/".join([*parts[:root], "__init__.py"]) in self.ids:
                root -= 1
            if parts[-1] == "__init__":
                parts.pop()
            name = ".".join(parts[root:])
            if name in modules:
                clashes.add(name)
            modules[name] = file
        return {name: file for name, file in modules.items() if name not in clashes}

    def module(self, file, name):
        """The file an import points at, or None when it is outside this repo."""
        path = self.paths[file]
        folder = posixpath.dirname(path)
        if not path.endswith(".py"):
            if not name.startswith("."):
                return None
            base = posixpath.join(folder, name)
            tries = (posixpath.normpath(base + end) for end in JS_ENDINGS)
            return next((self.ids[path] for path in tries if path in self.ids), None)
        if not name.startswith("."):
            return self.modules.get(name)
        rest = name.lstrip(".")
        for _ in range(len(name) - len(rest) - 1):
            folder = posixpath.dirname(folder)
        base = posixpath.join(folder, rest.replace(".", "/")) if rest else folder
        return self.ids.get(base + ".py") or self.ids.get(posixpath.join(base, "__init__.py"))

    def lookup(self, file, name, seen=()):
        """The place a file-level name refers to, following imports from file to file."""
        if (file, name) in seen:
            return None
        seen = (*seen, (file, name))
        if name in self.defined[file]:
            return file, self.defined[file][name]
        if name in self.imported[file]:
            module, original = self.imported[file][name]
            if module is None:
                return None
            return self.member(module, original, seen) if original else (module, None)
        for module in self.stars[file]:
            if place := self.lookup(module, name, seen):
                return place
        return None

    def member(self, module, name, seen=()):
        """"from module import name": a name inside the module, or else a submodule file."""
        if name == "default":
            place = self.exported((module, None), seen)
            return place if place[1] else None
        if place := self.lookup(module, name, seen) or self.lookup(module, f"exports.{name}", seen):
            return place
        path = self.paths[module]
        if path.endswith("__init__.py"):
            base = posixpath.join(posixpath.dirname(path), name)
            submodule = self.ids.get(base + ".py") or self.ids.get(base + "/__init__.py")
            if submodule:
                return submodule, None
        return None

    def exported(self, place, seen=()):
        """In JavaScript a module can itself be a function: require("./x")() calls its default export."""
        file, symbol = place
        if symbol is None and file in self.default:
            inner = self.lookup(file, self.default[file], seen)
            if inner and inner != place:
                return self.exported(inner, (*seen, (file, self.default[file])))
        return place

    def method(self, file, cls, name, seen=()):
        """Find a method on a class or, in order, on its base classes."""
        if cls in seen:
            return None
        symbol = self.defined[file].get(f"{self.symbols[cls]['qualname']}.{name}")
        if symbol:
            return file, symbol
        return self.inherited(file, cls, name, (*seen, cls))

    def inherited(self, file, cls, name, seen=()):
        for base in self.bases[cls]:
            place, exact = self.dotted(file, base)
            if place and exact and place[1] and (found := self.method(*place, name, seen)):
                return found
        return None

    def dotted(self, file, name):
        """Follow a.b.c as far as possible. Returns (place, whether all of it was followed)."""
        parts = name.split(".")
        for n in range(len(parts), 0, -1):
            place = self.lookup(file, ".".join(parts[:n]))
            if place:
                for part in parts[n:]:
                    step = self.member(place[0], part) if place[1] is None else self.method(*place, part)
                    if not step:
                        return place, False
                    place = step
                return place, True
        return None, False

    def is_external(self, file, root):
        return any(
            module is None and (alias == root or alias.startswith(root + "."))
            for alias, (module, _) in self.imported[file].items()
        )

    def owner_class(self, symbol):
        """The class a method belongs to. For JavaScript's "app.use = function", that is just "app"."""
        s = self.symbols.get(symbol)
        prefix = s["qualname"].rpartition(".")[0] if s else ""
        return prefix, s and self.defined[s["file_id"]].get(prefix)

    def call(self, file, symbol, target):
        """Places a call may lead to, as (places, confirmed)."""
        root, _, rest = target.partition(".")
        if root in ("self", "cls", "this", "super") and rest:
            prefix, cls = self.owner_class(symbol)
            if "." not in rest and prefix:
                if cls:
                    place = self.inherited(file, cls, rest) if root == "super" else self.method(file, cls, rest)
                else:
                    sibling = self.defined[file].get(f"{prefix}.{rest}")
                    place = sibling and (file, sibling)
                if place:
                    return [place], True
        elif root != "?":
            place, exact = self.dotted(file, target)
            if exact:
                return [self.exported(place)], True
            if place is None and (not rest or self.is_external(file, root)):
                return [], False  # a builtin, or another library's code
        name = target.rpartition(".")[2]
        if root == "super" or name in COMMON_METHODS:
            return [], False
        python = self.paths[file].endswith(".py")
        guesses = [
            p for p in self.methods[name]
            if self.paths[p[0]].endswith(".py") == python and (p[0] == file or not TEST_FILE.search(self.paths[p[0]]))
        ]
        return (guesses if len(guesses) <= MAX_GUESSES else []), False


def build(repo_id):
    """Resolve every reference in a repo again, because a change in one file can redirect names in others."""
    files = db.query("SELECT id, path FROM files WHERE repo_id = %s", (repo_id,))
    symbols = db.query("SELECT * FROM symbols WHERE repo_id = %s ORDER BY id", (repo_id,))
    refs = db.query("SELECT * FROM refs WHERE repo_id = %s ORDER BY id", (repo_id,))
    resolver, edges = Resolver(files, symbols, refs), set()
    for r in refs:
        file, symbol = r["file_id"], r["symbol_id"]
        if r["kind"] == "import":
            module = resolver.module(file, r["target"])
            named = module and r["name"] not in (None, "*") and resolver.member(module, r["name"])
            places, confirmed = [named or (module, None)] if module else [], True
        elif r["kind"] == "inherit":
            place, exact = resolver.dotted(file, r["target"])
            places, confirmed = [place] if exact else [], True
        elif r["kind"] == "export":
            continue
        else:
            places, confirmed = resolver.call(file, symbol, r["target"])
        for to_file, to_symbol in places:
            if (file, symbol) != (to_file, to_symbol):
                edges.add((repo_id, r["kind"], file, symbol, to_file, to_symbol, r["line"], confirmed, r["load_time"]))
    with db.pool.connection() as conn:
        conn.execute("DELETE FROM edges WHERE repo_id = %s", (repo_id,))
        conn.cursor().executemany(
            """INSERT INTO edges (repo_id, kind, from_file, from_symbol, to_file, to_symbol, line, confirmed, load_time)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            sorted(edges, key=str),
        )


def find_cycles(links):
    """Groups of nodes that can all reach each other: Tarjan's algorithm, without recursion."""
    after = defaultdict(list)
    for a, b in links:
        after[a].append(b)
    order, low, stack, cycles = {}, {}, [], []
    for root in list(after):
        if root in order:
            continue
        order[root] = low[root] = len(order)
        stack.append(root)
        work = [(root, iter(after[root]))]
        while work:
            node, rest = work[-1]
            for nxt in rest:
                if nxt not in order:
                    order[nxt] = low[nxt] = len(order)
                    stack.append(nxt)
                    work.append((nxt, iter(after[nxt])))
                    break
                if nxt in low:  # still on the stack, so part of the group being built
                    low[node] = min(low[node], order[nxt])
            else:
                work.pop()
                if work:
                    low[work[-1][0]] = min(low[work[-1][0]], low[node])
                if low[node] == order[node]:
                    group = stack[stack.index(node):]
                    del stack[-len(group):]
                    for member in group:
                        del low[member]
                    if len(group) > 1:
                        cycles.append(sorted(group))
    return cycles


def file_graph(repo_id):
    """Files as nodes, for drawing. Only imports that run when a file loads can form a circular import."""
    links = db.query(
        """SELECT from_file AS source, to_file AS target, bool_or(confirmed) AS confirmed, count(*)::int AS weight,
                  bool_or(kind = 'import' AND load_time = 'load') AS loads
           FROM edges WHERE repo_id = %s AND from_file <> to_file GROUP BY from_file, to_file""",
        (repo_id,),
    )
    used = {link[end] for link in links for end in ("source", "target")}
    files = db.query(
        """SELECT f.id, f.path, count(s.id)::int AS symbols FROM files f LEFT JOIN symbols s ON s.file_id = f.id
           WHERE f.id = ANY(%s) GROUP BY f.id ORDER BY f.path""",
        (list(used),),
    )
    cycles = find_cycles([(link["source"], link["target"]) for link in links if link["loads"]])
    return {"files": files, "links": links, "cycles": cycles}


def _reach(start, edges):
    """Everything that depends on the starting nodes: {node: (steps away, edge that led there)}."""
    users = defaultdict(list)
    for e in edges:
        users[e["to"]].append(e)
    found, frontier, steps = dict.fromkeys(start, (0, None)), list(start), 0
    while frontier:
        steps, reached = steps + 1, []
        for node in frontier:
            for e in users[node]:
                if e["from"] not in found:
                    found[e["from"]] = (steps, e)
                    reached.append(e["from"])
        frontier = reached
    return {node: hit for node, hit in found.items() if hit[1]}


def impact(repo_id, path=None, symbol_id=None):
    """What may break if a file or a symbol changes, nearest first, each with the line that proves it.

    For a file, whole files are followed. For a symbol, functions and classes are followed.
    A result is confirmed only when every step on the way to it is confirmed.
    """
    rows = db.query("SELECT * FROM edges WHERE repo_id = %s ORDER BY line", (repo_id,))
    if path is not None:
        start = [f["id"] for f in db.query("SELECT id FROM files WHERE repo_id = %s AND path = %s", (repo_id, path))]
        edges = [{**e, "from": e["from_file"], "to": e["to_file"]} for e in rows]
    else:
        # Changing a class can break users of any of its methods, so those count as the class itself.
        start = [s["id"] for s in db.query(
            """SELECT m.id FROM symbols s JOIN symbols m ON m.file_id = s.file_id
                   AND (m.qualname = s.qualname OR starts_with(m.qualname, s.qualname || '.'))
               WHERE s.repo_id = %s AND s.id = %s""", (repo_id, symbol_id))]
        # Code outside any function is a dead end: nothing calls it, so it is identified by its file.
        edges = [{**e, "from": e["from_symbol"] or f"file {e['from_file']}", "to": e["to_symbol"]}
                 for e in rows if e["to_symbol"]]
    certain = _reach(start, [e for e in edges if e["confirmed"]])
    possible = _reach(start, edges)
    files = {f["id"]: f["path"] for f in db.query("SELECT id, path FROM files WHERE repo_id = %s", (repo_id,))}
    names = {s["id"]: s["qualname"] for s in db.query("SELECT id, qualname FROM symbols WHERE repo_id = %s", (repo_id,))}
    results = []
    for node in possible:
        steps, e = certain.get(node) or possible[node]
        results.append({
            "path": files[e["from_file"]], "line": e["line"], "symbol": names.get(e["from_symbol"]) if path is None else None,
            "symbol_id": e["from_symbol"] if path is None else None, "kind": e["kind"], "steps": steps,
            "uses": names.get(e["to_symbol"]) or files[e["to_file"]], "confirmed": node in certain,
        })
    return sorted(results, key=lambda r: (r["steps"], not r["confirmed"], r["path"], r["line"]))


def find_symbols(repo_id, text, limit=20):
    """Symbols by name: exact matches first, then partial ones. "Config.from_object" works too."""
    return db.query(
        """SELECT s.id, s.qualname, s.kind, f.path, s.start_line, s.end_line
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE s.repo_id = %s AND strpos(lower(s.qualname), lower(%s)) > 0
           ORDER BY s.qualname <> %s AND s.name <> %s, f.path ~ '(^|/)tests?/', length(s.qualname), f.path, s.start_line
           LIMIT %s""",
        (repo_id, text, text, text, limit),
    )
