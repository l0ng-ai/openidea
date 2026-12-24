import { afterEach, describe, expect, it } from "vitest";
import { Language, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import { Parser } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false, language?: Language) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [language ?? python, lspDoc.of(ctx)],
  });
  const view = new EditorView({ state: language ? state : completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("python")?.intentions?.(view) ?? []).find((i) => i.id === "python.negateComparison");

/** The code after the action at `¦`, or null when it isn't offered. */
function negated(marked: string): string | null {
  const view = mount(marked);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("Negate comparison in Python", () => {
  it.each([
    ["a ¦< b", "not a >= b", "Negate '<' to '>='"],
    ["a ¦> b", "not a <= b", "Negate '>' to '<='"],
    ["a ¦<= b", "not a > b", "Negate '<=' to '>'"],
    ["a ¦>= b", "not a < b", "Negate '>=' to '<'"],
    ["a ¦== b", "not a != b", "Negate '==' to '!='"],
    ["a ¦!= b", "not a == b", "Negate '!=' to '=='"],
    ["a ¦<> b", "not a == b", "Negate '<>' to '=='"],
  ])("negates %s", (code, expected, label) => {
    expect(actionOf(mount(code))!.label).toBe(label);
    expect(negated(code)).toBe(expected);
  });

  it.each([
    ["if x and len(a) ¦< 3 or y: pass", "if x and not len(a) >= 3 or y: pass"],
    ["x = await a | 1 ¦== b if c else d", "x = not await a | 1 != b if c else d"],
    ["f(key=a ¦< b, *c)", "f(key=not a >= b, *c)"],
    ["(a ¦< b) == c", "(not a >= b) == c"],
    ["f(a ¦< b) == c", "f(not a >= b) == c"],
    ["x = lambda:a ¦< b", "x = lambda:not a >= b"],
    ["f'{a ¦!= b!r:>5}'", "f'{not a == b!r:>5}'"],
    ["f'{ {1} ¦< a}'", "f'{ not {1} >= a}'"],
    ["if(a)¦<b: pass", "if not (a)>=b: pass"],
    ["if a < b¦: pass", "if not a >= b: pass"],
  ])("puts not before the whole comparison in %s", (code, expected) => {
    expect(negated(code)).toBe(expected);
  });

  it.each([
    ["if not a ¦< b: pass", "if a >= b: pass"],
    ["if not (a ¦< b): pass", "if a >= b: pass"],
    ["if not(( a ¦< b )): pass", "if a >= b: pass"],
    ["if not a ¦< b and c or d: pass", "if a >= b and c or d: pass"],
    ["if x and not (a ¦< b) and c: pass", "if x and a >= b and c: pass"],
    ["x = not not a ¦< b", "x = not a >= b"],
    ["x = (not (a ¦< b)) == c", "x = (a >= b) == c"],
    ["x = not (a ¦< b)if c else d", "x = a >= b if c else d"],
    ["x = not (a ¦< f(b))if c else d", "x = a >= f(b)if c else d"],
    ["f'{not {1} ¦< a}'", "f'{ {1} >= a}'"],
    ["f'{not ({1} ¦< a)}'", "f'{ {1} >= a}'"],
  ])("takes the not off in %s", (code, expected) => {
    expect(negated(code)).toBe(expected);
  });

  it.each([
    ["not (a ¦< b) == c", "not (not a >= b) == c"],
    ["not (a ¦< b) in c", "not (not a >= b) in c"],
    ["not (a ¦< b).x", "not (not a >= b).x"],
    ["not f(a ¦< b)", "not f(not a >= b)"],
    ["not (a ¦< b and c)", "not (not a >= b and c)"],
    ["not c and a ¦< b", "not c and not a >= b"],
    ["not (c and a ¦< b)", "not (c and not a >= b)"],
  ])("keeps a not of something larger in %s", (code, expected) => {
    expect(negated(code)).toBe(expected);
  });

  it("keeps line breaks and comments in place", () => {
    expect(negated("x = (\n    a  # one\n    ¦< b  # two\n)")).toBe("x = (\n    not a  # one\n    >= b  # two\n)");
    expect(negated("x = not (\n    a  # one\n    ¦< b\n)")).toBe("x = (\n    a  # one\n    >= b\n)");
    expect(negated("x = not \\\n    a ¦< b")).toBe("x = \\\n    a >= b");
  });

  it.each(["a ¦< b < c", "a < b ¦< c", "a ¦== b is c", "not a < b ¦< c"])("is not offered on the chain %s", (code) => {
    expect(negated(code)).toBeNull();
  });

  it.each([
    "a ¦is b",
    "a ¦not in b",
    "a ¦+ b",
    "x ¦= a < b",
    "a ¦< ",
    "not (a ¦< b",
    "match (a) ¦< b:\n    case True: pass",
    "match -a ¦< b:\n    case True: pass",
    "not ((a ¦< b)",
    "a ¦<¦ b",
    "f'{a ¦< b=}'",
    "s = 'a ¦< b'",
    "# a ¦< b",
  ])("is not offered on %s", (code) => {
    expect(negated(code)).toBeNull();
  });

  it("is offered on an assigned value, also after a type", () => {
    expect(negated("x = a ¦< b")).toBe("x = not a >= b");
    expect(negated("x: bool = a ¦< b")).toBe("x: bool = not a >= b");
    expect(negated("x = a ¦< b, c")).toBe("x = not a >= b, c");
    expect(negated("x = y, a ¦< b, c")).toBe("x = y, not a >= b, c");
  });

  it.each([
    ["x = not (a ¦< b) == c", "x = not (a < b)", "x = not (not a >= b) == c"],
    ["x = a ¦< b < c", "x = a < b", null],
  ])("is not offered in %s while only the start is parsed", (code, start, whenParsed) => {
    expect(negated(code)).toBe(whenParsed);
    for (const parsed of [start.length - 1, start.length]) {
      const partial = new (class extends Parser {
        createParse(...args: Parameters<Parser["createParse"]>) {
          const parse = python.parser.createParse(...args);
          parse.stopAt(parsed);
          return parse;
        }
      })();
      const view = mount(code, false, new Language(python.data, partial));
      expect(syntaxTree(view.state).length).toBeLessThan(view.state.doc.length);
      expect(actionOf(view)).toBeUndefined();
    }
  });

  it("is not offered in a read-only file", () => {
    expect(actionOf(mount("a ¦< b", true))).toBeUndefined();
  });

  it("restores the comparison when it runs again", () => {
    const view = mount("if len(a) ¦<= limit: pass");
    void actionOf(view)!.run();
    expect(view.state.doc.toString()).toBe("if not len(a) > limit: pass");
    void actionOf(view)!.run();
    expect(view.state.doc.toString()).toBe("if len(a) <= limit: pass");
  });

  it("does nothing when the comparison is gone by the time it runs", () => {
    const view = mount("a ¦< b");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x()" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x()");
  });
});
