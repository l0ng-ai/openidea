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
import io
import json
import keyword
import re
import sys
import tokenize

from rope.base import evaluate, libutils, pynames, pyobjects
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
# decorators that write an `__init__` of their own, and bases that have none
INIT_WRITERS = {"dataclass", "define", "frozen", "mutable", "attrs", "attributes", "s"}
WITHOUT_INIT = {"object", "Generic", "Protocol", "ABC"}


class Refused(Exception):
    """A request that can't be carried out; the message is shown to the user."""


class Skip(Exception):
    """A call that can't be rewritten; the message says why."""


def install_overlay(overlay):
    OVERLAY.update(overlay)
    read_bytes = File.read_bytes

    def patched(self):
        text = OVERLAY.get(self.real_path)
        if text is not None:
            return text.encode("utf-8")
        # a byte order mark would be a syntax error to `ast`; the IDE's text has none either
        data = read_bytes(self)
        return data[3:] if data.startswith(b"\xef\xbb\xbf") else data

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

    def wrap(self, start, end, lo, hi):
        """Widens an expression's span over the parentheses around it, which `ast` leaves out."""
        while True:
            i, j = start - 1, end
            while i >= lo and self.text[i] in " \t\r\n\\":
                i -= 1
            while j < hi and self.text[j] in " \t\r\n\\":
                j += 1
            if not (i >= lo and j < hi and self.text[i] == "(" and self.text[j] == ")"):
                return start, end
            start, end = i, j + 1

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
            name_end, size = start + len(arg.arg), len(src.text)
            annotation = value = ""
            if arg.annotation is not None:
                a_start, a_end = src.wrap(*src.span(arg.annotation), name_end, size)
                annotation, end = src.text[a_start:a_end], max(end, a_end)
            if default is not None:
                d_start, d_end = src.wrap(*src.span(default), name_end, size)
                value, end = src.text[d_start:d_end], max(end, d_end)
            text = stars + src.text[start:end]
            row = Row(len(self.rows), stars + arg.arg, kind, text, value, annotation, (start - len(stars), end))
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

    def region(self, whole=False):
        """The text range between the parentheses, without the outer blanks and a trailing comma
        unless `whole`."""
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
        if whole:
            return open_at + 1, scan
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


def is_expression(text):
    """One expression that can stand as a default: no top-level comma, comment or assignment."""
    try:
        call = ast.parse(f"_({text}\n)", mode="eval").body
        tokens = list(tokenize.generate_tokens(io.StringIO(text).readline))
        ast.parse(f"def _(_={text}\n): pass")
    except (SyntaxError, tokenize.TokenError):
        return False
    return (
        isinstance(call, ast.Call) and len(call.args) == 1 and not call.keywords
        and not isinstance(call.args[0], ast.Starred)
        and not any(t.type == tokenize.COMMENT for t in tokens)
    )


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
        if n.startswith("*"):
            r["defaultValue"] = ""  # the dialog has no default field for these rows
        base = n.lstrip("*")
        if len(n) - len(base) > 2 or not base.isidentifier() or keyword.iskeyword(base):
            raise Refused(f"'{n}' is not a valid parameter name")
        if base in names:
            raise Refused(f"Duplicate parameter name '{base}'")
        names.add(base)
        if n.startswith("**") and i != len(rows) - 1:
            raise Refused("'**' parameter must be last")
    if rows and rows[0]["name"] == "/":
        raise Refused("'/' needs a parameter before it")
    slash = next((i for i, r in enumerate(rows) if r["name"] == "/"), None)
    if slash is not None and any(r["name"].startswith("*") for r in rows[:slash]):
        raise Refused("'/' must come before '*'")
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
            if not is_expression(r["defaultValue"].strip()):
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
    items = [param_text(r, d.rows[r["originalIndex"]] if r["originalIndex"] >= 0 else None) for r in rows]
    start, end = d.region(whole=not items)
    return start, end, join_items(d.src, start, end, items)


# ---------------------------------------------------------------- docstrings


DOC_NAME = r"(?:\\{0,2}\*){0,2}\w+"
DOC_NAMES = rf"{DOC_NAME}(?:\s*,\s*{DOC_NAME})*"
# `:param int x: …`, `:type x: …` and the same with `@`
DOC_FIELD = re.compile(
    rf"\s*[:@](?:param|parameter|arg|argument|key|keyword|kwarg|type|paramtype|kwtype)\s+(?:[^:]*?\s)??({DOC_NAMES})\s*:(?!`)"
)
DOC_ANY_FIELD = re.compile(r"\s*[:@]\w[^:`]*:(?!`)")  # not a role: ":class:`Foo`"
DOC_SECTION = re.compile(
    r"\s*(?:args|arguments|params|parameters|other parameters|keyword args|keyword arguments)\s*(:?)\s*", re.I
)
DOC_UNDERLINE = re.compile(r"\s*-{3,}\s*")
GOOGLE_ENTRY = re.compile(rf"\s*({DOC_NAMES})\s*(?:\(.*?\)\s*)?:(?!:)")
NUMPY_ENTRY = re.compile(rf"\s*({DOC_NAMES})\s*(?::.*)?")


class Docstring:
    """The lines between the quotes of a docstring and the parameters they describe."""

    def __init__(self, src, node):
        self.lines = []  # (offset, text without the line end)
        first = node.body[0]
        if not (isinstance(first, ast.Expr) and isinstance(getattr(first.value, "value", None), str)):
            return
        start, end = src.span(first.value)
        # one literal, not several next to each other, and not all its lines in one of the source
        m = re.fullmatch(r"""\w{0,2}(\"{3}|'{3}|"|')((?:\\.|(?!\1).)*)\1""", src.text[start:end], re.S)
        if not m or ("\\n" in m[2] and "\n" not in m[2]):
            return
        self.quote = m[1]
        self.start, self.end = start + m.start(2), start + m.end(2)
        self.margin = src.indent_at(start)
        offset = self.start
        for line in m[2].split("\n"):
            self.lines.append((offset, line.rstrip("\r")))
            offset += len(line) + 1

    def blank(self, i):
        return not self.lines[i][1].strip()

    def indent(self, i):
        line = self.lines[i][1]
        lead = line[: len(line) - len(line.lstrip())]
        return len((lead if i else self.margin + lead).expandtabs())

    def body_end(self, i):
        """The line after the entry that starts at `i`: what is indented deeper belongs to it."""
        end = i + 1
        for j in range(i + 1, len(self.lines)):
            if self.blank(j):
                continue
            if self.indent(j) <= self.indent(i):
                break
            end = j + 1
        return end

    def entries(self):
        """(line, match, section) of every entry; `section` is (heading, first line, end line)."""
        count = len(self.lines)
        out, i = [], 0
        while i < count:
            text = self.lines[i][1]
            header = DOC_SECTION.fullmatch(text)
            numpy = header and not header[1] and i + 1 < count and DOC_UNDERLINE.fullmatch(self.lines[i + 1][1])
            field = DOC_FIELD.match(text)
            if field:
                out.append((i, field, None))
            if not numpy and not (header and header[1]):
                i += 1
                continue
            first = next((j for j in range(i + (2 if numpy else 1), count) if not self.blank(j)), count)
            if first == count or (self.indent(first) < self.indent(i) if numpy else self.indent(first) <= self.indent(i)):
                i += 1
                continue
            found, end = [], first
            for j in range(first, count):
                if self.blank(j):
                    continue
                if self.indent(j) < self.indent(first):
                    break
                if numpy and j + 1 < count and DOC_UNDERLINE.fullmatch(self.lines[j + 1][1]):
                    break
                end = j + 1
                if self.indent(j) == self.indent(first):
                    line = self.lines[j][1]
                    m = NUMPY_ENTRY.fullmatch(line) if numpy else GOOGLE_ENTRY.match(line) or DOC_FIELD.match(line)
                    if m:
                        found.append((j, m))
            out += [(j, m, (i, first, end)) for j, m in found]
            i = end
        return out

    def removal(self, first, end):
        """The edit that deletes the lines from `first` up to `end` and the blank ones they leave."""
        count = len(self.lines)
        after = end
        while after < count and self.blank(after):
            after += 1
        if after < count:
            if first == 0:
                line = self.lines[after][1]
                return self.start, self.lines[after][0] + len(line) - len(line.lstrip()), ""
            return self.lines[first][0], self.lines[after if self.blank(first - 1) else end][0], ""
        while first > 0 and self.blank(first - 1):
            first -= 1
        if first == 0:
            return self.start, self.end, ""
        offset, text = self.lines[first - 1]
        if end < count:  # the closing quotes stay on their own line
            return offset + len(text), self.lines[-1][0] - 1, ""
        # a quote or a backslash would join the closing quotes
        return offset + len(text), self.end, " " if text.endswith((self.quote[0], "\\")) else ""

    def edits(self, names, params):
        """The edits that carry out `names`: {old name: new name, or None for a removed parameter}.
        `params` are the parameters before the change, None if `**kwargs` allows any name."""
        out, gone = [], set()
        entries = self.entries()
        bases_of = {i: [n.lstrip("\\*") for n in re.findall(DOC_NAME, m[1])] for i, m, _ in entries}
        starts = {i for i, bases in bases_of.items() if params is None or params.issuperset(bases)}
        for i, m, section in entries:
            words, bases = re.findall(DOC_NAME, m[1]), bases_of[i]
            kept = [w[: len(w) - len(b)] + names.get(b, b) for w, b in zip(words, bases) if names.get(b, b)]
            offset = self.lines[i][0] + m.start(1)
            if kept:
                if any(b in names for b in bases):
                    out.append((offset, offset + len(m[1]), ", ".join(kept)))
                continue
            end = self.body_end(i)
            wrapped = end < len(self.lines) and not self.blank(end) and end not in starts
            if wrapped and (section is None or end < section[2]) and not DOC_ANY_FIELD.match(self.lines[end][1]):
                continue  # text that isn't indented under its entry: where it ends is a guess
            gone.add((i, end, section))
        for section in {g[2] for g in gone if g[2]}:  # nothing left in it: the heading goes too
            covered = {j for a, b, own in gone if own == section for j in range(a, b)}
            if all(self.blank(j) or j in covered for j in range(section[1], section[2])):
                gone.add((section[0], section[2], section))
        runs = []  # neighbours go in one edit
        for a, b, _ in sorted(gone, key=lambda g: g[:2]):
            if runs and all(self.blank(j) for j in range(runs[-1][1], a)):
                runs[-1][1] = max(b, runs[-1][1])
            else:
                runs.append([a, b])
        out += [self.removal(a, b) for a, b in runs]
        return out


# ---------------------------------------------------------------- calls


class Arg:
    def __init__(self, value, raw, keyword=None):
        self.value, self.raw, self.keyword = value, raw, keyword


def call_parts(src, call):
    """The range between a call's parentheses and the span of every argument in it, wrapping
    parentheses included: (lo, hi, positional spans, [(keyword span, value span)])."""
    i = src.span(call.func)[1]
    while src.text[i] != "(":
        if src.text[i] == "#":
            i = src.text.index("\n", i)
        i += 1
    lo, hi = i + 1, src.span(call)[1] - 1
    positional = [src.wrap(*src.span(a), lo, hi) for a in call.args]
    keywords = []
    for k in call.keywords:
        start, end = src.span(k)
        after = src.text.index("=", start) + 1 if k.arg else start
        value = src.wrap(*src.span(k.value), after, hi)
        keywords.append(((start, max(end, value[1])), value))
    return lo, hi, positional, keywords


def read_call(call, src, parts, render, implicit, d):
    """Binds the arguments of `call` to the parameters of `d` (post-rename names). `render` gives
    a span's text with the calls inside it already rewritten."""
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
    _, _, spans, keyword_spans = parts
    bound, extras, kwextra = {}, [], []
    for i, span in enumerate(spans):
        arg = Arg(render(*span), None)
        if i < len(positional):
            bound[positional[i].index] = arg
        elif has_varargs:
            extras.append(arg)
        else:
            raise Skip("passes too many arguments")
    for k, (whole, value) in zip(call.keywords, keyword_spans):
        arg = Arg(render(*value), render(*whole), k.arg)
        row = named.get(k.arg)
        if row is not None:
            if row.index in bound:
                raise Skip("passes an argument twice")
            bound[row.index] = arg
        elif has_kwargs:
            kwextra.append(arg)
        else:
            raise Skip(f"passes an unknown keyword '{k.arg}'")
    items = [render(*span) for span in spans] + [render(*whole) for whole, _ in keyword_spans]
    return bound, extras, kwextra, items


def keyword_item(name, arg):
    return arg.raw if arg.raw is not None and arg.keyword == name else f"{name}={arg.value}"


def check_kinds(rows, kinds, old_rows, bound, extras, kwextra):
    """Refuses a call whose values a kept parameter can't take any more because its kind changed."""
    now = {r["originalIndex"]: k for r, k in zip(rows, kinds) if r["originalIndex"] >= 0}
    lost = [old_rows[i].name for i in bound if now.get(i) in ("vararg", "kwarg")]
    for kind, values in (("vararg", extras), ("kwarg", kwextra)):
        old = next((r for r in old_rows if r.kind == kind), None)
        if values and old is not None and old.index in now and now[old.index] != kind:
            lost.append(old.name)
    if lost:
        raise Skip(f"passes values that '{lost[0].lstrip('*')}' can't take after its kind changes")


def lost_default(row, old_rows):
    """The default a kept parameter had and no longer has: a call that relied on it must pass it."""
    if row["originalIndex"] < 0 or row["defaultValue"].strip():
        return ""
    return old_rows[row["originalIndex"]].default.strip()


def emit_call(rows, kinds, old_rows, implicit, bound, extras, kwextra, check_names):
    """`check_names` raises Skip for a default that would mean something else in the call."""

    def passed(defaults):
        for text in defaults:
            check_names(text)
        return defaults

    items, in_order, skipped = [], True, 0
    # defaults of new parameters stand in for them while a later argument is still positional
    pending = []
    for r, k in zip(rows, kinds):
        base = r["name"].lstrip("*")
        fresh = r["originalIndex"] < 0
        arg = None if fresh else bound.get(r["originalIndex"])
        if arg is None and k in ("posonly", "normal", "kwonly"):
            default = lost_default(r, old_rows)
            if default:
                arg = Arg(passed([default])[0], None)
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
                items += passed(pending) + [arg.value]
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
            items += (passed(pending) if extras else []) + [a.value for a in extras]
            pending = []
        elif k == "kwonly":
            if arg is not None:
                items.append(keyword_item(base, arg))
        elif k == "kwarg":
            items += [keyword_item(a.keyword, a) for a in kwextra]
    return items


# ---------------------------------------------------------------- names


COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def bound_names(scope):
    """The names bound in a module, class, function, lambda or comprehension itself, imports for the
    type checker left out."""
    out, outer = set(), set()
    if isinstance(scope, COMPREHENSIONS):
        todo = [g.target for g in scope.generators]
    elif isinstance(scope, ast.Lambda):
        todo = [scope.args]
    else:
        todo = [*scope.body, *([scope.args] if isinstance(scope, FUNCTIONS) else [])]
    while todo:
        n = todo.pop()
        if isinstance(n, (*FUNCTIONS, ast.ClassDef)):
            out.add(n.name)
            continue
        if isinstance(n, ast.Lambda):
            continue
        if isinstance(n, ast.If) and ast.unparse(n.test).split(".")[-1] == "TYPE_CHECKING":
            todo += n.orelse
            continue
        if isinstance(n, COMPREHENSIONS):  # only `:=` reaches out of one
            out |= {w.target.id for w in ast.walk(n) if isinstance(w, ast.NamedExpr)}
            continue
        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load):
            out.add(n.id)
        elif isinstance(n, ast.arg):
            out.add(n.arg)
        elif isinstance(n, ast.alias):
            out.add(n.asname or n.name.split(".")[0])
        elif isinstance(n, (ast.Global, ast.Nonlocal)):
            outer |= set(n.names)
        elif type(n).__name__ in ("ExceptHandler", "MatchAs", "MatchStar"):  # `match` needs Python 3.10
            out.add(n.name)
        elif type(n).__name__ == "MatchMapping":
            out.add(n.rest)
        todo += ast.iter_child_nodes(n)
    return out - outer


class Scopes:
    """Which scope of a file a name belongs to, seen from one of its nodes."""

    def __init__(self, tree):
        self.tree = tree
        self.parents = {id(c): n for n in ast.walk(tree) for c in ast.iter_child_nodes(n)}

    def above(self, node):
        while node is not self.tree:
            child, node = node, self.parents[id(node)]
            yield child, node

    def owner(self, node, name):
        """The class, function, lambda or comprehension `name` belongs to; None for the module."""
        inside, skipped = False, None  # a class body is seen only by the statements right in it
        for child, n in self.above(node):
            if isinstance(n, ast.comprehension) and child is n.iter:
                outer = self.parents[id(n)]
                skipped = outer if n is outer.generators[0] else None  # evaluated outside
            elif isinstance(n, COMPREHENSIONS) and n is not skipped or isinstance(n, ast.Lambda) and child is n.body:
                if name in bound_names(n):
                    return n
                inside = True
            elif isinstance(n, (*FUNCTIONS, ast.ClassDef)) and any(child is c for c in n.body):
                if any(t.name == name for t in getattr(n, "type_params", [])):
                    return n
                if not (inside and isinstance(n, ast.ClassDef)) and name in bound_names(n):
                    return n
                inside = True
        return None

    def in_f_string(self, node):
        return any(isinstance(n, ast.JoinedStr) for _, n in self.above(node))


def free_names(text):
    """The names an expression reads from around it."""
    tree = ast.parse(f"({text}\n)", mode="eval")
    scopes = Scopes(tree)
    names = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)]
    return sorted({n.id for n in names if scopes.owner(n, n.id) is None})


def evaluated_anew(text):
    """Whether an expression can give another object each time it is evaluated."""
    fresh = (ast.List, ast.Dict, ast.Set, ast.Call, *COMPREHENSIONS)
    return any(isinstance(n, fresh) for n in ast.walk(ast.parse(f"({text}\n)", mode="eval")))


def imported(pyname):
    """What a name stands for once its `from … import` chain is followed."""
    for _ in range(20):
        if not isinstance(pyname, pynames.ImportedName):
            break
        try:
            pyname = pyname.imported_module.get_object()[pyname.imported_name]
        except RopeError:  # not a module rope can read
            break
    return pyname


def same_name(a, b):
    if a is None or b is None:
        return False
    a, b = imported(a), imported(b)
    if a is b:
        return True
    modules = [o for o in (a.get_object(), b.get_object()) if isinstance(o, (pyobjects.PyModule, pyobjects.PyPackage))]
    if modules:
        return modules[0] is modules[-1] and len(modules) == 2
    if type(a) is not type(b):
        return False
    if isinstance(a, pynames.ImportedModule):
        return a.level == b.level == 0 and a.module_name is not None and a.module_name == b.module_name
    if isinstance(a, pynames.ImportedName):
        return a.imported_name == b.imported_name and same_name(a.imported_module, b.imported_module)
    return False


# ---------------------------------------------------------------- constructors


def base_classes(pyclass):
    """(name, class) of every base; the class is None when rope can't tell."""
    out = []
    for node in pyclass.get_ast().bases:
        while isinstance(node, ast.Subscript):  # `Base[int]`
            node = node.value
        try:
            found = evaluate.eval_node(pyclass.parent.get_scope(), node)
            found = found and found.get_object()
        except RopeError:  # imported from a file with a syntax error
            found = None
        out.append((ast.unparse(node).split(".")[-1], found if isinstance(found, pyobjects.PyClass) else None))
    return out


def resolution_order(pyclass, seen=()):
    """The MRO as (name, class) entries, or None when there isn't one."""
    if pyclass in seen:
        return None
    lists = []
    bases = base_classes(pyclass)
    for name, base in bases:
        order = resolution_order(base, (*seen, pyclass)) if base is not None else [(name, None)]
        if order is None:
            return None
        lists.append(order)
    for i in reversed(range(len(bases))):  # Python drops `Generic[T]` next to a generic base
        if bases[i][0] == "Generic" and any(bases[i] in other for j, other in enumerate(lists) if j != i):
            del bases[i], lists[i]
    lists.append(bases)
    out = [(pyclass.get_name(), pyclass)]
    while any(lists):
        lists = [entries for entries in lists if entries]
        head = next((e[0] for e in lists if not any(e[0] in other[1:] for other in lists)), None)
        if head is None:
            return None
        out.append(head)
        lists = [[e for e in entries if e != head] for entries in lists]
    return out


def constructor_of(project, name, pyclass):
    """What a class adds to construction: "init", "new", "unknown" or None for nothing."""
    ours = hasattr(pyclass, "get_ast") and getattr(pyclass.get_module().get_resource(), "project", None) is project
    if name in WITHOUT_INIT and not ours:
        return None
    if pyclass is None:
        return "unknown"
    if not hasattr(pyclass, "get_ast"):
        return "init"
    defined = pyclass.get_scope().get_defined_names()
    if "__init__" in defined:
        return "init"
    for d in pyclass.get_ast().decorator_list:
        call = d if isinstance(d, ast.Call) else None
        given = {k.arg: getattr(k.value, "value", None) for k in call.keywords} if call else {}
        if ast.unparse(call.func if call else d).split(".")[-1] in INIT_WRITERS and given.get("init") is not False:
            return "init"
    return "new" if "__new__" in defined else None


def heirs(project, owner):
    """The classes constructed through the `__init__` of `owner`, a class they derive from:
    ([(name, pyname)], [(path, line, name)] of those whose constructor can't be told)."""
    classes = []  # (resource, class node, names of its bases)
    for resource in project.get_python_files():
        text = resource.read()
        if "class " not in text:
            continue
        try:
            tree = ast.parse(text)
        except SyntaxError:
            continue
        nodes = list(ast.walk(tree))
        aliases = {
            a.asname: a.name.split(".")[-1]
            for n in nodes if isinstance(n, (ast.Import, ast.ImportFrom)) for a in n.names if a.asname
        }
        for node in nodes:
            if isinstance(node, ast.ClassDef) and node.bases:
                words = {getattr(n, "attr", getattr(n, "id", None)) for b in node.bases for n in ast.walk(b)}
                classes.append((resource, node, words | {aliases.get(w) for w in words}))
    names, related = {owner.get_name()}, []
    while True:
        more = [c for c in classes if c[2] & names]
        if not more:
            break
        classes = [c for c in classes if not c[2] & names]
        related += more
        names |= {node.name for _, node, _ in more}
    found, unsure = [], []
    for resource, node, _ in related:
        scope = project.get_pymodule(resource).get_scope().get_inner_scope_for_line(node.lineno)
        pyclass = scope.pyobject
        if not isinstance(pyclass, pyobjects.PyClass) or pyclass.get_ast().lineno != node.lineno:
            continue
        order = resolution_order(pyclass)
        if order is not None and not any(c is owner for _, c in order):
            continue
        parts = []
        for name, c in order or []:
            if c is owner:
                break
            parts.append(constructor_of(project, name, c))
            if parts[-1] == "init":
                break
        pyname = pyclass.parent.get_scope()[node.name]
        # a name defined twice in its scope stands for the last definition
        if order is None or "unknown" in parts or "new" in parts or pyname.get_object() is not pyclass:
            unsure.append((resource.real_path, node.lineno, node.name))
        elif "init" not in parts:
            found.append((node.name, pyname))
    return found, unsure


# ---------------------------------------------------------------- project


def override_rows(rows, base, own):
    """The new rows for an override: a default the dialog didn't change stays the override's own."""
    out = []
    for r in rows:
        i = r["originalIndex"]
        if i >= 0 and r["defaultValue"].strip() == base.rows[i].default.strip():
            r = dict(r, defaultValue=own.rows[i].default)
        out.append(r)
    return out


def shape(d):
    return [(r.kind, r.name) for r in d.rows]


def splice(text, lo, hi, found):
    """`text[lo:hi]` with the edits inside it applied; one inside another edit is already part of it."""
    out, pos = [], lo
    for start, end, new in sorted(found, key=lambda e: (e[0], -e[1])):
        if start < pos or end > hi:
            continue
        out += [text[pos:start], new]
        pos = end
    return "".join(out) + text[pos:hi]


def calls_of(tree):
    return [n for n in ast.walk(tree) if isinstance(n, ast.Call)]


def value_uses(src, tree):
    """End offsets of names and attributes that are read but not called."""
    called = {id(c.func) for c in calls_of(tree)}
    return {
        src.span(n)[1] for n in ast.walk(tree)
        if isinstance(n, (ast.Name, ast.Attribute)) and isinstance(n.ctx, ast.Load) and id(n) not in called
    }


def passes_class(func):
    """`type(self).m(self)` and `self.__class__.m(self)` call through the class."""
    value = func.value if isinstance(func, ast.Attribute) else None
    if isinstance(value, ast.Call):
        return isinstance(value.func, ast.Name) and value.func.id == "type"
    return isinstance(value, ast.Attribute) and value.attr == "__class__"


def read_sites(project, req, names, ctors):
    """The references a type-aware server reported, read before anything is renamed. Only those
    naming the function (or its class, or an import alias of either) count. Calls are kept by their
    position among the file's calls, which renames don't move."""
    calls, values = {}, []
    grouped = {}
    for site in req.get("sites", []):
        grouped.setdefault(site["path"], []).append(site)
    for path, found in grouped.items():
        src = Src(to_resource(project, path).read())
        try:
            tree = ast.parse(src.text)
        except SyntaxError:
            continue
        aliases = {}
        for node in ast.walk(tree):
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for a in node.names:
                    if a.asname and a.name.split(".")[-1] in names:
                        aliases[a.asname] = a.name.split(".")[-1]
        by_end = {src.span(c.func)[1]: i for i, c in enumerate(calls_of(tree))}
        uses = value_uses(src, tree)
        for site in found:
            begin = src.pos(site["line"], site["col"])
            end = begin + site["len"]
            word = src.text[begin:end]
            target = aliases.get(word, word)
            if target not in names:
                continue
            if end in by_end:
                calls.setdefault(path, {})[by_end[end]] = target in ctors
            elif end in uses and target not in ctors:
                values.append((path, src.line_of(begin)))
    return calls, values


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
            "line": d.src.line_of(d.name_offset) - 1,
            "col": len(d.src.text[d.src.starts[d.src.line_of(d.name_offset) - 1] : d.name_offset].encode("utf-16-le")) // 2,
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
        renamed = [
            (r["originalIndex"], r["name"].lstrip("*"))
            for r in rows
            if r["originalIndex"] >= 0 and r["name"] not in ("/", "*")
            and r["name"].lstrip("*") != d.rows[r["originalIndex"]].base()
        ]
        olds = {r.base() for r in d.rows if r.kind != "marker"}
        in_body = used | {a.arg for stmt in d.node.body for a in ast.walk(stmt) if isinstance(a, ast.arg)}
        for i, name in renamed:
            if name in olds - {d.rows[i].base()}:
                raise Refused(f"Cannot rename '{d.rows[i].base()}' to '{name}': another parameter has that name")
            if name in in_body:
                warnings.append(f"'{name}' is already used in the body of '{old_name}': the renamed parameter '{d.rows[i].base()}' will share it.")

        ctor = cs.others[0] if cs.others else None
        ctors = {ctor} - {None}
        if ctor:
            found, unsure = heirs(project, cs.pyname.get_object().parent)
            ctors |= {name for name, _ in found}
            for file, line, name in unsure:
                warnings.append(f"{rel(req, file)}:{line}: the constructor of '{name}' can't be determined; its calls were not updated.")
        site_calls, site_values = read_sites(project, req, {old_name} | ctors, ctors)
        # the function and, for a method, the overrides that take the same parameters
        targets = [(path, def_line)]
        if hierarchy and renamed and cs.is_method():
            finder = occurrences.create_finder(project, cs.name, cs.pyname, instance=cs.primary, in_hierarchy=True)
            for resource in project.get_python_files():
                if old_name not in resource.read():
                    continue
                try:
                    file_defs, _ = defs_by_name_offset(Src(resource.read()))
                except SyntaxError:
                    continue
                for occ in finder.find_occurrences(resource):
                    entry = file_defs.get(occ.get_word_range()[0]) if occ.is_defined() else None
                    key = entry and (resource.real_path, entry[1].lineno)
                    if entry and key not in targets and shape(entry[0]) == shape(d):
                        targets.append(key)
        project.close()

        def find_def(project, file, line):
            r = to_resource(project, file)
            defs, _ = defs_by_name_offset(Src(r.read()))
            return r, next(v for v in defs.values() if v[0].node.lineno == line)[0]

        steps = [(path, def_line, None)] if new_name != old_name else []
        steps += [(file, line, one) for file, line in targets for one in renamed]
        for file, line, step in steps:
            project = open_project(req["root"])
            try:
                r, target = find_def(project, file, line)
                if step is None:
                    rename = Rename(project, r, target.name_offset)
                    apply_changes(rename.get_changes(new_name, in_hierarchy=hierarchy, docs=True))
                else:
                    i, name = step
                    row = target.rows[i]
                    if row.base() == name:
                        continue
                    offset = row.span[0] + (len(row.name) - len(row.base()))
                    rename = Rename(project, r, offset)
                    apply_changes(rename.get_changes(name, in_hierarchy=False, docs=False))
            finally:
                project.close()

        project = open_project(req["root"])
        try:
            r = to_resource(project, path)
            src = Src(r.read())
            defs, target_tree = defs_by_name_offset(src)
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
                for name, pyname in [cs.others, *heirs(project, cs.pyname.get_object().parent)[0]]:
                    finders.append((occurrences.create_finder(project, name, pyname, only_calls=True), True))
            def_module = project.get_pymodule(r).get_scope()
            def_scopes = Scopes(target_tree)
            implicit_default = 0 if kind in ("function", "static") else 1
            same_shape = shape(target)
            new_names = {r["name"].lstrip("*") for r in rows}
            documented = {row.base(): None for row in d.rows if row.kind != "marker" and row.base() not in new_names}
            described_params = None if any(r.kind == "kwarg" for r in d.rows) else {r.base() for r in d.rows}
            documented.update((d.rows[i].base(), name) for i, name in renamed)
            # read before the renames: they would touch the names in a default as well
            lost = {r["originalIndex"]: lost_default(r, d.rows) for r in rows if lost_default(r, d.rows)}
            # appending parameters leaves a call through a stored reference valid; anything else may not
            reshaped = [(r["originalIndex"], k) for r, k in zip(rows, kinds)][: len(target.rows)] != [
                (r.index, r.kind) for r in target.rows
            ] or bool(lost)

            def used_as_value(file, line):
                if reshaped:
                    message = f"{rel(req, file)}:{line}: '{new_name}' is used as a value; calls through it were not updated."
                    if message not in warnings:
                        warnings.append(message)

            shapes = {}  # path -> {line of a def: its parameters}

            def other_override(pyname):
                """Whether a call reaches an override that keeps its own parameter list."""
                func = pyname and pyname.get_object()
                if not isinstance(func, pyobjects.PyFunction) or func is cs.pyname.get_object():
                    return False
                file = func.get_module().get_resource()
                if file.real_path not in shapes:
                    found, _ = defs_by_name_offset(Src(file.read()))
                    shapes[file.real_path] = {v[0].node.lineno: shape(v[0]) for v in found.values()}
                return shapes[file.real_path].get(func.get_ast().lineno, same_shape) != same_shape

            for file, line in site_values:
                used_as_value(file, line)
            for resource in project.get_python_files():
                text = resource.read()
                words = {cs.name, old_name} | ctors
                if not any(w in text for w in words) and resource.real_path not in site_calls:
                    continue
                s = Src(text)
                try:
                    tree = ast.parse(text)
                except SyntaxError:
                    continue
                every = calls_of(tree)
                calls = {s.span(node.func)[1]: node for node in every}
                uses = value_uses(s, tree)
                file_defs, defs_tree = defs_by_name_offset(s)
                found_calls = {}  # end of the callee -> (node, is_ctor, receiver_is_class)
                definitions = []

                for f, is_ctor in finders:
                    for occ in f.find_occurrences(resource):
                        start, end = occ.get_word_range()
                        if occ.is_defined() and not is_ctor:
                            entry = file_defs.get(start)
                            if entry is None:
                                continue
                            od = entry[0]
                            own = resource.real_path == path and od.node.lineno == target.node.lineno
                            if not own and shape(od) != same_shape:
                                warnings.append(f"{rel(req, resource.real_path)}:{od.node.lineno}: the override has a different parameter list and was not updated.")
                                continue
                            for i, default in lost.items():
                                own_default = od.rows[i].default.strip()
                                if own_default not in ("", default, target.rows[i].default.strip()):
                                    warnings.append(f"{rel(req, resource.real_path)}:{od.node.lineno}: the override had its own default for '{od.rows[i].name}' ({own_default}); check the calls that relied on it.")
                            es, ee, et = definition_edit(od, rows if own else override_rows(rows, target, od))
                            if et != s.text[es:ee]:
                                definitions.append((es, ee, et))
                            described = [od.node]
                            if od.node.name == "__init__":  # a class often documents its constructor
                                described += [c for c in ast.walk(defs_tree) if isinstance(c, ast.ClassDef) and od.node in c.body]
                            for node in described:
                                for edit in Docstring(s, node).edits(documented, described_params):
                                    add(resource.real_path, *edit)
                        elif occ.is_called():
                            node = calls.get(end)
                            if node is None:
                                continue
                            primary, callee = occ.get_primary_and_pyname()
                            if not is_ctor and other_override(callee):
                                continue
                            is_class = primary is not None and isinstance(primary.get_object(), pyobjects.PyClass)
                            found_calls.setdefault(end, (node, is_ctor, is_class))
                        elif not is_ctor and end in uses:
                            used_as_value(resource.real_path, s.line_of(start))
                for index, is_ctor in site_calls.get(resource.real_path, {}).items():
                    node = every[index]
                    end = s.span(node.func)[1]
                    is_class = False
                    if isinstance(node.func, ast.Attribute):
                        try:
                            py = evaluate.eval_location(project.get_pymodule(resource), s.span(node.func.value)[1] - 1)
                            is_class = py is not None and isinstance(py.get_object(), pyobjects.PyClass)
                        except RopeError:
                            pass
                    found_calls.setdefault(end, (node, is_ctor, is_class))
                    # rope renames only the calls it resolves
                    callee = getattr(node.func, "attr", getattr(node.func, "id", None))
                    if new_name != old_name and callee == old_name and not is_ctor:
                        add(resource.real_path, end - len(old_name), end, new_name)

                def render(lo, hi):
                    return splice(s.text, lo, hi, edits.get(resource.real_path, []))

                scopes = Scopes(tree)
                own_file = resource.real_path == path

                def check_names(node, text):
                    if scopes.in_f_string(node) and re.search(r"['\"\\\n]", text):
                        raise Skip(f"is inside an f-string that can't hold {text}")
                    for name in free_names(text):
                        here, there = scopes.owner(node, name), def_scopes.owner(target.node, name)
                        if own_file:
                            same = (here and here.lineno, here and here.col_offset) == (there and there.lineno, there and there.col_offset)
                        else:
                            same = here is there is None and visible(name)
                        if not same:
                            raise Skip(f"needs '{name}' from where '{new_name}' is defined")
                    if text in lost.values() and evaluated_anew(text):
                        message = f"The removed default {text} was evaluated once; the calls that relied on it now evaluate it each time."
                        if message not in warnings:
                            warnings.append(message)

                def visible(name):
                    """Whether a name of the definition's module is the same in this file."""
                    if re.fullmatch(r"__\w+__", name):  # `__name__` is each module's own
                        return False
                    module = project.get_pymodule(resource).get_scope()
                    if name not in bound_names(tree) and name not in module.builtin_names:
                        if not any(isinstance(n, ast.ImportFrom) and n.names[0].name == "*" for n in tree.body):
                            return False
                    try:
                        return same_name(module.lookup(name), def_module.lookup(name))
                    except RopeError:
                        return False

                def rewrite(node, is_ctor, receiver_is_class):
                    where = f"{rel(req, resource.real_path)}:{node.lineno}"
                    try:
                        implicit = implicit_default
                        through_class = receiver_is_class or passes_class(node.func)
                        if kind == "method" and not is_ctor and (isinstance(node.func, ast.Name) or through_class):
                            implicit = 0
                        parts = call_parts(s, node)
                        bound, extras, kwextra, old_items = read_call(node, s, parts, render, implicit, target)
                        check_kinds(rows, kinds, target.rows, bound, extras, kwextra)
                        items = emit_call(
                            rows, kinds, d.rows, implicit, bound, extras, kwextra,
                            lambda text: check_names(node, text),
                        )
                        if items == old_items:
                            return
                        lo, hi, positional, keywords = parts
                        spans = positional + [whole for whole, _ in keywords]
                        start, end = lo, hi
                        if items and spans:
                            start, end = min(x[0] for x in spans), max(x[1] for x in spans)
                        if "#" in s.text[start:end]:
                            raise Skip("has comments between its arguments")
                        for kind_, values in (("vararg", extras), ("kwarg", kwextra)):
                            if values and kind_ not in kinds:
                                warnings.append(f"{where}: the values passed to the removed '{'*' if kind_ == 'vararg' else '**'}' parameter are dropped from the call.")
                        add(resource.real_path, start, end, join_items(s, start, end, items))
                    except Skip as why:
                        warnings.append(f"{where}: the call {why} and was not updated.")

                # innermost first, so an outer call carries the rewritten inner ones
                for node, is_ctor, is_class in sorted(
                    found_calls.values(), key=lambda c: s.span(c[0])[1] - s.span(c[0])[0]
                ):
                    rewrite(node, is_ctor, is_class)
                for es, ee, et in definitions:
                    if any(es <= a and b <= ee for a, b, _ in edits.get(resource.real_path, [])):
                        raise Refused("A default value calls the function itself; edit it by hand")
                    add(resource.real_path, es, ee, et)
            files = {}
            for p, found in edits.items():
                text = to_resource(project, p).read()
                BEFORE.setdefault(p, text)
                files[p] = splice(text, 0, len(text), set(found))
            for p, text in OVERLAY.items():  # files only the renames touched
                files.setdefault(p, text)
            before = {}
            for p in list(files):
                old = BEFORE.get(p)
                if old is None:
                    old = req["original"][p] if p in req["original"] else to_resource(project, p).read()
                if files[p] == old:
                    del files[p]
                    continue
                try:
                    ast.parse(files[p])
                except SyntaxError as e:
                    raise Refused(f"The new signature would make {rel(req, p)} invalid: {e.msg} (line {e.lineno})")
                before[p] = old
            return {"files": files, "before": before, "warnings": warnings}
        finally:
            project.close()
    finally:
        project.close()


def rel(req, path):
    root = req["root"].rstrip("/")
    return path[len(root) + 1 :] if path.startswith(root + "/") else path


def main():
    req = json.loads(sys.stdin.buffer.read())  # not the ANSI code page of Windows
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
