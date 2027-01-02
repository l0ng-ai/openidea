import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, readOnly = false, jsx = true) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [lspDoc.of(ctx), javascript({ typescript: true, jsx })],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).find((i) => i.id === "javascript.flipComparison");

/** The code after the action at `¦`, or null when it isn't offered. */
function flipped(marked: string, jsx = true): string | null {
  const view = mount(marked, false, jsx);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

describe("Flip comparison", () => {
  it.each([
    ["==", "==", "Flip '=='"],
    ["!=", "!=", "Flip '!='"],
    ["===", "===", "Flip '==='"],
    ["!==", "!==", "Flip '!=='"],
    ["<", ">", "Flip '<' to '>'"],
    [">", "<", "Flip '>' to '<'"],
    ["<=", ">=", "Flip '<=' to '>='"],
    [">=", "<=", "Flip '>=' to '<='"],
  ])("turns %s into %s", (operator, opposite, label) => {
    const code = `if (a.b ¦${operator} c()) {}`;
    expect(actionOf(mount(code))?.label).toBe(label);
    expect(flipped(code)).toBe(`if (c() ${opposite} a.b) {}`);
  });

  it.each([
    ["x = ¦a < b;", "x = b > a;"],
    ["x = a < b¦;", "x = b > a;"],
    ["x = f(a, b¦) < c;", "x = c > f(a, b);"],
    ["x = f(a ¦< b) == c;", "x = f(b > a) == c;"],
    ["x = a && b ¦< c;", "x = a && c > b;"],
  ])("flips the innermost comparison at the caret in %s", (code, expected) => {
    expect(flipped(code)).toBe(expected);
  });

  it("isn't offered from the body of a function or a JSX child in an operand", () => {
    expect(flipped("x = a.filter((b) => b¦.c).length > 0;")).toBeNull();
    expect(flipped("x = f(function () { re¦turn 1; }) > 0;")).toBeNull();
    expect(flipped("x = <a>{b¦}</a> == c;")).toBeNull();
  });

  it("keeps line breaks and comments between the operands in place", () => {
    expect(flipped("x = a /* 1 */ ¦< // 2\n  b;")).toBe("x = b /* 1 */ > // 2\n  a;");
  });

  it("keeps the grouping of chained comparisons", () => {
    expect(flipped("x = a == b ¦== c;")).toBe("x = c == (a == b);");
    expect(flipped("x = a < b ¦<= c;")).toBe("x = c >= (a < b);");
    expect(flipped("x = a < b ¦== c;")).toBe("x = c == a < b;");
    expect(flipped("x = a ¦< b == c;")).toBe("x = b > a == c;");
    expect(flipped("x = a in b ¦< c;")).toBe("x = c > (a in b);");
    expect(flipped("x = a in b ¦== c;")).toBe("x = c == a in b;");
    expect(flipped("x = a as T ¦> b;")).toBe("x = b < (a as T);");
    expect(flipped("x = a as T ¦=== b;")).toBe("x = b === (a as T);");
  });

  it("keeps words and operators apart", () => {
    expect(flipped("function f() { return(a)¦===b }")).toBe("function f() { return b===(a) }");
    expect(flipped("x = a¦<(b)in c;")).toBe("x = (b)>a in c;");
    expect(flipped("x = a¦==b!;")).toBe("x = b! ==a;");
    expect(flipped("x = a ¦== b!;")).toBe("x = b! == a;");
  });

  it("puts an object or a function in front in parentheses", () => {
    expect(flipped("f = () => a ¦== {};")).toBe("f = () => ({}) == a;");
    expect(flipped("a ¦== function () {};")).toBe("(function () {}) == a;");
    expect(flipped("x = a ¦== letter;")).toBe("x = letter == a;");
  });

  it("isn't offered where the flipped line would continue the one above", () => {
    expect(flipped("f()\na ¦=== (b) && g()")).toBeNull();
    expect(flipped("f()\na ¦=== [b] && g()")).toBeNull();
    expect(flipped("f()\na ¦=== <b/> && g()")).toBeNull();
    expect(flipped("f() // g();\na ¦=== (b) && g()")).toBeNull();
    expect(flipped("f(); // !\na ¦=== (b) && g()")).toBe("f(); // !\n(b) === a && g()");
    expect(flipped("f();\na ¦=== (b) && g()")).toBe("f();\n(b) === a && g()");
    expect(flipped("f()\na ¦=== b && g()")).toBe("f()\nb === a && g()");
    expect(flipped("f()\n!a ¦=== b && g()")).toBeNull();
    expect(flipped("f()\nx = a ¦=== (b)")).toBe("f()\nx = (b) === a");
  });

  it("isn't offered where the result would be read as type arguments", () => {
    expect(flipped("f(x ¦> a, y > (b));")).toBeNull();
    expect(flipped("f(x ¦> a, y > b);")).toBe("f(a < x, y > b);");
    expect(flipped("f((x) => x ¦> a, y > (b));")).toBeNull();
    expect(flipped("f(a < x ¦== z, y > (b));")).toBeNull();
    expect(flipped("f(p < q, (a) ¦< b);")).toBeNull();
    expect(flipped("f(p < q, a ¦== r > (s));")).toBeNull();
    expect(flipped("f(p < q, a == b ¦== r);")).toBe("f(p < q, r == (a == b));");
    expect(flipped("f(p < q, a < b ¦< r);")).toBeNull();
    expect(flipped("f(x ¦> a, (y) => y > (b));")).toBeNull();
    expect(flipped("f(x ¦> a, y > /* 1 */ (b));")).toBeNull();
    expect(flipped("f(x ¦> a, y > // 1\n b);")).toBeNull();
    expect(flipped("x = f<T>(a) as T ¦> b;")).toBe("x = b < (f<T>(a) as T);");
    expect(flipped("x = new Map<K, V>(a).size ¦> b;")).toBe("x = b < new Map<K, V>(a).size;");
    expect(flipped("f(g<T>(p), a ¦> b);")).toBe("f(g<T>(p), b < a);");
    expect(flipped("if (x ¦> a) f(y > (b));")).toBe("if (a < x) f(y > (b));");
    expect(flipped("x = f<T>(a) ¦== b;")).toBe("x = b == f<T>(a);");
    expect(flipped("x = b ¦> a && c > (d);")).toBe("x = a < b && c > (d);");
  });

  it("isn't offered when one side uses a variable the other changes", () => {
    expect(flipped("x = (n = f()) ¦> n / 2;")).toBeNull();
    expect(flipped("x = i++ ¦< i;")).toBeNull();
    expect(flipped("x = i ¦< --i;")).toBeNull();
    expect(flipped("x = this.i++ ¦< this.i;")).toBeNull();
    expect(flipped("x = i++ ¦< f({ i });")).toBeNull();
    expect(flipped("x = ([n] = f()) ¦== n;")).toBeNull();
    expect(flipped("x = ({ n } = f()) ¦== n;")).toBeNull();
    expect(flipped('x = delete o.a ¦=== ("a" in o);')).toBeNull();
    expect(flipped("while ((m = f()) ¦!== null) {}")).toBe("while (null !== (m = f())) {}");
    expect(flipped("x = i++ ¦< n;")).toBe("x = n > i++;");
  });

  it("isn't offered where the parser groups the code differently than the language", () => {
    expect(flipped("x = new A ¦> b;")).toBeNull();
    expect(flipped("x = new A ¦> b && c;")).toBeNull();
    expect(flipped("x = <T>a ¦> b;", false)).toBeNull();
    expect(flipped("x = <T>a ¦> b ? c : d;", false)).toBeNull();
    expect(flipped("x = b ¦> <T>a ? c : d;", false)).toBeNull();
    expect(flipped("function* f() { yield a ¦> b; }")).toBeNull();
    expect(flipped("x = new A() ¦> b;")).toBe("x = b < new A();");
  });

  it.each([
    "x = async ¦<T>(a: T) => a;",
    "x = async <T¦>(a: T): Promise<T> => { return a; };",
    "f(async ¦<T, U>(a: T) => a);",
    "f(async <T, U¦>(a: T) => a);",
    "x = async ¦<T = any>(a: T) => a;",
    "x = async <T = any¦>(a: T) => a;",
    'x = f¦<typeof import("a")>();',
    'x = await f<typeof import("a")¦>("b");',
    'x = f¦<typeof import("a").b>(c);',
    'x = f¦<Partial<typeof import("a")>>(c);',
    'x = f<Partial¦<typeof import("a")>>(c);',
    'x = f¦<() => typeof import("a")>(c);',
    'x = f¦<typeof import("a>b")>(c);',
    'x = f<A¦<B>, typeof import("a")>(c);',
    'const { a } = f¦<A<typeof import("a").b>, "c">(d);',
    "const { a: b } = f<\n  A¦<typeof import('a').b>,\n  'c'\n>(d, (e) => e);",
    'const a = f<A¦<typeof import("a").b>, B>(d);',
    'x = [f<A, typeof import("a")¦>(c)];',
    'g(f¦<A, typeof import("a")>(c));',
    'g(f<typeof import("a"), A¦>(c));',
    "x = styled(a)¦<{ b: c }>`d`;",
    "x = <T<A> a={b} c={d}¦>{e}</T>;",
    'x = <T<A | "b"¦> c={d} e="f" />;',
  ])("isn't offered on the angle brackets of %s", (code) => {
    expect(flipped(code)).toBeNull();
  });

  it("is offered next to code with such angle brackets", () => {
    expect(flipped("x = a ¦< b && f<T>(c);")).toBe("x = b > a && f<T>(c);");
    expect(flipped('x = a ¦=== f<typeof import("a")>(c);')).toBe('x = f<typeof import("a")>(c) === a;');
    expect(flipped("f(a ¦< b, async <T>(c: T) => c);")).toBe("f(b > a, async <T>(c: T) => c);");
    expect(flipped('f(a ¦< b, () => { g<typeof import("a")>(c); });')).toBe(
      'f(b > a, () => { g<typeof import("a")>(c); });',
    );
    expect(flipped('x = a ¦< b && f<typeof import("a")>(c);')).toBe('x = b > a && f<typeof import("a")>(c);');
    expect(flipped('x = f<typeof import("a")>(c) && a ¦> b;')).toBe('x = f<typeof import("a")>(c) && b < a;');
    expect(flipped('f(a ¦< b, g<typeof import("a")>(c));')).toBe('f(b > a, g<typeof import("a")>(c));');
    expect(flipped('f(g<typeof import("a")>(c), a ¦> b);')).toBe('f(g<typeof import("a")>(c), b < a);');
    expect(flipped("x = a ¦< b && typeof import.meta.c;")).toBe("x = b > a && typeof import.meta.c;");
    expect(flipped("x = async ¦=== b;")).toBe("x = b === async;");
    expect(flipped("x = a ¦> (b = c);")).toBe("x = (b = c) < a;");
  });

  it("isn't offered on other operators, types, broken code, a selection or in a read-only file", () => {
    expect(flipped("x = a ¦in b;")).toBeNull();
    expect(flipped("x = a ¦+ b;")).toBeNull();
    expect(flipped("x = a < b && c¦;")).toBeNull();
    expect(flipped("let x: Array¦<T>;")).toBeNull();
    expect(flipped("x = a ¦< ;")).toBeNull();
    expect(actionOf(mount("x = a ¦< b¦;"))).toBeUndefined();
    expect(actionOf(mount("x = a ¦< b;", true))).toBeUndefined();
  });

  it("flips what is at the caret when it runs, not when it was offered", () => {
    const view = mount("x = a ¦< b;");
    const action = actionOf(view)!;
    view.dispatch({ changes: { from: 4, insert: "zz." } });
    void action.run();
    expect(view.state.doc.toString()).toBe("x = b > zz.a;");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("");
  });
});
