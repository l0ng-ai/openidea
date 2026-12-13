import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  lspGotos: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));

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
vi.mock("@/editor/lsp/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/availability")>()),
  onLspRefresh: () => () => {},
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
  "  void walk(Calc other) { other.walk(this); super.walk(other); }",
  "  void later() { Runnable r = () -> later(); new Thread() { public void run() { later(); } }; }",
  "  void calls() { fact(3); }",
  "}",
];
const SOURCE = LINES.join("\n");

/** Position of the `nth` `word` on `line`. */
function at(line: number, word: string, nth = 0): Pos {
  let col = -1;
  for (let i = 0; i <= nth; i++) col = LINES[line]!.indexOf(word + "(", col + 1);
  return { line, col };
}
const declared = (line: number, word: string): Location => {
  const { col } = at(line, word);
  return { path: PATH, range: { start: { line, col }, end: { line, col: col + word.length } } };
};

const javaState = () => completedSyntaxState(EditorState.create({ doc: SOURCE, extensions: java() }));

describe("recursive call candidates", () => {
  it("are unqualified, this- and class-qualified calls of the enclosing method's name", () => {
    expect(recursiveCallCandidates(javaState()).map((c) => c.call)).toEqual([
      at(3, "fact"),
      at(5, "depth", 1),
      at(6, "fib", 1),
      at(6, "fib", 2),
      at(7, "sum", 1),
      at(8, "sum", 1),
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
  const icons = () => [...view!.dom.querySelectorAll<HTMLElement>("[data-recursive-call]")];
  const iconLines = () => {
    const lines: number[] = [];
    for (const source of view!.state.facet(iconAreaSource))
      source.markers(view!).between(0, view!.state.doc.length, (from) => {
        lines.push(view!.state.doc.lineAt(from).number - 1);
      });
    return lines;
  };

  // The server's definitions: each call resolves to its own method, except `sum(n, 0)`, the other overload.
  const definitions = (positions: Pos[]): Location[][] =>
    positions.map((p) =>
      p.line === 7
        ? [declared(8, "sum")]
        : [declared(p.line === 3 ? 1 : p.line, LINES[p.line]!.slice(p.col).match(/^\w+/)![0])],
    );

  it("marks each line whose call resolves to the enclosing method, once per line", async () => {
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: definitions(positions),
    }));
    open();
    await vi.waitFor(() => expect(icons()).toHaveLength(4), { timeout: 2000 });
    expect(ipc.lspGotos).toHaveBeenCalledExactlyOnceWith(
      7,
      1,
      "definition",
      recursiveCallCandidates(javaState()).map((c) => c.call),
    );
    expect(iconLines()).toEqual([3, 5, 6, 8]);
    expect(icons().every((el) => el.title === "Recursive call" && el.getAttribute("aria-label") === el.title)).toBe(
      true,
    );
    // No click action, as in IDEA.
    expect(icons().some((el) => el.tagName === "BUTTON")).toBe(false);

    useProject.setState({
      settings: {
        ...settings!,
        editor: { ...settings?.editor, gutterIconsDisabled: ["recursion"] },
      } as typeof settings,
    });
    expect(iconLines()).toEqual([]);
  });

  it("marks a statement over several lines once", async () => {
    const source = ["class A {", "  int f(int n) {", "    return f(n - 1) +", "      f(n - 2);", "  }", "}"].join("\n");
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map(() => [{ path: PATH, range: { start: { line: 1, col: 6 }, end: { line: 1, col: 7 } } }]),
    }));
    open("java", 1, source);
    await vi.waitFor(() => expect(icons()).toHaveLength(1), { timeout: 2000 });
    expect(ipc.lspGotos.mock.calls[0]![3]).toHaveLength(2);
    expect(iconLines()).toEqual([2]);
  });

  it("marks nothing when the server resolves the call elsewhere or not at all", async () => {
    ipc.lspGotos.mockImplementation(async (_r, _d, _k, positions: Pos[]) => ({
      status: "ok",
      data: positions.map((p, i) => (i % 2 ? [] : [{ ...declared(p.line, "x"), path: "/p/Other.java" }])),
    }));
    open();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledOnce(), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(icons()).toHaveLength(0);
  });

  it("asks nothing when the Recursive call icons are turned off", async () => {
    useProject.setState({
      settings: {
        ...settings!,
        editor: { ...settings?.editor, gutterIconsDisabled: ["recursion"] },
      } as typeof settings,
    });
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
