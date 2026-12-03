"""Change Signature for Python on top of rope.

Run by the IDE with the interpreter of the pylsp-rope environment: one JSON request on stdin,
one JSON answer on stdout. Nothing is written to disk. Unsaved editor buffers arrive in
`overlay` and rope reads them instead of the files; the answer carries the new text of every
file that changes.

rope finds the function, its calls and its overrides and renames parameters (it knows scopes).
The parameter list and the call arguments are rewritten here from the `ast`: rope's own
rewriting drops annotations, keyword-only markers and positional arguments after a removal.
"""

import ast
import bisect
import json
import keyword
import re
import sys

from rope.base import libutils, pyobjects
from rope.base.change import ChangeContents
from rope.base.exceptions import RopeError
from rope.base.project import Project
from rope.base.resources import File
from rope.refactor import occurrences
from rope.refactor.change_signature import ChangeSignature
from rope.refactor.rename import Rename

OVERLAY = {}  # real path -> text (rope reads these instead of the files)
IGNORED = [
    "*.pyc", "*~", ".*", "__pycache__", "venv", "node_modules", "site-packages", "*.egg-info",
]
LINE_END = re.compile(r"\r\n|\n|\r")
TRANSPARENT = {"staticmethod", "classmethod", "abstractmethod", "override", "final", "overload"}


class Refused(Exception):
    """A request that can't be carried out; the message is shown to the user."""


class Skip(Exception):
    """A call that can't be rewritten; the message says why."""


def install_overlay(overlay):
    OVERLAY.update(overlay)
    read_bytes = File.read_bytes

    def patched(self):
        text = OVERLAY.get(self.real_path)
        return text.encode("utf-8") if text is not None else read_bytes(self)

    File.read_bytes = patched


class Src:
    """A file's text with the line tables `ast` positions need."""

    def __init__(self, text):
        self.text = text
        self.lines = [m for m in re.split(r"(?<=\n)", text) if m]
        self.starts = [0]
        for line in self.lines:
            self.starts.append(self.starts[-1] + len(line))

    def off(self, lineno, col):  # `ast` columns are UTF-8 byte offsets
        line = self.lines[lineno - 1] if lineno <= len(self.lines) else ""
        return self.starts[lineno - 1] + len(line.encode("utf-8")[:col].decode("utf-8", "ignore"))

    def span(self, node):
        return self.off(node.lineno, node.col_offset), self.off(node.end_lineno, node.end_col_offset)

    def pos(self, line, utf16_col):  # an LSP position to an offset
        text = self.lines[line] if line < len(self.lines) else ""
        units = 0
        for i, ch in enumerate(text):
            if units >= utf16_col:
                return self.starts[line] + i
            units += 2 if ord(ch) > 0xFFFF else 1
        return self.starts[line] + len(text.rstrip("\r\n"))

    def line_of(self, offset):
        return bisect.bisect_right(self.starts, offset)

    def indent_at(self, offset):
        start = self.starts[self.line_of(offset) - 1]
        line = self.text[start:offset]
        return line[: len(line) - len(line.lstrip())]


class Row:
    """One entry of the parameter table: a parameter or the `/` and `*` markers."""

    def __init__(self, index, name, kind, text="", default="", annotation="", span=None):
        self.index, self.name, self.kind = index, name, kind
        self.text, self.default, self.annotation, self.span = text, default, annotation, span

    def base(self):
        return self.name.lstrip("*")

    def as_json(self):
        return {"name": self.name, "defaultValue": self.default, "originalIndex": self.index, "type": self.annotation}


class Def:
    def __init__(self, node, src):
        self.node, self.src = node, src
        a = node.args
        positional = a.posonlyargs + a.args
        defaults = [None] * (len(positional) - len(a.defaults)) + list(a.defaults)
        self.rows = []

        def add(arg, default, kind, stars=""):
            start, end = src.span(arg)
            if default is not None:
                end = max(end, src.span(default)[1])
            text = stars + src.text[start:end]
            row = Row(
                len(self.rows), stars + arg.arg, kind, text,
                src.text[slice(*src.span(default))] if default is not None else "",
                src.text[slice(*src.span(arg.annotation))] if arg.annotation is not None else "",
                (start - len(stars), end),
            )
            self.rows.append(row)

        for i, (arg, default) in enumerate(zip(positional, defaults)):
            add(arg, default, "posonly" if i < len(a.posonlyargs) else "normal")
            if a.posonlyargs and i == len(a.posonlyargs) - 1:
                self.rows.append(Row(len(self.rows), "/", "marker"))
        if a.vararg:
            add(a.vararg, None, "vararg", "*")
        elif a.kwonlyargs:
            self.rows.append(Row(len(self.rows), "*", "marker"))
        for arg, default in zip(a.kwonlyargs, a.kw_defaults):
            add(arg, default, "kwonly")
        if a.kwarg:
            add(a.kwarg, None, "kwarg", "**")
        self.name_offset = self._name_offset()

    def _name_offset(self):
        # `lineno` is the `def` line even when decorated
        start = self.src.off(self.node.lineno, self.node.col_offset)
        m = re.compile(r"(?:async\s+)?def\s+(\w+)").match(self.src.text, start)
        if not m:
            raise Refused("Cannot read the function header")
        return m.start(1)

    def decorators(self):
        names = []
        for d in self.node.decorator_list:
            d = d.func if isinstance(d, ast.Call) else d
            names.append(ast.unparse(d))
        return names

    def kind(self, in_class):
        if not in_class:
            return "function"
        names = {n.split(".")[-1] for n in self.decorators()}
        return "static" if "staticmethod" in names else "class" if "classmethod" in names else "method"

    def region(self):
        """The text range between the parentheses, without the outer blanks and a trailing comma."""
        text = self.src.text
        i = self.name_offset + len(self.node.name)
        while text[i] != "(":  # PEP 695 `def f[T](…)`
            if text[i] == "[":
                depth = 0
                while True:
                    depth += {"[": 1, "]": -1}.get(text[i], 0)
                    i += 1
                    if depth == 0:
                        break
            elif text[i] in " \t\r\n\\":
                i += 1
            else:
                raise Refused("Cannot read the parameter list")
        open_at = i
        params = [r.span for r in self.rows if r.span]
        scan = max(e for _, e in params) if params else open_at + 1
        while text[scan] in " \t\r\n,/*\\":
            scan += 1
        if text[scan] != ")":
            raise Refused("Cannot read the parameter list (comments inside it?)")
        inner = text[open_at + 1 : scan]
        if "#" in inner:
            raise Refused("The parameter list contains comments; edit it by hand")
        end = scan
        while end > open_at + 1 and text[end - 1] in " \t\r\n\\":
            end -= 1
        if end > open_at + 1 and text[end - 1] == ",":
            end -= 1
        start = open_at + 1
        while start < end and text[start] in " \t\r\n\\":
            start += 1
        return start, end


def join_items(src, start, end, items):
    """Joins call arguments or parameters like the text they replace: one line or one per line."""
    if "\n" in src.text[start:end] and len(items) > 1:
        return (",\n" + src.indent_at(end - 1 if end > start else start)).join(items)
    return ", ".join(items)


def classify(rows):
    kinds = []
    slash = next((i for i, r in enumerate(rows) if r["name"] == "/"), None)
    star = False
    for i, r in enumerate(rows):
        n = r["name"]
        if n in ("/", "*"):
            kinds.append("marker")
            star = star or n == "*"
        elif n.startswith("**"):
            kinds.append("kwarg")
        elif n.startswith("*"):
            kinds.append("vararg")
            star = True
        elif star:
            kinds.append("kwonly")
        elif slash is not None and i < slash:
            kinds.append("posonly")
        else:
            kinds.append("normal")
    return kinds


def validate(rows, old, method_kind):
    names = set()
    kinds = classify(rows)
    stars = [r["name"] for r in rows if r["name"] in ("*",) or (r["name"].startswith("*") and not r["name"].startswith("**"))]
    if len(stars) > 1:
        raise Refused("Only one '*' or '*args' parameter is allowed")
    if sum(r["name"] == "/" for r in rows) > 1:
        raise Refused("Only one '/' marker is allowed")
    for i, r in enumerate(rows):
        n = r["name"]
        if n in ("/", "*"):
            continue
        base = n.lstrip("*")
        if len(n) - len(base) > 2 or not base.isidentifier() or keyword.iskeyword(base):
            raise Refused(f"'{n}' is not a valid parameter name")
        if base in names:
            raise Refused(f"Duplicate parameter name '{base}'")
        names.add(base)
        if n.startswith("**") and i != len(rows) - 1:
            raise Refused("'**' parameter must be last")
    if rows and rows[0]["name"] in ("/", "*"):
        raise Refused(f"'{rows[0]['name']}' needs a parameter before it" if rows[0]["name"] == "/" else "Keyword-only marker '*' cannot come first without parameters after it")
    for i, r in enumerate(rows):
        if r["name"] == "*" and not any(k == "kwonly" for k in kinds[i:]):
            raise Refused("'*' needs a keyword-only parameter after it")
        if r["name"] == "/" and i > 0 and kinds[i - 1] == "marker":
            raise Refused("'/' needs a parameter before it")
    seen_default = False
    for r, k in zip(rows, kinds):
        if k in ("posonly", "normal"):
            if r["defaultValue"].strip():
                seen_default = True
            elif seen_default:
                raise Refused(f"Non-default parameter '{r['name']}' follows a parameter with a default value")
        if r["originalIndex"] < 0 and not r["defaultValue"].strip() and k in ("posonly", "normal", "kwonly"):
            raise Refused("Default value is not specified for a new parameter")
        if r["defaultValue"].strip():
            try:
                ast.parse(r["defaultValue"].strip(), mode="eval")
            except SyntaxError:
                raise Refused(f"Default value of '{r['name']}' is not a valid expression")
    implicit = 0 if method_kind in ("function", "static") else 1
    for i in range(implicit):
        if not rows or rows[0]["originalIndex"] != 0 or rows[0]["name"] != old.rows[0].name:
            raise Refused(f"The first parameter '{old.rows[0].name}' of a method cannot be changed")
    return kinds


def param_text(row, old_row):
    if row["name"] in ("/", "*"):
        return row["name"]
    default = row["defaultValue"].strip()
    if old_row is not None and old_row.name == row["name"] and old_row.default.strip() == default:
        return old_row.text
    stars = row["name"][: len(row["name"]) - len(row["name"].lstrip("*"))]
    annotation = old_row.annotation if old_row is not None else ""
    out = row["name"]
    if annotation:
        out += ": " + annotation
    if default:
        out += (" = " if annotation else "=") + default
    return out


def definition_edit(d, rows):
    start, end = d.region()
    items = [param_text(r, d.rows[r["originalIndex"]] if r["originalIndex"] >= 0 else None) for r in rows]
    return start, end, join_items(d.src, start, end, items)


# ---------------------------------------------------------------- calls


class Arg:
    def __init__(self, value, raw, keyword=None):
        self.value, self.raw, self.keyword = value, raw, keyword


def read_call(call, src, implicit, d):
    """Binds the arguments of `call` to the parameters of `d` (post-rename names)."""
    if any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords):
        raise Skip("uses * or ** unpacking")
    if len(call.args) == 1 and not call.keywords and isinstance(call.args[0], ast.GeneratorExp):
        s, e = src.span(call.args[0])
        if src.text[s] == "(" and src.span(call)[1] == e:
            raise Skip("passes a generator expression")
    positional = [r for r in d.rows if r.kind in ("posonly", "normal")][implicit:]
    named = {r.base(): r for r in d.rows if r.kind in ("normal", "kwonly")}
    has_varargs = any(r.kind == "vararg" for r in d.rows)
    has_kwargs = any(r.kind == "kwarg" for r in d.rows)
    bound, extras, kwextra = {}, [], []
    for i, a in enumerate(call.args):
        arg = Arg(src.text[slice(*src.span(a))], None)
        if i < len(positional):
            bound[positional[i].index] = arg
        elif has_varargs:
            extras.append(arg)
        else:
            raise Skip("passes too many arguments")
    for k in call.keywords:
        arg = Arg(src.text[slice(*src.span(k.value))], src.text[slice(*src.span(k))], k.arg)
        row = named.get(k.arg)
        if row is not None:
            if row.index in bound:
                raise Skip("passes an argument twice")
            bound[row.index] = arg
        elif has_kwargs:
            kwextra.append(arg)
        else:
            raise Skip(f"passes an unknown keyword '{k.arg}'")
    items = [src.text[slice(*src.span(a))] for a in call.args]
    items += [src.text[slice(*src.span(k))] for k in call.keywords]
    return bound, extras, kwextra, items


def keyword_item(name, arg):
    return arg.raw if arg.raw is not None and arg.keyword == name else f"{name}={arg.value}"


def emit_call(rows, kinds, implicit, bound, extras, kwextra):
    items, in_order, skipped = [], True, 0
    # defaults of new parameters stand in for them while a later argument is still positional
    pending = []
    for r, k in zip(rows, kinds):
        base = r["name"].lstrip("*")
        fresh = r["originalIndex"] < 0
        arg = None if fresh else bound.get(r["originalIndex"])
        if k in ("posonly", "normal"):
            if skipped < implicit:
                skipped += 1
                continue
            if arg is None:
                if fresh and in_order:
                    pending.append(r["defaultValue"].strip())
                else:
                    in_order, pending = False, []
            elif in_order and arg.keyword is None:
                items += pending + [arg.value]
                pending = []
            elif arg.keyword is not None and k != "posonly":
                # passed by keyword before: it stays that way, and what follows can't be positional
                in_order, pending = False, []
                items.append(keyword_item(base, arg))
            elif k == "posonly":
                raise Skip(f"cannot pass '{base}' by keyword (positional-only)")
            else:
                items.append(keyword_item(base, arg))
        elif k == "vararg":
            if extras and not in_order:
                raise Skip("passes extra positional arguments after an omitted one")
            items += (pending if extras else []) + [a.value for a in extras]
            pending = []
        elif k == "kwonly":
            if arg is not None:
                items.append(keyword_item(base, arg))
        elif k == "kwarg":
            items += [keyword_item(a.keyword, a) for a in kwextra]
    return items


# ---------------------------------------------------------------- project


def open_project(root):
    return Project(root, ropefolder=None, ignored_resources=IGNORED)


def to_resource(project, path):
    return libutils.path_to_resource(project, path)


PROPERTY = ("property", "setter", "getter", "deleter", "cached_property")


def check_not_property(d):
    if any(n.split(".")[-1] in PROPERTY for n in d.decorators()):
        raise Refused("Cannot change the signature of a property")


def function_at(project, path, caret):
    """The ChangeSignature of the function at `caret`, or of the `def` header the caret is in."""
    res = to_resource(project, path)
    try:
        return ChangeSignature(project, res, caret)
    except RopeError as first:
        text = res.read()
        src = Src(text)
        try:
            tree = ast.parse(text)
        except SyntaxError as e:
            raise Refused(f"Syntax error: {e.msg} (line {e.lineno})")
        line = src.line_of(caret)
        best = None
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                header_end = node.body[0].lineno - 1 if node.body[0].lineno > node.lineno else node.lineno
                if node.lineno <= line <= max(header_end, node.lineno):
                    best = node
        if best is None:
            raise Refused("Caret should be on a function, a method or a call of one")
        found = Def(best, src)
        check_not_property(found)
        return ChangeSignature(project, res, found.name_offset)


def defs_by_name_offset(src):
    tree = ast.parse(src.text)
    out = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            d = Def(node, src)
            out[d.name_offset] = (d, node)
    return out, tree


def locate(cs):
    """(path, Def, in_class) of the function the ChangeSignature is about."""
    func = cs.pyname.get_object()
    res = func.get_module().get_resource()
    src = Src(res.read())
    lineno = func.get_ast().lineno
    tree = ast.parse(src.text)
    in_class = isinstance(func.parent, pyobjects.PyClass)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.lineno == lineno:
            return res, Def(node, src), in_class
    raise Refused("The function is defined outside a Python source file")


def check_collision(res, d, new_name):
    """Refuses a function name that another definition or variable of the same scope has."""
    for parent in ast.walk(ast.parse(d.src.text)):
        body = getattr(parent, "body", None)
        mine = [n for n in body or [] if getattr(n, "lineno", 0) == d.node.lineno and getattr(n, "name", None) == d.node.name]
        if not isinstance(body, list) or not mine:
            continue
        for node in body:
            if node is mine[0]:
                continue
            names = []
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names = [node.name]
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                names = [t.id for t in targets if isinstance(t, ast.Name)]
            if new_name in names:
                raise Refused(f"'{new_name}' is already defined in the same scope")


def info(req):
    project = open_project(req["root"])
    try:
        cs = function_at(project, req["file"], caret_offset(project, req))
        res, d, in_class = locate(cs)
        kind = d.kind(in_class)
        decorators = d.decorators()
        check_not_property(d)
        return {
            "name": d.node.name,
            "kind": kind,
            "isInit": d.node.name == "__init__",
            "params": [r.as_json() for r in d.rows],
            "returnType": d.src.text[slice(*d.src.span(d.node.returns))] if d.node.returns else "",
            "decorators": decorators,
            "implicit": 0 if kind in ("function", "static") else 1,
            "file": res.real_path,
            "offset": d.name_offset,
        }
    finally:
        project.close()


def caret_offset(project, req):
    text = to_resource(project, req["file"]).read()
    return Src(text).pos(req["line"], req["col"])


BEFORE = {}  # path -> text before this request changed it


def apply_changes(changes):
    for c in changes.changes:
        if isinstance(c, ChangeContents):
            BEFORE.setdefault(c.resource.real_path, c.resource.read())
            OVERLAY[c.resource.real_path] = c.new_contents


def change(req):
    spec = req["change"]
    rows = spec["params"]
    project = open_project(req["root"])
    warnings = []
    try:
        cs = function_at(project, req["file"], caret_offset(project, req))
        res, d, in_class = locate(cs)
        kind = d.kind(in_class)
        check_not_property(d)
        old_name = d.node.name
        new_name = spec["name"].strip()
        if new_name != old_name and (old_name == "__init__" or not new_name.isidentifier() or keyword.iskeyword(new_name)):
            raise Refused("Cannot rename the function to '%s'" % new_name)
        kinds = validate(rows, d, kind)
        if new_name != old_name:
            check_collision(res, d, new_name)
        hierarchy = bool(spec.get("hierarchy")) and in_class
        kept = {r["originalIndex"] for r in rows}
        used = {n.id for stmt in d.node.body for n in ast.walk(stmt) if isinstance(n, ast.Name)}
        for row in d.rows:
            if row.kind != "marker" and row.index not in kept and row.base() in used:
                warnings.append(f"Parameter '{row.base()}' is removed but still used in the body of '{old_name}'.")
        path, def_line, def_name_off = res.real_path, d.node.lineno, d.name_offset
        for n in d.decorators():
            if n.split(".")[-1] not in TRANSPARENT:
                warnings.append(f"'{old_name}' is decorated with @{n}: calls through the decorator may not match the new signature.")
        original = {}
        renamed = [(r["originalIndex"], r["name"]) for r in rows if r["originalIndex"] >= 0 and r["name"] != d.rows[r["originalIndex"]].name]
        olds = {d.rows[i].name for i in range(len(d.rows))}
        in_body = used | {a.arg for stmt in d.node.body for a in ast.walk(stmt) if isinstance(a, ast.arg)}
        for i, name in renamed:
            if name in in_body and name not in olds:
                warnings.append(f"'{name}' is already used in the body of '{old_name}': the renamed parameter '{d.rows[i].name}' will share it.")
        for i, name in renamed:
            if name in olds - {d.rows[i].name}:
                raise Refused(f"Cannot rename '{d.rows[i].name}' to '{name}': another parameter has that name")
        # the files as the editor has them, for restoring line endings at the end
        before = {}
        for resource in project.get_python_files():
            before[resource.real_path] = None
        project.close()

        if new_name != old_name or renamed:
            steps = []
            if new_name != old_name:
                steps.append(("function", None))
            for i, name in renamed:
                steps.append(("param", (i, name)))
            for step, arg in steps:
                project = open_project(req["root"])
                try:
                    r = to_resource(project, path)
                    text = r.read()
                    src = Src(text)
                    defs, _ = defs_by_name_offset(src)
                    target = next(v for v in defs.values() if v[0].node.lineno == def_line)[0]
                    if step == "function":
                        rename = Rename(project, r, target.name_offset)
                        apply_changes(rename.get_changes(new_name, in_hierarchy=hierarchy, docs=True))
                    else:
                        i, name = arg
                        row = target.rows[i]
                        offset = row.span[0] + (len(row.name) - len(row.base()))
                        rename = Rename(project, r, offset)
                        apply_changes(rename.get_changes(name, in_hierarchy=False, docs=False))
                finally:
                    project.close()

        project = open_project(req["root"])
        try:
            r = to_resource(project, path)
            src = Src(r.read())
            defs, _ = defs_by_name_offset(src)
            target = next(v for v in defs.values() if v[0].node.lineno == def_line)[0]
            cs = ChangeSignature(project, r, target.name_offset)
            edits = {}  # path -> [(start, end, text)]

            def add(p, start, end, text):
                edits.setdefault(p, []).append((start, end, text))

            finder = occurrences.create_finder(
                project, cs.name, cs.pyname, instance=cs.primary, in_hierarchy=hierarchy and cs.is_method()
            )
            finders = [(finder, False)]
            if cs.others:
                finders.append((occurrences.create_finder(project, cs.others[0], cs.others[1], only_calls=True), True))
            implicit_default = 0 if kind in ("function", "static") else 1
            sites = {}
            for site in req.get("sites", []):
                sites.setdefault(site["path"], []).append(site)
            done = set()
            same_shape = [(r.kind, r.name) for r in target.rows]
            for resource in project.get_python_files():
                text = resource.read()
                if not any(w in text for w in (cs.name, cs.others[0] if cs.others else cs.name)) and resource.real_path not in sites:
                    continue
                s = Src(text)
                try:
                    tree = ast.parse(text)
                except SyntaxError:
                    continue
                calls = {}
                for node in ast.walk(tree):
                    if isinstance(node, ast.Call):
                        calls[s.span(node.func)[1]] = node
                file_defs, _ = defs_by_name_offset(s)
                def rewrite(node, is_ctor, receiver_is_class):
                    where = f"{rel(req, resource.real_path)}:{node.lineno}"
                    try:
                        implicit = implicit_default
                        if kind == "method" and not is_ctor and (isinstance(node.func, ast.Name) or receiver_is_class):
                            implicit = 0
                        bound, extras, kwextra, old_items = read_call(node, s, implicit, target)
                        items = emit_call(rows, kinds, implicit, bound, extras, kwextra)
                        if items == old_items:
                            return
                        spans = [s.span(a) for a in node.args] + [s.span(k) for k in node.keywords]
                        cs_, ce_ = min(x[0] for x in spans), max(x[1] for x in spans)
                        if "#" in s.text[cs_:ce_]:
                            raise Skip("has comments between its arguments")
                        add(resource.real_path, cs_, ce_, join_items(s, cs_, ce_, items))
                    except Skip as why:
                        warnings.append(f"{where}: the call {why} and was not updated.")

                for f, is_ctor in finders:
                    for occ in f.find_occurrences(resource):
                        start, end = occ.get_word_range()
                        if occ.is_defined() and not is_ctor:
                            entry = file_defs.get(start)
                            if entry is None:
                                continue
                            od = entry[0]
                            if [(x.kind, x.name) for x in od.rows] != same_shape:
                                if not (resource.real_path == path and od.node.lineno == target.node.lineno):
                                    warnings.append(f"{rel(req, resource.real_path)}:{od.node.lineno}: the override has a different parameter list and was not updated.")
                                    continue
                            es, ee, et = definition_edit(od, rows)
                            if et != s.text[es:ee]:
                                add(resource.real_path, es, ee, et)
                        elif occ.is_called():
                            node = calls.get(end)
                            if node is None:
                                continue
                            done.add((resource.real_path, end))
                            primary, _ = occ.get_primary_and_pyname()
                            rewrite(node, is_ctor, primary is not None and isinstance(primary.get_object(), pyobjects.PyClass))
                for site in sites.get(resource.real_path, []):
                    begin = s.pos(site["line"], site["col"])
                    end = begin + site["len"]
                    is_ctor_site = bool(cs.others) and s.text[begin:end] == cs.others[0]
                    node = calls.get(end)
                    if node is None or (resource.real_path, end) in done:
                        continue
                    done.add((resource.real_path, end))
                    recv_is_class = False
                    if isinstance(node.func, ast.Attribute):
                        try:
                            from rope.base import evaluate
                            py = evaluate.eval_location(project.get_pymodule(resource), s.span(node.func.value)[1] - 1)
                            recv_is_class = py is not None and isinstance(py.get_object(), pyobjects.PyClass)
                        except RopeError:
                            pass
                    rewrite(node, is_ctor_site, recv_is_class)
            files = {}
            for p, found in edits.items():
                text = to_resource(project, p).read()
                BEFORE.setdefault(p, text)
                seen = set()
                for start, end, new in sorted(found, reverse=True):
                    if (start, end) in seen:
                        continue
                    seen.add((start, end))
                    text = text[:start] + new + text[end:]
                files[p] = text
            for p, text in OVERLAY.items():  # files only the renames touched
                files.setdefault(p, text)
            for p in list(files):
                before = BEFORE.get(p)
                if before is None:
                    before = to_resource(project, p).read() if p not in req["original"] else Src(req["original"][p]).text.replace("\r\n", "\n")
                if files[p] == before:
                    del files[p]
            return {"files": files, "warnings": warnings}
        finally:
            project.close()
    finally:
        pass


def rel(req, path):
    root = req["root"].rstrip("/")
    return path[len(root) + 1 :] if path.startswith(root + "/") else path


def main():
    req = json.load(sys.stdin)
    overlay = req.get("overlay", {})
    install_overlay(overlay)
    # what the editor shows before any change, to compare and to restore CRLF
    req["original"] = dict(overlay)
    try:
        out = {"ok": True, "result": info(req) if req["op"] == "info" else change(req)}
    except Refused as e:
        out = {"ok": False, "error": str(e)}
    except RopeError as e:
        out = {"ok": False, "error": str(e)}
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
