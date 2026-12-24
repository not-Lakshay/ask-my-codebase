"""Read the structure of Python and JavaScript files: definitions, imports, calls and base classes.

This only records what is written in one file. Working out what each name refers to is graph.py's job.
"""

from dataclasses import dataclass, field

import tree_sitter_javascript
import tree_sitter_python
from tree_sitter import Language, Parser

PYTHON = Language(tree_sitter_python.language())
JAVASCRIPT = Language(tree_sitter_javascript.language())
LANGUAGES = {".py": PYTHON, ".js": JAVASCRIPT, ".jsx": JAVASCRIPT, ".mjs": JAVASCRIPT, ".cjs": JAVASCRIPT}

FUNCTIONS = {"function_definition", "function_declaration", "generator_function_declaration", "method_definition"}
CLASSES = {"class_definition", "class_declaration"}
FUNCTION_VALUES = {"arrow_function", "function_expression", "generator_function"}
CALLS = {"call", "call_expression", "new_expression"}


@dataclass
class Definition:
    qualname: str  # "Flask.route"
    kind: str  # "function", "method" or "class"
    start: int  # 1-based lines, including decorators
    end: int


@dataclass
class Ref:
    """One mention of something defined elsewhere, exactly as written."""

    kind: str  # "import", "call", "inherit" or "export" (what a JavaScript file exports as its default)
    target: str  # the module for imports, else a dotted name. "?" stands for a value we cannot name.
    line: int
    inside: int | None = None  # index of the definition this appears in
    name: str | None = None  # imports: the name taken from the module, None for the module itself
    alias: str | None = None  # imports: what the file calls it
    when: str = "load"  # imports: "load", "lazy" (inside a function) or "typing" (never runs)


@dataclass
class Structure:
    definitions: list[Definition] = field(default_factory=list)
    refs: list[Ref] = field(default_factory=list)


def language_of(path):
    return next((lang for ext, lang in LANGUAGES.items() if path.endswith(ext)), None)


def parse(path, text):
    language = language_of(path)
    if not language:
        return Structure()
    walker = _Walker()
    try:
        walker.visit(Parser(language).parse(text.encode()).root_node)
    except RecursionError:  # absurdly nested generated code
        return Structure()
    return walker.found


def _text(node):
    return node.text.decode()


def _line(node):
    return node.start_point[0] + 1


def _first_line(node):
    """Where a definition starts, counting the comments written directly above it."""
    line, above = _line(node), node.prev_named_sibling
    while above and above.type == "comment" and line - above.end_point[0] <= 3:
        before = above.prev_named_sibling
        if before and before.end_point[0] == above.start_point[0]:
            break  # a comment at the end of the previous statement's line
        line, above = _line(above), before
    return line


def _dotted(node):
    """Write an expression as a dotted name: a.b.c -> "a.b.c", f(x).b -> "?.b"."""
    if node.type in ("identifier", "this", "super"):
        return _text(node)
    if node.type in ("attribute", "member_expression"):
        last = node.child_by_field_name("attribute") or node.child_by_field_name("property")
        return f"{_dotted(node.child_by_field_name('object'))}.{_text(last)}"
    if node.type == "call" and _text(node.child_by_field_name("function")) == "super":
        return "super"
    return "?"


def _bound_by(pattern):
    """The names that a parameter or assignment target creates."""
    if pattern is None or pattern.type in ("type", "attribute", "member_expression", "subscript", "subscript_expression"):
        return
    if pattern.type in ("identifier", "shorthand_property_identifier_pattern"):
        yield _text(pattern)
        return
    only = pattern.child_by_field_name("name") or pattern.child_by_field_name("left")  # skip default values
    for child in [only] if only else pattern.named_children:
        yield from _bound_by(child)


def _local_names(function):
    """Names a function creates for itself. They hide file-level names, so they must not be looked up there."""
    names, todo = set(), [function]
    while todo:
        node = todo.pop()
        todo += node.named_children
        if node.type in ("parameters", "formal_parameters", "lambda_parameters", "as_pattern_target"):
            names.update(set(_bound_by(node)) - {"self", "cls"})  # as parameters, these mean the class we are in
        elif node.type in ("assignment", "for_statement", "for_in_clause", "for_in_statement"):
            names.update(_bound_by(node.child_by_field_name("left")))
        elif node.type == "variable_declarator" and not _required_module(node.child_by_field_name("value")):
            names.update(_bound_by(node.child_by_field_name("name")))
        elif node.type == "arrow_function":
            names.update(_bound_by(node.child_by_field_name("parameter")))
        elif node.type in FUNCTIONS | CLASSES and node is not function:
            names.update(_bound_by(node.child_by_field_name("name")))
    return names


def _string(node):
    return _text(node).strip("'\"`") if node and node.type in ("string", "template_string") else None


def _required_module(node):
    """The module in require("module") or import("module"), else None."""
    if node is None or node.type != "call_expression":
        return None
    if _text(node.child_by_field_name("function")) not in ("require", "import"):
        return None
    arguments = node.child_by_field_name("arguments").named_children
    return _string(arguments[0]) if arguments else None


class _Walker:
    def __init__(self):
        self.found = Structure()
        self.function = None  # index of the function we are in, if any
        self.owner = None  # index of the innermost definition
        self.prefix = ""  # "Flask." while inside class Flask
        self.locals = set()
        self.typing = False  # inside "if TYPE_CHECKING:"

    def visit(self, node, start=None):
        """start: the line where a decorated or exported definition really begins."""
        kind = node.type
        definition = self._as_definition(node)
        if definition and self.function is None:
            self._define(node, *definition, start or _first_line(node))
            return
        if kind == "decorated_definition":
            for child in node.named_children:
                if child.type == "decorator" and child.named_children[0].type != "call":
                    self._refer("call", child.named_children[0])  # "@cached" calls cached
                self.visit(child, _first_line(node))
            return
        if kind in ("lexical_declaration", "variable_declaration", "expression_statement", "export_statement"):
            start = start or _first_line(node)
        else:
            start = None
        if kind == "if_statement" and "TYPE_CHECKING" in _text(node.child_by_field_name("condition")):
            self._visit_type_checking(node)
            return
        if kind in ("import_statement", "import_from_statement", "export_statement"):
            self._import(node)
        if kind in ("export_statement", "assignment_expression"):
            self._default_export(node)
        elif kind in ("jsx_opening_element", "jsx_self_closing_element"):
            name = node.child_by_field_name("name")
            if name and _text(name)[0].isupper():  # <Button> runs Button, <div> is plain HTML
                self._refer("call", name)
        elif kind in CALLS:
            module = _required_module(node)
            if module:
                self._require(node, module)
            else:
                self._refer("call", node.child_by_field_name("function") or node.child_by_field_name("constructor"))
        for child in node.named_children:
            self.visit(child, start)

    def _as_definition(self, node):
        """(name, is a class) when this node defines something, else None."""
        if node.type in FUNCTIONS | CLASSES:
            name = node.child_by_field_name("name")
            return name and (_text(name), node.type in CLASSES)
        # JavaScript: const f = () => {}, app.use = function () {}, and class fields holding functions
        name = {"variable_declarator": "name", "assignment_expression": "left", "field_definition": "property"}.get(node.type)
        value = name and (node.child_by_field_name("value") or node.child_by_field_name("right"))
        if not value or value.type not in FUNCTION_VALUES | {"class"}:
            return None
        text = _dotted(node.child_by_field_name(name)) if name != "property" else _text(node.child_by_field_name(name))
        return None if "?" in text else (text, value.type == "class")

    def _define(self, node, name, is_class, start):
        qualname = self.prefix + name
        kind = "class" if is_class else "method" if "." in qualname else "function"
        self.found.definitions.append(Definition(qualname, kind, start, node.end_point[0] + 1))
        before = self.function, self.owner, self.prefix, self.locals
        self.owner = len(self.found.definitions) - 1
        if is_class:
            self.prefix = qualname + "."
            self._bases(node)
        else:
            self.function, self.locals = self.owner, _local_names(node)
        for child in node.named_children:
            self.visit(child)
        self.function, self.owner, self.prefix, self.locals = before

    def _bases(self, node):
        python = node.child_by_field_name("superclasses")
        holder = node if node.type == "class_declaration" else node.child_by_field_name("value") or node
        heritage = next((c for c in holder.named_children if c.type == "class_heritage"), None)
        for base in (python or heritage).named_children if python or heritage else []:
            if base.type == "subscript":  # Generic[T]
                base = base.child_by_field_name("value")
            if base.type in ("identifier", "attribute", "member_expression"):
                self._refer("inherit", base)

    def _refer(self, kind, node):
        target = _dotted(node)
        root, dot, rest = target.partition(".")
        if root in self.locals:
            target = "?" + dot + rest
        if target not in ("?", "super"):
            self.found.refs.append(Ref(kind, target, _line(node), self.owner))

    def _visit_type_checking(self, node):
        for child in node.named_children:
            self.typing = child == node.child_by_field_name("consequence")
            self.visit(child)
        self.typing = False

    def _add_import(self, node, module, name=None, alias=None):
        when = "typing" if self.typing else "lazy" if self.function is not None else "load"
        self.found.refs.append(Ref("import", module, _line(node), self.owner, name, alias, when))

    def _import(self, node):
        if node.type == "import_from_statement":
            module = _text(node.child_by_field_name("module_name"))
            for item in node.children_by_field_name("name"):
                name = item.child_by_field_name("name") or item
                self._add_import(item, module, _text(name), _text(item.child_by_field_name("alias") or name))
            if any(c.type == "wildcard_import" for c in node.named_children):
                self._add_import(node, module, "*")
            return
        module = _string(node.child_by_field_name("source"))
        if module:
            self._import_javascript(node, module)
        elif node.type == "import_statement":
            for item in node.children_by_field_name("name"):
                name = item.child_by_field_name("name") or item
                self._add_import(item, _text(name), None, _text(item.child_by_field_name("alias") or name))

    def _default_export(self, node):
        """export default X, or module.exports = X"""
        if node.type == "export_statement":
            value = node.child_by_field_name("value") or node.child_by_field_name("declaration")
            if not value or not any(c.type == "default" for c in node.children):
                return
        elif _text(node.child_by_field_name("left")) == "module.exports":
            value = node.child_by_field_name("right")
        else:
            return
        name = value if value.type == "identifier" else value.child_by_field_name("name")
        if name and name.type == "identifier":
            self.found.refs.append(Ref("export", _text(name), _line(node)))
        elif _required_module(value):  # module.exports = require("./x") passes on that file's default
            self.found.refs.append(Ref("export", "module.exports", _line(node)))

    def _import_javascript(self, node, module):
        clause = next((c for c in node.named_children if c.type in ("import_clause", "export_clause")), None)
        if clause is None:  # import "./x" only runs it, export * from "./x" passes on its names
            self._add_import(node, module, "*" if node.type == "export_statement" else None)
            return
        items = [clause] if clause.type == "export_clause" else clause.named_children
        for item in items:
            if item.type == "identifier":
                self._add_import(item, module, "default", _text(item))
            elif item.type == "namespace_import":
                self._add_import(item, module, None, _text(item.named_children[0]))
            else:
                for spec in item.named_children:
                    name = spec.child_by_field_name("name")
                    self._add_import(spec, module, _text(name), _text(spec.child_by_field_name("alias") or name))

    def _require(self, node, module):
        holder, name = node.parent, None
        if holder.type == "member_expression":  # const a = require("./x").a
            name, holder = _text(holder.child_by_field_name("property")), holder.parent
        target = holder.child_by_field_name("name") if holder.type == "variable_declarator" else None
        if holder.type == "assignment_expression" and _text(holder.child_by_field_name("left")) == "module.exports":
            self._add_import(node, module, name, "module.exports")
            return
        if target is None or target.type == "identifier":
            self._add_import(node, module, name, target and _text(target))
            return
        for item in target.named_children:  # const {a, b: c} = require("./x")
            key = item.child_by_field_name("key") or item
            value = item.child_by_field_name("value") or item
            self._add_import(item, module, _text(key), next(_bound_by(value), None))
