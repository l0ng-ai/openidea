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
  (languageSemantics("python")?.intentions?.(view) ?? []).find((i) => i.id === "python.flipComparison");

/** The code after the action at `¦`, or null when it isn't offered. */
function flipped(marked: string): string | null {
  const view = mount(marked);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("Flip comparison in Python", () => {
  it.each([
    ["a ¦< b", "b > a", "Flip '<' to '>'"],
    ["a ¦> b", "b < a", "Flip '>' to '<'"],
    ["a ¦<= b", "b >= a", "Flip '<=' to '>='"],
    ["a ¦>= b", "b <= a", "Flip '>=' to '<='"],
    ["a ¦== b", "b == a", "Flip '=='"],
    ["a ¦!= b", "b != a", "Flip '!='"],
    ["a ¦<> b", "b <> a", "Flip '<>'"],
  ])("flips %s", (code, expected, label) => {
    expect(actionOf(mount(code))!.label).toBe(label);
    expect(flipped(code)).toBe(expected);
  });

  it.each([
    ["if None ¦== x.y(1)[2]: pass", "if x.y(1)[2] == None: pass"],
    ["x = a | 1 ¦< -b ** 2", "x = -b ** 2 > a | 1"],
    ["if not a ¦< b and c: pass", "if not b > a and c: pass"],
    ["x = await a ¦== b if c else d", "x = b == await a if c else d"],
    ["f(key=a ¦< b, *c)", "f(key=b > a, *c)"],
    ["x = lambda: a ¦< b", "x = lambda: b > a"],
    ["(a < b) ¦== (c < d)", "(c < d) == (a < b)"],
  ])("takes whole operands in %s", (code, expected) => {
    expect(flipped(code)).toBe(expected);
  });

  it.each([
    ["if ¦a < b: pass", "if b > a: pass"],
    ["if a < b¦: pass", "if b > a: pass"],
    ["if len(na¦me) < 3: pass", "if 3 > len(name): pass"],
    ["x = (a i¦n b) == c", "x = c == (a in b)"],
    ["f(a ¦< b) == c", "f(b > a) == c"],
    ["f(a < b) =¦= c", "c == f(a < b)"],
  ])("flips the innermost comparison around the caret in %s", (code, expected) => {
    expect(flipped(code)).toBe(expected);
  });

  it("keeps line breaks and comments in place", () => {
    expect(flipped("x = (\n    a  # one\n    ¦< b  # two\n)")).toBe("x = (\n    b  # one\n    > a  # two\n)");
    expect(flipped("x = a \\\n    ¦< b")).toBe("x = b \\\n    > a");
    expect(flipped("x = f(\n    1,\n) ¦== '''é\n😀'''")).toBe("x = '''é\n😀''' == f(\n    1,\n)");
  });

  it("keeps words and braces apart", () => {
    expect(flipped("if(a)¦<b: pass")).toBe("if b>(a): pass");
    expect(flipped("x = 1 if a¦<(b)else 2")).toBe("x = 1 if (b)>a else 2");
    expect(flipped("x = 1 if é¦<(b)else 2")).toBe("x = 1 if (b)>é else 2");
    expect(flipped("if(a)¦<é: pass")).toBe("if é>(a): pass");
    expect(flipped("f'{a¦<{1}}'")).toBe("f'{ {1}>a}'");
  });

  it("adds no space at the start of the document", () => {
    expect(flipped("total ¦== expected")).toBe("expected == total");
    expect(flipped("a ¦== {{}: 1}")).toBe("{{}: 1} == a");
  });

  it("is not offered when a side uses a name the other assigns", () => {
    expect(flipped("if (n := len(a)) ¦> n // 2: pass")).toBeNull();
    expect(flipped("if n ¦!= f(n := 1): pass")).toBeNull();
    expect(flipped("if f(n=1) ¦!= n: pass")).toBe("if n != f(n=1): pass");
    expect(flipped("if (n := f()) ¦!= m.n: pass")).toBe("if m.n != (n := f()): pass");
    expect(flipped("while (chunk := read()) ¦!= b'': pass")).toBe("while b'' != (chunk := read()): pass");
  });

  it("flips in an f-string unless the field prints its source", () => {
    expect(flipped("f'{a ¦!= b!r:>5}'")).toBe("f'{b != a!r:>5}'");
    expect(flipped("f'{a ¦< b=}'")).toBeNull();
    expect(flipped("f'{f(a ¦< b)=}'")).toBeNull();
  });

  it.each(["a ¦< b < c", "a < b ¦< c", "a ¦== b is c", "a in b ¦== c", "a ¦== b not in c"])(
    "is not offered on the chain %s",
    (code) => {
      expect(flipped(code)).toBeNull();
    },
  );

  it.each([
    "a ¦is b",
    "a ¦not in b",
    "a ¦+ b",
    "x ¦= a < b",
    "a ¦< ",
    "a ¦== *b",
    "match (a) ¦< b:\n    case True: pass",
    "a ¦<¦ b",
    "s = 'a ¦< b'",
    "# a ¦< b",
  ])("is not offered on %s", (code) => {
    expect(flipped(code)).toBeNull();
  });

  it("is not offered in a read-only file", () => {
    expect(actionOf(mount("a ¦< b", true))).toBeUndefined();
  });

  it("flips back when it runs again", () => {
    const view = mount("if len(a) ¦<= limit: pass");
    void actionOf(view)!.run();
    expect(view.state.doc.toString()).toBe("if limit >= len(a): pass");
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
