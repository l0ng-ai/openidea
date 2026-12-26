import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  lspGotos: vi.fn(),
  docOutline: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));
const refresh = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
const ide = vi.hoisted(() => ({ listeners: new Map<string, (e: unknown) => void>() }));
const sync = vi.hoisted(() => ({ whenAllSynced: vi.fn(() => Promise.resolve()) }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  nextRequestId: () => 7,
  onIdeEvent: (kind: string, fn: (e: unknown) => void) => {
    ide.listeners.set(kind, fn);
    return () => {};
  },
  commands: ipc,
}));
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  isLibrarySource: () => false,
  whenAllSynced: sync.whenAllSynced,
}));
vi.mock("@/editor/lsp/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/files")>()),
  withDocument: (_path: string, fn: (doc: number) => Promise<unknown>) => fn(9),
}));
vi.mock("@/editor/lsp/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/availability")>()),
  onLspRefresh: (kind: string, fn: () => void) => refresh.listeners.set(kind, fn),
  onServerSettled: () => () => {},
}));

import { java } from "@codemirror/lang-java";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, forceParsing, syntaxTree } from "@codemirror/language";
import { _emitEditorEvent, viewShown } from "@/editor/api";
import { iconAreaExtension, iconAreaSource } from "@/editor/core/cm/iconArea";
import { clearBackoffs } from "@/editor/lsp/availability";
import { foregroundStarted } from "@/editor/lsp/foreground";
import type { Location, Pos } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { recursionGutter, recursiveCallCandidates } from "./recursionGutter";

const PATH = "/p/Calc.java";
const LINES = [
  "class Calc {",
  "  static int fact(int n) {",
  "    if (n < 2) return 1;",
  "    return n * fact(n - 1);",
  "  }",
  "  int depth(Node n) { return n == null ? 0 : 1 + this.depth(n.next); }",
  "  static long fib(int n) { return n < 2 ? n : Calc.fib(n - 1) + Calc.fib(n - 2); }",
  "  int sum(int n) { return sum(n, 0); }",
  "  int sum(int n, int acc) { return n == 0 ? acc : sum(n - 1, acc + n); }",
  "  void walk(Calc other) { other.walk(this); super.walk(other); Calc.super.walk(other); }",
  "  void later() { Runnable r = () -> later(); new Thread() { public void run() { later(); } }; }",
  "  void calls() { fact(3); }",
  "  static int local() { record B() { static int v = local(); } enum E { X; int v = local(); } interface I { int v = local(); } return 1; }",
  "  void inner() { Calc.this.inner(); }",
  "  void shadow(Calc Calc) { Calc.shadow(null); }",
  "  static void sub() { Sub.sub(); }",
  "}",
];
const SOURCE = LINES.join("\n");

/** Position of the `nth` `text` on `line`, plus `shift` columns. */
function find(line: number, text: string, nth = 0, shift = 0): Pos {
  let col = -1;
  for (let i = 0; i <= nth; i++) col = LINES[line]!.indexOf(text, col + 1);
  return { line, col: col + shift };
}
const call = (line: number, name: string, nth = 0) => find(line, name + "(", nth);
const loc = (pos: Pos, path = PATH): Location => ({ path, range: { start: pos, end: { ...pos, col: pos.col + 1 } } });

// The server's definitions of the calls and their qualifiers.
const DEFINITIONS = new Map<string, Location>(
  [
    [call(3, "fact"), loc(call(1, "fact"))],
    [call(5, "depth", 1), loc(call(5, "depth"))],
    [call(6, "fib", 1), loc(call(6, "fib"))],
    [call(6, "fib", 2), loc(call(6, "fib"))],
    [find(6, "Calc.fib"), loc(find(0, "Calc"))],
    [find(6, "Calc.fib", 1), loc(find(0, "Calc"))],
    [call(7, "sum", 1), loc(call(8, "sum"))], // the other overload
    [call(8, "sum", 1), loc(call(8, "sum"))],
    [call(9, "walk", 1), loc(call(9, "walk"))],
    [find(9, "other.walk"), loc(find(9, "other"))], // a parameter
    [call(13, "inner", 1), loc(call(13, "inner"))],
    [call(14, "shadow", 1), loc(call(14, "shadow"))],
    [find(14, "Calc.shadow"), loc(find(14, "Calc Calc", 0, 5))], // the parameter named like the class
    [call(15, "sub", 1), loc(call(15, "sub"))],
    [find(15, "Sub.sub"), loc({ line: 0, col: 6 }, "/p/Sub.java")], // a subclass in another file
  ].map(([p, l]) => [`${(p as Pos).line}:${(p as Pos).col}`, l as Location]),
);

const answerDefinitions = async (_r: number, _d: number, _k: string, positions: Pos[]) => ({
  status: "ok",
  data: positions.map((p) => {
    const l = DEFINITIONS.get(`${p.line}:${p.col}`);
    return l ? [l] : [];
  }),
});
const SUB_OUTLINE = [
  {
    name: "Sub",
    kind: "class",
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 30 } },
    selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 9 } },
    children: [],
  },
];

const javaState = () => completedSyntaxState(EditorState.create({ doc: SOURCE, extensions: java() }));

describe("recursive call candidates", () => {
  it("ignores bound and unbound method references and calls inside lambdas", () => {
    const doc = [
      "class A {",
      "  void f() {",
      "    Runnable r = this::f;",
      "    java.util.function.Consumer<A> c = A::f;",
      "    Runnable l = () -> { this.f(); };",
      "    this.f();",
      "  }",
      "}",
    ].join("\n");
    const state = completedSyntaxState(EditorState.create({ doc, extensions: java() }));
    expect(recursiveCallCandidates(state).map((c) => c.call)).toEqual([{ line: 5, col: 9 }]);
  });

  it("are calls of the enclosing method's name outside lambdas and nested types, not on super", () => {
    expect(recursiveCallCandidates(javaState()).map((c) => [c.call, c.qualifier])).toEqual([
      [call(3, "fact"), null],
      [call(5, "depth", 1), null],
      [call(6, "fib", 1), find(6, "Calc.fib")],
      [call(6, "fib", 2), find(6, "Calc.fib", 1)],
      [call(7, "sum", 1), null],
      [call(8, "sum", 1), null],
      [call(9, "walk", 1), find(9, "other.walk")],
      [call(13, "inner", 1), null],
      [call(14, "shadow", 1), find(14, "Calc.shadow")],
      [call(15, "sub", 1), find(15, "Sub.sub")],
    ]);
  });
});

describe("recursion gutter", () => {
  let view: EditorView | null = null;
  const { settings } = useProject.getState();
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.clearAllMocks();
    clearBackoffs();
    useProject.setState({ settings });
  });

  function open(language = "java", doc = 1, source = SOURCE, parsed = true) {
    const ctx = { doc, path: PATH, language, virtual: false } as Parameters<typeof recursionGutter>[0];
    const state = EditorState.create({
      doc: source,
      extensions: [java(), codeFolding(), recursionGutter(ctx), iconAreaExtension],
    });
    view = new EditorView({ state: parsed ? completedSyntaxState(state) : state, parent: document.body });
  }
  const setEditor = (editor: Record<string, unknown>) =>
    useProject.setState({
      settings: { ...settings!, editor: { ...settings?.editor, ...editor } } as typeof settings,
    });
  const icons = () => [...view!.dom.querySelectorAll<HTMLElement>("[data-recursive-call]")];
  const iconLines = () => {
    const lines: number[] = [];
    for (const source of view!.state.facet(iconAreaSource))
      source.markers(view!).between(0, view!.state.doc.length, (from) => {
        lines.push(view!.state.doc.lineAt(from).number - 1);
      });
    return lines;
  };
  const showAll = async () => {
    ipc.lspGotos.mockImplementation(answerDefinitions);
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open();
    await vi.waitFor(() => expect(icons()).toHaveLength(6), { timeout: 2000 });
  };

  it("marks calls that resolve to the enclosing method and are qualified by nothing, this or a class", async () => {
    await showAll();
    const candidates = recursiveCallCandidates(javaState());
    expect(ipc.lspGotos).toHaveBeenCalledExactlyOnceWith(7, 1, "definition", [
      ...candidates.map((c) => c.call),
      ...candidates.flatMap((c) => (c.qualifier ? [c.qualifier] : [])),
    ]);
    // Not the other overload (7), a parameter's call (9) or a parameter named like the class (14).
    expect(iconLines()).toEqual([3, 5, 6, 8, 13, 15]);
    expect(ipc.docOutline).toHaveBeenCalledExactlyOnceWith(9);
    expect(icons().every((el) => el.title === "Recursive call" && el.getAttribute("aria-label") === el.title)).toBe(
      true,
    );
    // No click action, as in IDEA.
    expect(icons().some((el) => el.tagName === "BUTTON")).toBe(false);

    setEditor({ gutterIconsDisabled: ["recursion"] });
    expect(iconLines()).toEqual([]);
  });

  it("asks the server once per text and server state", async () => {
    await showAll();
    setEditor({ tabSize: 7 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).toHaveBeenCalledOnce();
    expect(iconLines()).toEqual([3, 5, 6, 8, 13, 15]);

    refresh.listeners.get("inheritance")!();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2), { timeout: 2000 });
    view!.dispatch({ changes: { from: 0, insert: "// edited\n" } });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(3), { timeout: 2000 });
  });

  it("does not treat an ambiguous overload as a resolved recursive call", async () => {
    const source = ["class A {", "  void f(String s) { f(null); f(s); }", "  void f(Integer i) { f(null); }", "}"].join(
      "\n",
    );
    const str = loc({ line: 1, col: 7 });
    const num = loc({ line: 2, col: 7 });
    ipc.lspGotos.mockResolvedValue({ status: "ok", data: [[str, num], [str], [str, num]] });
    open("java", 1, source);
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect(iconLines()).toEqual([1]);
  });

  it("requires a class qualifier to resolve consistently", async () => {
    const source = ["class A {", "  void f(A other) { other.f(this); }", "}"].join("\n");
    const method = loc({ line: 1, col: 7 });
    const type = loc({ line: 0, col: 6 });
    const parameter = loc({ line: 1, col: 11 });
    ipc.lspGotos.mockResolvedValue({ status: "ok", data: [[method], [type, parameter]] });
    open("java", 1, source);
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect(iconLines()).toEqual([]);
  });

  it("places only visible statements and reuses answers when scrolling back", async () => {
    const source = ["class A {", "  void f() {", "    f();", "    f();", "  }", "}"].join("\n");
    const target = loc({ line: 1, col: 7 });
    ipc.lspGotos.mockResolvedValue({ status: "ok", data: [[target]] });
    open("java", 1, source);
    const line = (n: number) => view!.state.doc.line(n + 1);
    const ranges = vi.spyOn(view!, "visibleRanges", "get").mockReturnValue([line(2)]);
    await vi.waitFor(() => expect(iconLines()).toEqual([2]), { timeout: 2000 });
    ranges.mockReturnValue([line(3)]);
    setEditor({ tabSize: 7 });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(iconLines()).toEqual([3]);
    ranges.mockReturnValue([line(2)]);
    setEditor({ tabSize: 8 });
    await vi.waitFor(() => expect(iconLines()).toEqual([2]), { timeout: 2000 });
    expect(ipc.lspGotos).toHaveBeenCalledTimes(2);
  });

  it("marks a statement over several lines once", async () => {
    const source = ["class A {", "  int f(int n) {", "    return f(n - 1) +", "      f(n - 2);", "  }", "}"].join("\n");
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 6 })]),
    }));
    open("java", 1, source);
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
    expect(ipc.lspGotos.mock.calls[0]![3]).toHaveLength(2);
    expect(iconLines()).toEqual([2]);
  });

  it("marks a for loop's initialization, condition and update apart, as IDEA's statements", async () => {
    const source = [
      "class A {",
      "  static int f(int n) {",
      "    int i;",
      "    for (i = f(n - 1);",
      "         i < f(n - 2);",
      "         i += f(n - 3)) {}",
      "    return i;",
      "  }",
      "}",
    ].join("\n");
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 13 })]),
    }));
    open("java", 1, source);
    await vi.waitFor(() => expect(icons()).toHaveLength(3), { timeout: 2000 });
    expect(iconLines()).toEqual([3, 4, 5]);
  });

  /** A Java class whose method `f` calls `Sub.f()` on each of `count` lines. */
  const subCalls = (count: number) =>
    ["class A {", "  static void f() {", ...Array.from({ length: count }, () => "    Sub.f();"), "  }", "}"].join("\n");
  /** Each call resolves to `f` (line 1), each qualifier to `Sub` in another file. */
  const subDefinitions = async (_r: number, _d: number, _k: string, positions: Pos[]) => ({
    status: "ok",
    data: positions.map((p) => [p.col === 4 ? loc({ line: 0, col: 6 }, "/p/Sub.java") : loc({ line: 1, col: 14 })]),
  });

  it("keeps no answer from a pass a navigation cancelled", async () => {
    let release: (value: unknown) => void = () => {};
    ipc.lspGotos.mockImplementation(subDefinitions);
    ipc.docOutline.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open("java", 1, subCalls(1));
    await vi.waitFor(() => expect(ipc.docOutline).toHaveBeenCalledOnce(), { timeout: 2000 });
    // Go to Declaration cancels the pass waiting for Sub's outline; the next pass answers first.
    foregroundStarted()();
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
    release({ status: "ok", data: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    setEditor({ tabSize: 7 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(icons()).toHaveLength(1);
    expect(ipc.lspGotos).toHaveBeenCalledTimes(2);
  });

  it("asks again when another Java file changes", async () => {
    await showAll();
    _emitEditorEvent({ type: "docChanged", doc: 2, path: "/p/Sub.java", baseVersion: 0, version: 1, changes: [] });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2), { timeout: 2000 });
    ide.listeners.get("fsChanged")!({ created: ["/p/Other.java"], modified: [], removed: [] });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(3), { timeout: 2000 });
    ide.listeners.get("fsChanged")!({ created: ["/p/target/classes/A.class"], modified: [], removed: [] });
    _emitEditorEvent({ type: "docSaved", doc: 1, path: PATH });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).toHaveBeenCalledTimes(3);
  });

  it("asks nothing when only its own file is saved", async () => {
    await showAll();
    ide.listeners.get("fsChanged")!({ created: [], modified: [PATH], removed: [] });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).toHaveBeenCalledOnce();
    ide.listeners.get("fsChanged")!({ created: [], modified: [PATH, "/p/Sub.java"], removed: [] });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it("asks again when saved after the server withdrew its answer", async () => {
    ipc.lspGotos.mockResolvedValueOnce({ status: "error", error: { kind: "cancelled", message: "" } });
    ipc.lspGotos.mockImplementation(answerDefinitions);
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    ide.listeners.get("fsChanged")!({ created: [], modified: [PATH], removed: [] });
    await vi.waitFor(() => expect(icons()).toHaveLength(6), { timeout: 2000 });
  });

  it("asks nothing for calls in a fold, and reads one outline per file and pass", async () => {
    // A.f calls Sub.f() twice; B.f, folded, three times.
    const source = subCalls(2) + "\nclass B {\n  static void f() {\n    Sub.f();\n    Sub.f();\n    Sub.f();\n  }\n}";
    ipc.lspGotos.mockImplementation(subDefinitions);
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open("java", 1, source);
    const doc = view!.state.doc;
    view!.dispatch({ effects: foldEffect.of({ from: doc.line(8).to, to: doc.line(12).from }) });
    await vi.waitFor(() => expect(icons()).toHaveLength(2), { timeout: 2000 });
    // Only A's two calls and their qualifiers.
    expect(ipc.lspGotos.mock.calls[0]![3]).toHaveLength(4);
    expect(ipc.docOutline).toHaveBeenCalledOnce();
  });

  it("marks a statement at its call in view after the first one is folded", async () => {
    const pad = Array.from({ length: 6 }, () => "        + 0");
    const source = [
      "class A {",
      "  int f(int n) {",
      "    return (",
      "      f(n - 1)",
      ...pad,
      "    ) +",
      "      f(n - 2);",
      "  }",
      "}",
    ];
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 6 })]),
    }));
    open("java", 1, source.join("\n"));
    await vi.waitFor(() => expect(iconLines()).toEqual([3]), { timeout: 2000 });
    const doc = view!.state.doc;
    view!.dispatch({ effects: foldEffect.of({ from: doc.line(3).to, to: doc.line(11).from }) });
    await vi.waitFor(() => expect(iconLines()).toEqual([11]), { timeout: 2000 });
  });

  it("asks at most 60 positions per request", async () => {
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 13 })]),
    }));
    const calls = Array.from({ length: 14 }, () => "    f(n); f(n); f(n); f(n); f(n);");
    const source = ["class A {", "  static int f(int n) {", ...calls, "    return 0;", "  }", "}"];
    open("java", 1, source.join("\n"));
    await vi.waitFor(() => expect(icons()).toHaveLength(14), { timeout: 2000 });
    expect(ipc.lspGotos.mock.calls.map((c) => (c[3] as Pos[]).length)).toEqual([60, 10]);
  });

  it("leaves the document alone for a while after the server answers unavailable", async () => {
    ipc.lspGotos.mockResolvedValue({ status: "error", error: { kind: "unavailable", message: "No language server" } });
    open();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    setEditor({ tabSize: 7 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).toHaveBeenCalledOnce();
  });

  it("clears its icons on an edit while the server is left alone for another view of the document", async () => {
    await showAll();
    const ctx = { doc: 1, path: PATH, language: "java", virtual: false } as Parameters<typeof recursionGutter>[0];
    const other = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc: SOURCE,
          extensions: [java(), codeFolding(), recursionGutter(ctx), iconAreaExtension],
        }),
      ),
      parent: document.body,
    });
    const otherIcons = () => other.dom.querySelectorAll("[data-recursive-call]");
    try {
      await vi.waitFor(() => expect(otherIcons()).toHaveLength(6), { timeout: 2000 });
      ipc.lspGotos.mockResolvedValue({
        status: "error",
        error: { kind: "unavailable", message: "No language server" },
      });
      view!.dispatch({ changes: { from: 0, insert: "// edited\n" } });
      await vi.waitFor(() => expect(icons()).toHaveLength(0), { timeout: 2000 });
      const asked = ipc.lspGotos.mock.calls.length;
      other.dispatch({ changes: { from: 0, insert: "// edited\n" } });
      await vi.waitFor(() => expect(otherIcons()).toHaveLength(0), { timeout: 2000 });
      expect(ipc.lspGotos).toHaveBeenCalledTimes(asked);
    } finally {
      other.destroy();
    }
  });

  it("reads the outline for a class the parser has not reached", async () => {
    const filler = Array.from({ length: 6000 }, (_, i) => `  void m${i}() { int x = ${i}; }`);
    const source = ["class A {", "  static void f() { Sub.f(); }", ...filler, "}", "class Sub extends A {}"].join("\n");
    const subLine = filler.length + 3;
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map((p) => [p.col === 20 ? loc({ line: subLine, col: 6 }) : loc({ line: 1, col: 14 })]),
    }));
    // This document's outline has Sub where the parser has not reached.
    const range = { start: { line: subLine, col: 0 }, end: { line: subLine, col: 22 } };
    const selection_range = { start: { line: subLine, col: 6 }, end: { line: subLine, col: 9 } };
    ipc.docOutline.mockResolvedValue({
      status: "ok",
      data: [{ name: "Sub", kind: "class", range, selection_range, children: [] }],
    });
    open("java", 1, source, false);
    expect(syntaxTree(view!.state).length).toBeLessThan(view!.state.doc.length);
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 3000 });
  });

  it("stops asking in a tab switched away from, and resumes once shown again", async () => {
    let release: (value: unknown) => void = () => {};
    const calls = Array.from({ length: 26 }, () => "    f(n); f(n); f(n); f(n); f(n);");
    ipc.lspGotos.mockImplementationOnce(
      (_r, _d, _k, positions: Pos[]) =>
        new Promise(
          (resolve) =>
            (release = () => resolve({ status: "ok", data: positions.map(() => [loc({ line: 1, col: 13 })]) })),
        ),
    );
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 13 })]),
    }));
    open("java", 1, ["class A {", "  static int f(int n) {", ...calls, "    return 0;", "  }", "}"].join("\n"));
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    const parent = view!.dom.parentElement!;
    view!.dom.remove();
    release(undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ipc.lspGotos).toHaveBeenCalledOnce();
    parent.appendChild(view!.dom);
    view!.dispatch({ effects: viewShown.of(null) });
    await vi.waitFor(() => expect(icons()).toHaveLength(26), { timeout: 3000 });
    // Nothing was asked while hidden; the answer that came back then was not kept.
    expect(ipc.lspGotos.mock.calls.slice(1).map((c) => (c[3] as Pos[]).length)).toEqual([60, 60, 10]);
  });

  it("asks nothing for a tab switched away from while its edits sync, and asks once it is shown again", async () => {
    let resume!: () => void;
    sync.whenAllSynced.mockImplementationOnce(() => new Promise<void>((resolve) => (resume = resolve)));
    ipc.lspGotos.mockImplementation(answerDefinitions);
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open();
    await vi.waitFor(() => expect(sync.whenAllSynced).toHaveBeenCalled(), { timeout: 2000 });
    const parent = view!.dom.parentElement!;
    view!.dom.remove();
    resume();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ipc.lspGotos).not.toHaveBeenCalled();
    parent.appendChild(view!.dom);
    view!.dispatch({ effects: viewShown.of(null) });
    await vi.waitFor(() => expect(icons()).toHaveLength(6), { timeout: 2000 });
  });

  it("asks again for calls the server answered no definition for", async () => {
    ipc.lspGotos.mockImplementationOnce(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => []),
    }));
    ipc.lspGotos.mockImplementation(answerDefinitions);
    ipc.docOutline.mockResolvedValue({ status: "ok", data: SUB_OUTLINE });
    open();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    setEditor({ tabSize: 7 });
    await vi.waitFor(() => expect(icons()).toHaveLength(6), { timeout: 2000 });
  });

  it("asks again when its tab is shown before a pass that stopped while hidden ends", async () => {
    const line = "  static int f() { B.f(); C.f(); return 0; }";
    const at = (s: string, shift = 0) => ({ line: 1, col: line.indexOf(s) + shift });
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map((p) =>
        p.col === at("B.f").col
          ? [loc({ line: 0, col: 6 }, "/p/B.java")]
          : p.col === at("C.f").col
            ? [loc({ line: 0, col: 6 }, "/p/C.java")]
            : [loc(at("f()"))],
      ),
    }));
    const outline = [
      {
        name: "X",
        kind: "class",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 20 } },
        selection_range: { start: { line: 0, col: 6 }, end: { line: 0, col: 7 } },
        children: [],
      },
    ];
    let resumeB!: () => void;
    let answerC!: (v: unknown) => void;
    sync.whenAllSynced
      .mockImplementationOnce(() => Promise.resolve())
      .mockImplementationOnce(() => new Promise<void>((resolve) => (resumeB = resolve)));
    ipc.docOutline.mockImplementationOnce(() => new Promise((resolve) => (answerC = resolve)));
    ipc.docOutline.mockResolvedValue({ status: "ok", data: outline });
    open("java", 1, ["class A {", line, "}"].join("\n"));
    await vi.waitFor(() => expect(ipc.docOutline).toHaveBeenCalledOnce(), { timeout: 2000 });
    const parent = view!.dom.parentElement!;
    view!.dom.remove();
    // B's outline is asked while hidden: the pass stops asking.
    resumeB();
    await new Promise((resolve) => setTimeout(resolve, 20));
    parent.appendChild(view!.dom);
    view!.dispatch({ effects: viewShown.of(null) });
    answerC({ status: "ok", data: outline });
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
  });

  it("drops a call the parser reads as an anonymous class's argument once it reaches the class body", async () => {
    const pad = Array.from({ length: 20000 }, () => "      // pad");
    const source = ["class A {", "  int f() {", "    new B(f(),", ...pad, "      1) {};", "    return 0;", "  }", "}"];
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 6 })]),
    }));
    open("java", 1, source.join("\n"), false);
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
    forceParsing(view!, view!.state.doc.length, 10000);
    expect(syntaxTree(view!.state).length).toBe(view!.state.doc.length);
    await vi.waitFor(() => expect(icons()).toHaveLength(0), { timeout: 2000 });
  });

  it("marks no call among an anonymous class's constructor arguments, as IDEA", async () => {
    const source = ["class A {", "  int f() {", "    new B(f()) {};", "    new B(f());", "    return 0;", "  }", "}"];
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [loc({ line: 1, col: 6 })]),
    }));
    open("java", 1, source.join("\n"));
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
    expect(iconLines()).toEqual([3]);
  });

  it("asks again after a backend patch or a workspace edit, not for build output", async () => {
    await showAll();
    ide.listeners.get("docPatched")!({ doc: 2, baseVersion: 0, version: 1, changes: [] });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2), { timeout: 2000 });
    ide.listeners.get("workspaceEditApplied")!({});
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(3), { timeout: 2000 });
    ide.listeners.get("docPatched")!({ doc: 1, baseVersion: 0, version: 1, changes: [] });
    ide.listeners.get("fsChanged")!({ created: ["/p/build/tmp/X.java"], modified: [], removed: [] });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).toHaveBeenCalledTimes(3);
  });

  it("marks nothing when the server resolves the call elsewhere or not at all", async () => {
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map((p, i) => (i % 2 ? [] : [loc(p, "/p/Other.java")])),
    }));
    open();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(icons()).toHaveLength(0);
  });

  it("asks nothing when the Recursive call icons are turned off", async () => {
    setEditor({ gutterIconsDisabled: ["recursion"] });
    open();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ipc.lspGotos).not.toHaveBeenCalled();
  });

  it("asks nothing for a method that never calls its own name", async () => {
    open("java", 1, "class A { void f() { g(); } void g() {} }");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ipc.lspGotos).not.toHaveBeenCalled();
  });

  it.each([
    ["kotlin", 1],
    ["java", -1],
  ])("asks nothing for %s documents with id %i", async (language, doc) => {
    open(language, doc);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ipc.lspGotos).not.toHaveBeenCalled();
  });
});
