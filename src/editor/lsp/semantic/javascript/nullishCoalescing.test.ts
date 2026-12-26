import { afterEach, describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState, type Extension } from "@codemirror/state";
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
function mount(marked: string, readOnly = false, language: Extension = javascript({ typescript: true, jsx: true })) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.tsx", language: "typescript", uiMode: "typescript", readOnly };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [lspDoc.of(ctx), language],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const USE = "javascript.nullishCoalescing";
const EXPAND = "javascript.expandNullishCoalescing";

const actionsOf = (view: EditorView) =>
  (languageSemantics("typescript")?.intentions?.(view) ?? []).filter((i) => [USE, EXPAND].includes(i.id));

/** The code after the action `id` at `¦`, with the new caret as `¦`, or null when none is offered. */
function rewritten(marked: string, id: string, language?: Extension): string | null {
  const view = mount(marked, false, language);
  const action = actionsOf(view).find((i) => i.id === id);
  if (!action) return null;
  void action.run();
  const { head } = view.state.selection.main;
  return `${view.state.sliceDoc(0, head)}¦${view.state.sliceDoc(head)}`;
}

const use = (marked: string) => rewritten(marked, USE);
const expand = (marked: string) => rewritten(marked, EXPAND);

describe("Use nullish coalescing", () => {
  it.each([
    ["¦x != null ? x : y", "¦x ?? y"],
    ["¦x != undefined ? x : y", "¦x ?? y"],
    ["¦x == null ? y : x", "¦x ?? y"],
    ["¦x == undefined ? y : x", "¦x ?? y"],
    ["¦x !== null && x !== undefined ? x : y", "¦x ?? y"],
    ["¦x !== undefined && x !== null ? x : y", "¦x ?? y"],
    ["¦x === null || x === undefined ? y : x", "¦x ?? y"],
    ["¦x === undefined || x === null ? y : x", "¦x ?? y"],
    ["¦a.b != null ? a.b : y", "¦a.b ?? y"],
    ["¦a[i] != null ? a[i] : y", "¦a[i] ?? y"],
    ["¦this.x != null ? this.x : y", "¦this.x ?? y"],
    ["let v: number = ¦x != null ? x : y", "let v: number = ¦x ?? y"],
    ["(¦x != null) ? x : y", "¦x ?? y"],
    ["(¦x !== null) && (x !== undefined) ? x : y", "¦x ?? y"],
  ])("rewrites %s", (code, expected) => {
    expect(use(code)).toBe(expected);
  });

  it.each([
    ["a different branch", "¦x != null ? x + 1 : y"],
    ["a different reference", "¦x != null ? z : y"],
    ["a single strict null check", "¦x !== null ? x : y"],
    ["a single strict undefined check", "¦x !== undefined ? x : y"],
    ["a single strict null check with the reference returned", "¦x === null ? y : x"],
    ["a single strict undefined check with the reference returned", "¦x === undefined ? y : x"],
    ["a strict check joined by or", "¦x !== null || x !== undefined ? y : x"],
    ["two strict checks of the same value", "¦x !== null && x !== null ? x : y"],
    ["strict checks of different references", "¦x !== null && y !== undefined ? x : y"],
    ["a call", "¦f() != null ? f() : y"],
    ["an await", "¦await f() != null ? await f() : y"],
    ["an assignment", "¦(x = f()) != null ? (x = f()) : y"],
    ["an increment", "¦i++ != null ? i++ : y"],
    ["a comment in the condition", "¦x != null /* c */ ? x : y"],
    ["a comment in a branch", "¦x != null ? /* c */ x : y"],
    ["the caret inside a comment", "x != null /* ¦c */ ? x : y"],
    ["an incomplete conditional", "¦x != null ? x"],
    ["an incomplete else branch", "¦x != null ? x :"],
  ])("isn't offered with %s", (_, code) => {
    expect(use(code)).toBeNull();
  });

  it.each([
    ["a && (¦x != null ? x : y)", "a && (¦x ?? y)"],
    ["(¦x != null ? x : y).foo", "(¦x ?? y).foo"],
    ["f(¦x != null ? x : y)", "f(¦x ?? y)"],
    ["return ¦x != null ? x : y", "return ¦x ?? y"],
    ["const z = ¦x != null ? x : y", "const z = ¦x ?? y"],
    ["z = ¦x != null ? x : y", "z = ¦x ?? y"],
    ["for (let i = ¦x != null ? x : y; ; ) {}", "for (let i = ¦x ?? y; ; ) {}"],
    ["(¦x != null ? x : y) ? 1 : 2", "(¦x ?? y) ? 1 : 2"],
    ["a ?? (¦x != null ? x : y)", "a ?? ¦x ?? y"],
    ["¦x != null ? x : a ? b : c", "¦x ?? (a ? b : c)"],
    ["¦x != null ? x : a && b", "¦x ?? (a && b)"],
    ["¦x != null ? x : a || b", "¦x ?? (a || b)"],
    ["¦x != null ? x : () => 1", "¦x ?? (() => 1)"],
    ["a || (¦x != null ? x : y)", "a || (¦x ?? y)"],
    ["() => ¦x != null ? x : y", "() => ¦x ?? y"],
    ["class C { v = ¦x != null ? x : y }", "class C { v = ¦x ?? y }"],
    ["const el = <A v={¦x != null ? x : y} />", "const el = <A v={¦x ?? y} />"],
  ])("keeps the parentheses for %s", (code, expected) => {
    expect(use(code)).toBe(expected);
  });

  it.each([
    ["the question mark", "x != null ¦? x : y"],
    ["the fallback", "x != null ? x : ¦y"],
    ["the end", "x != null ? x : y¦"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(use(code)).toBe("¦x ?? y");
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("¦x != null ? x : y", true))).toEqual([]);
    expect(actionsOf(mount("x != null ¦? x : y¦"))).toEqual([]);
    expect(actionsOf(mount("x != null ? x : y¦")).map((a) => a.label)).toEqual(["Use nullish coalescing"]);
  });
});

describe("Expand nullish coalescing", () => {
  it.each([
    ["¦a ?? b", "¦a != null ? a : b"],
    ["¦a.b ?? c", "¦a.b != null ? a.b : c"],
    ["const v = ¦a ?? b", "const v = ¦a != null ? a : b"],
    ["let v: number = ¦a ?? b", "let v: number = ¦a != null ? a : b"],
    ["f(¦a ?? b)", "f(¦a != null ? a : b)"],
    ["(¦a ?? b).c", "(¦a != null ? a : b).c"],
    ["x + (¦a ?? b)", "x + (¦a != null ? a : b)"],
    ["(¦a ?? b) ? c : d", "(¦a != null ? a : b) ? c : d"],
    ["¦a ?? b ? c : d", "¦(a != null ? a : b) ? c : d"],
    ["return ¦a ?? b", "return ¦a != null ? a : b"],
    ["z = ¦a ?? b", "z = ¦a != null ? a : b"],
    ["() => ¦a ?? b", "() => ¦a != null ? a : b"],
    ["[¦a ?? b]", "[¦a != null ? a : b]"],
    ["({ v: ¦a ?? b })", "({ v: ¦a != null ? a : b })"],
    ["class C { v = ¦a ?? b }", "class C { v = ¦a != null ? a : b }"],
    ["a ? ¦b ?? c : d", "a ? ¦b != null ? b : c : d"],
    ["a ? b : ¦c ?? d", "a ? b : ¦c != null ? c : d"],
    ["`${¦a ?? b}`", "`${¦(a != null ? a : b)}`"],
    ["const el = <A v={¦a ?? b} />", "const el = <A v={¦a != null ? a : b} />"],
    ["x | y ¦?? z", "¦(x | y) != null ? (x | y) : z"],
  ])("rewrites %s", (code, expected) => {
    expect(expand(code)).toBe(expected);
  });

  it.each([
    ["a nested ?? on the right", "a ?? b ?? ¦c", "¦(a ?? b) != null ? (a ?? b) : c"],
    ["a nested ?? on the left", "a ?? ¦b ?? c", "¦(a != null ? a : b) ?? c"],
  ])("keeps the precedence of %s", (_, code, expected) => {
    expect(expand(code)).toBe(expected);
  });

  it.each([
    ["a call", "¦f() ?? b"],
    ["a method call", "¦a.b() ?? c"],
    ["an await", "await ¦a ?? b"],
    ["a constructor call", "¦new A() ?? b"],
    ["an assignment", "¦(a = b) ?? c"],
    ["an increment", "¦i++ ?? c"],
    ["a comment after the operator", "¦a ?? /* c */ b"],
    ["a comment before the operator", "¦a /* c */ ?? b"],
    ["the caret inside a comment", "a ?? /* ¦c */ b"],
    ["an incomplete expression", "¦a ??"],
    ["a misread new expression", "new ¦A ?? b"],
  ])("isn't offered with %s", (_, code) => {
    expect(expand(code)).toBeNull();
  });

  it.each([
    ["the start", "¦a ?? b"],
    ["the operator", "a ¦?? b"],
    ["the right side", "a ?? ¦b"],
    ["the end", "a ?? b¦"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(expand(code)).toBe("¦a != null ? a : b");
  });

  it("needs an editable file and an empty selection", () => {
    expect(actionsOf(mount("¦a ?? b", true))).toEqual([]);
    expect(actionsOf(mount("a ¦?? b¦"))).toEqual([]);
    expect(actionsOf(mount("a ?? b¦")).map((a) => a.label)).toEqual(["Expand nullish coalescing"]);
  });
});

it("registers both actions with their catalog labels", () => {
  expect(actionsOf(mount("¦x != null ? x : y")).map(({ id, label }) => [id, label])).toEqual([
    [USE, "Use nullish coalescing"],
  ]);
  expect(actionsOf(mount("¦a ?? b")).map(({ id, label }) => [id, label])).toEqual([
    [EXPAND, "Expand nullish coalescing"],
  ]);
});
