import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  lspGotos: vi.fn(),
  docOutline: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));
const refresh = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  nextRequestId: () => 7,
  onIdeEvent: () => () => {},
  commands: ipc,
}));
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  isLibrarySource: () => false,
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
import { iconAreaExtension, iconAreaSource } from "@/editor/core/cm/iconArea";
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
    useProject.setState({ settings });
  });

  function open(language = "java", doc = 1, source = SOURCE) {
    const ctx = { doc, path: PATH, language, virtual: false } as Parameters<typeof recursionGutter>[0];
    view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({ doc: source, extensions: [java(), recursionGutter(ctx), iconAreaExtension] }),
      ),
      parent: document.body,
    });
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
