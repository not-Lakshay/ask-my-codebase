"""The graph on two tiny projects where every right answer is known."""

import pytest

from app import graph

PYTHON = {
    "src/shop/__init__.py": "from .cart import Cart\n",
    "src/shop/base.py": "class Base:\n    def save(self):\n        pass\n",
    "src/shop/cart.py": "from . import prices\nfrom .base import Base\n\nclass Cart(Base):\n    def total(self):\n        self.save()\n        return prices.add(1)\n",
    "src/shop/prices.py": "import shop.cart\n\ndef add(n):\n    return n\n",
    "src/shop/lazy.py": "import typing\n\ndef f():\n    from . import user\n    typing.cast()\n",
    "src/shop/user.py": "from . import lazy\n",
    "main.py": "from shop import Cart\n\ndef go(thing):\n    Cart()\n    thing.total()\n    thing.get()\n\ngo(1)\n",
}
JAVASCRIPT = {
    "index.js": "module.exports = require('./lib/app')\n",
    "lib/app.js": "var utils = require('./utils')\nmodule.exports = create\nfunction create() { utils.clean() }\n",
    "lib/utils.js": "exports.clean = function () {}\n",
    "ui/Button.jsx": "export default function Button() {}\n",
    "ui/Page.jsx": "import Btn from './Button'\nexport const Page = () => <Btn />\n",
    "test/app.js": "var app = require('../')\napp()\n",
}


@pytest.fixture(scope="module")
def build(index_files):
    def _build(files):
        repo_id = index_files(files)

        def users(name):
            """{(file, symbol): (steps, confirmed)} of everything that depends on a symbol"""
            symbol = graph.find_symbols(repo_id, name)[0]
            return {(r["path"], r["symbol"]): (r["steps"], r["confirmed"]) for r in graph.impact(repo_id, symbol_id=symbol["id"])}

        return repo_id, users
    return _build


def test_python_names_are_followed_and_guesses_are_labelled(build):
    _, users = build(PYTHON)
    # self.save() is found on the base class; thing.total() is only a guess, and so is what follows from it
    assert users("Base.save") == {
        ("src/shop/cart.py", "Cart.total"): (1, True), ("main.py", "go"): (2, False), ("main.py", None): (3, False)}
    assert users("add") == {
        ("src/shop/cart.py", "Cart.total"): (1, True), ("main.py", "go"): (2, False), ("main.py", None): (3, False)}
    # Cart() is certain, through the package's __init__.py
    assert users("Cart")[("main.py", "go")] == (1, True)
    assert users("Base")[("src/shop/cart.py", "Cart")] == (1, True)


def test_only_imports_that_run_at_load_time_make_a_cycle(build):
    repo_id, _ = build(PYTHON)
    drawn = graph.file_graph(repo_id)
    paths = {f["id"]: f["path"] for f in drawn["files"]}
    assert [{paths[i] for i in cycle} for cycle in drawn["cycles"]] == [{"src/shop/cart.py", "src/shop/prices.py"}]


def test_changing_a_file_affects_its_importers(build):
    repo_id, _ = build(PYTHON)
    found = {r["path"]: (r["steps"], r["confirmed"], r["line"]) for r in graph.impact(repo_id, path="src/shop/base.py")}
    assert found["src/shop/cart.py"] == (1, True, 2)
    assert found["src/shop/__init__.py"] == (2, True, 1)
    assert "src/shop/lazy.py" not in found


def test_javascript_modules_exports_and_components(build):
    _, users = build(JAVASCRIPT)
    assert users("exports.clean") == {("lib/app.js", "create"): (1, True), ("test/app.js", None): (2, True)}
    assert users("Button")[("ui/Page.jsx", "Page")] == (1, True)
