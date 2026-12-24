import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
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
function mount(marked: string, readOnly = false) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [python, lspDoc.of(ctx)],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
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
    ["x = not (a ¦== b)", "x = a != b"],
    ["x = not a ¦< b", "x = a >= b"],
    ["x = not ((a ¦== b))", "x = a != b"],
    ["not ((a ¦== b))", "a != b"],
    ["x = (not (a ¦== b))", "x = (a != b)"],
    ["x = (not a ¦< b)", "x = (a >= b)"],
  ])("removes an enclosing not in %s", (code, expected) => {
    expect(negated(code)).toBe(expected);
  });

  it.each([
    ["if a ¦== b:", "if not a != b:"],
    ["x = (a ¦== b)", "x = (not a != b)"],
    ["f(a ¦> b)", "f(not a <= b)"],
    ["return a ¦== b", "return not a != b"],
    ["yield a ¦< b", "yield not a >= b"],
    ["x = 1 if a ¦< b else 2", "x = 1 if not a >= b else 2"],
    ["x = lambda: a ¦< b", "x = lambda: not a >= b"],
  ])("wraps the comparison in not in %s", (code, expected) => {
    expect(negated(code)).toBe(expected);
  });

  it("keeps words apart", () => {
    expect(negated("if(a)¦<b: pass")).toBe("if not (a)>=b: pass");
    expect(negated("return(a)¦<b")).toBe("return not (a)>=b");
    expect(negated("x = 1 if a¦<(b)else 2")).toBe("x = 1 if not a>=(b)else 2");
    expect(negated("x = 1 if not(a ¦== b)else 2")).toBe("x = 1 if a != b else 2");
  });

  it("keeps comments outside the removed not", () => {
    expect(negated("x = not (a ¦== b)  # keep")).toBe("x = a != b  # keep");
    expect(negated("x = not (\n    a ¦== b\n)")).toBe("x = a != b");
  });

  it("is not offered when removing the not would drop a comment", () => {
    expect(negated("x = not (\n    # keep\n    a ¦== b\n)")).toBeNull();
    expect(negated("x = not (a ¦== b  # keep\n)")).toBeNull();
  });

  it("negates in an f-string unless the field prints its source", () => {
    expect(negated("f'{a ¦!= b!r:>5}'")).toBe("f'{not a == b!r:>5}'");
    expect(negated("f'{a ¦< b=}'")).toBeNull();
    expect(negated("f'{f(a ¦< b)=}'")).toBeNull();
  });

  it.each(["a ¦< b < c", "a < b ¦< c", "a ¦== b is c", "a in b ¦== c", "a ¦== b not in c"])(
    "is not offered on the chain %s",
    (code) => {
      expect(negated(code)).toBeNull();
    },
  );

  it.each([
    "a ¦is b",
    "a ¦not in b",
    "a ¦in b",
    "a ¦is not b",
    "a == b ¦is c",
    "a ¦and b",
    "a ¦or b",
    "a and b ¦and c",
    "a ¦+ b",
    "x ¦= a < b",
    "a ¦< ",
    "a ¦== *b",
    "x = not (a ¦== b",
    "s = 'a ¦< b'",
    "# a ¦< b",
  ])("is not offered on %s", (code) => {
    expect(negated(code)).toBeNull();
  });

  it("is not offered with the caret outside the comparison", () => {
    expect(negated("x = a < b\n¦c = d")).toBeNull();
    expect(negated("x = 1\n¦y = a < b")).toBeNull();
  });

  it("is not offered with a selection", () => {
    expect(actionOf(mount("a ¦==¦ b"))).toBeUndefined();
  });

  it("is not offered in a read-only file", () => {
    expect(actionOf(mount("a ¦== b", true))).toBeUndefined();
  });

  it("recomputes the edit when it runs after the document changed", () => {
    const view = mount("a ¦< b");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, insert: "x = " } });
    view.dispatch({ selection: { anchor: 6 } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x = not a >= b");
  });

  it("does nothing when the comparison is gone by the time it runs", () => {
    const view = mount("a ¦< b");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x()" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x()");
  });
});
