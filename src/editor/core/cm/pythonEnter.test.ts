import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { indentUnit, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { validateEditorExtras } from "@/platform/editorSettings";
import { editorBaseKeymap } from "./baseKeymap";
import { prefsExtension } from "./prefs";

let python: LanguageSupport;
beforeAll(async () => {
  python = await languages.find((l) => l.name === "Python")!.load();
});

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

interface Options {
  smartKeys?: Record<string, unknown>;
  language?: string;
  readOnly?: boolean;
  extra?: Extension;
}

/** An editor on `text`, its caret(s) at `|`. */
function make(text: string, { smartKeys = {}, language = "python", readOnly = false, extra = [] }: Options = {}) {
  const parts = text.split("|");
  let at = 0;
  const carets = parts.slice(0, -1).map((p) => (at += p.length));
  const view = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        history(),
        python,
        extra,
        indentUnit.of("    "),
        prefsExtension({
          prefs: validateEditorExtras({ smartKeys }),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
        keymap.of(editorBaseKeymap),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  view.dispatch({ selection: EditorSelection.create(carets.map((c) => EditorSelection.cursor(c))) });
  return view;
}

/** The text with `|` at the caret. */
function shown(view: EditorView) {
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}|${view.state.sliceDoc(head)}`;
}

function pressEnter(view: EditorView) {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }), "editor");
}

function enter(text: string, options?: Options) {
  const view = make(text, options);
  pressEnter(view);
  return shown(view);
}

const BACKSLASHES: Options = { smartKeys: { parenthesizePythonOnEnter: false } };

describe("Enter inside a Python statement", () => {
  it.each([
    ["an operator", "x = a + |b", "x = (a +\n     |b)"],
    ["no space at the caret", "x = a+|b", "x = (a+\n     |b)"],
    ["a chained call", "query.all()|.first()", "(query.all()\n |.first())"],
    ["the whole expression", "x = a * b + c| if d else e", "x = (a * b + c\n     |if d else e)"],
    ["a lambda", "f = lambda a, b: a + |b", "f = (lambda a, b: a +\n     |b)"],
    ["adjacent strings", "x = 'a' |'b'", "x = ('a'\n     |'b')"],
    ["a condition", "if a and |b:\n    pass", "if (a and\n    |b):\n    pass"],
    ["a nested block", "def f():\n    return a and |b", "def f():\n    return (a and\n            |b)"],
    ["a one-line body", "if a: x = b + |c", "if a: x = (b +\n           |c)"],
    ["one of two statements", "x = a + |b; y = 1", "x = (a +\n     |b); y = 1"],
    ["a trailing comment", "x = a + |b  # why", "x = (a +\n     |b)  # why"],
    ["a returned tuple", "return a, |b", "return (a,\n        |b)"],
    ["an unpacked tuple", "for k, v in a, |b:\n    pass", "for k, v in (a,\n             |b):\n    pass"],
    ["the targets, not the value", "a, |b = c, d", "(a,\n |b) = c, d"],
    ["the value, not the targets", "a, b = c, |d", "a, b = (c,\n        |d)"],
    ["imported names", "from m import a, |b as c", "from m import (a,\n               |b as c)"],
    ["one side of an assert", "assert a and |b, c", "assert (a and\n        |b), c"],
    ["a type annotation", "x: a.|b = 1", "x: (a.\n    |b) = 1"],
    ["an expression with backslashes in a string", 'x = f("""\\\na\n""").|b()', 'x = (f("""\\\na\n""").\n     |b())'],
    ["an expression with a backslash in a comment", "x = f(a,  # \\\n  b) + |c", "x = (f(a,  # \\\n  b) +\n     |c)"],
    ["an async loop", "async for a in b + |c:\n    pass", "async for a in (b +\n                |c):\n    pass"],
    ["a call that spans lines", "x = f(\n    a,\n) + |b", "x = (f(\n    a,\n) +\n     |b)"],
  ])("parenthesizes %s", (_name, before, after) => {
    expect(enter(before)).toBe(after);
  });

  it.each([
    ["before an expression", "x = |a + b", "x = \\\n    |a + b"],
    ["between the sides of an assert", "assert a, |b", "assert a, \\\n    |b"],
    ["between with items", "with a as b, |c as d:\n    pass", "with a as b, \\\n        |c as d:\n    pass"],
    ["in a plain import", "import a, |b", "import a, \\\n    |b"],
    ["in a star import", "from a |import *", "from a \\\n    |import *"],
    ["before a return annotation", "def f() |-> int:\n    pass", "def f() \\\n        |-> int:\n    pass"],
    ["in a decorator", "@a.|b\ndef f():\n    pass", "@a. \\\n    |b\ndef f():\n    pass"],
    ["in global", "def f():\n    global a, |b", "def f():\n    global a, \\\n        |b"],
    ["after earlier backslashes", "x = a + \\\n  b + |c", "x = a + \\\n  b + \\\n  |c"],
  ])("ends the line with a backslash %s", (_name, before, after) => {
    expect(enter(before)).toBe(after);
  });

  it.each([
    ["in call arguments", "f(a, |b)", "f(a,\n|b)"],
    ["in parentheses", "x = (a + |b)", "x = (a +\n|b)"],
    ["in a subscript", "x[a, |b] = 1", "x[a,\n|b] = 1"],
    ["at the end of a statement", "x = a + b|", "x = a + b\n|"],
    ["after an operator with no operand", "x = a +|", "x = a +\n|"],
    ["before a comment", "x = a + b |# why", "x = a + b\n|# why"],
    ["at the start of a statement", "if a:\n    |x = a + b", "if a:\n\n|x = a + b"],
    ["between statements", "x = a; |y = b", "x = a;\n|y = b"],
    ["before a one-line body", "if a: |x = b", "if a:\n|x = b"],
    ["in a word", "x = a + na|me", "x = a + na\n|me"],
    ["in a statement with an error", "a() |b()", "a()\n|b()"],
    ["in a decorator the parser cannot read", "@a[0].b.|c\ndef f():\n    pass", "@a[0].b.\n|c\ndef f():\n    pass"],
    ["in a decorator with a chained call", "@a(x).b.|c\ndef f():\n    pass", "@a(x).b.\n|c\ndef f():\n    pass"],
    ["after a t-string", "x = t'a'.|b", "x = t'a'.\n|b"],
    ["before a t-string", "x = a + |t'b'", "x = a +\n|t'b'"],
    ["in a shell command", "!ls -l a |b", "!ls -l a\n|b"],
  ])("only breaks the line %s", (_name, before, after) => {
    // Where the new line starts is the usual indentation's business.
    const unindented = (s: string) => s.replace(/[ \t]*\n[ \t]*/g, "\n");
    expect(unindented(enter(before))).toBe(unindented(after));
  });

  it("leaves strings and other languages alone", () => {
    expect(enter('x = """a |b"""')).toBe('x = """a \n|b"""');
    expect(enter("x = a + |b", { language: "gdscript" })).toBe("x = a + \n|b");
  });

  it("always uses a backslash when the setting is off", () => {
    expect(enter("x = a + |b", BACKSLASHES)).toBe("x = a + \\\n    |b");
    expect(enter("if a and |b:\n    pass", BACKSLASHES)).toBe("if a and \\\n        |b:\n    pass");
    expect(enter("from m import a, |b", BACKSLASHES)).toBe("from m import a, \\\n    |b");
    expect(enter("x = (a + |b)", BACKSLASHES)).toBe("x = (a + \n     |b)");
  });

  it("keeps the line's indentation when Smart indent is off", () => {
    const smartKeys = { smartIndent: false };
    expect(enter("if a:\n    x = b + |c", { smartKeys })).toBe("if a:\n    x = (b +\n    |c)");
    expect(enter("if a:\n    assert b, |c", { smartKeys })).toBe("if a:\n    assert b, \\\n    |c");
  });

  it("aligns with the parenthesis in a file indented with tabs", () => {
    const extra = [indentUnit.of("\t"), EditorState.tabSize.of(4)];
    expect(enter("if a:\n\tx = b + |c", { extra })).toBe("if a:\n\tx = (b +\n\t\t |c)");
  });

  it("is undone in one step", () => {
    const view = make("x = a + |b");
    pressEnter(view);
    undo(view);
    expect(shown(view)).toBe("x = a + |b");
  });

  it("leaves several carets and read-only files alone", () => {
    expect(enter("x = a + |b\ny = c + |d")).not.toMatch(/[(\\]/);
    expect(enter("x = a + |b", { readOnly: true })).not.toMatch(/[(\\]/);
  });
});
