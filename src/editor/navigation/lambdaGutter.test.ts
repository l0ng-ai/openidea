import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  lspGotos: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));
const nav = vi.hoisted(() => ({ openTargets: vi.fn(async (..._args: unknown[]) => {}) }));
const files = vi.hoisted(() => ({ readManyFileLines: vi.fn() }));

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
  readManyFileLines: files.readManyFileLines,
}));
vi.mock("@/editor/lsp/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/availability")>()),
  onLspRefresh: () => () => {},
  onServerSettled: () => () => {},
}));
vi.mock("./implementationGutter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./implementationGutter")>()),
  openTargets: nav.openTargets,
}));

import { java } from "@codemirror/lang-java";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { gutterIconGroupOn } from "@/platform/editorSettings";
import { iconAreaExtension, iconAreaSource } from "@/editor/core/cm/iconArea";
import { clearBackoffs } from "@/editor/lsp/availability";
import type { Location, Pos } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { lambdaArrows, lambdaGutter } from "./lambdaGutter";

const PATH = "/p/A.java";
const RUNNABLE = "/jdk/java/lang/Runnable.java";
const LINES = [
  "class A {",
  "  void f() {",
  "    Runnable r = () -> {};",
  "    Op o = x->x;",
  "    Runnable u = () -> {}; Runnable v = () -> {};",
  "    Unknown w = y -> y;",
  "  }",
  "  interface Op {",
  "    int apply(int x);",
  "  }",
  "}",
];
const SOURCE = LINES.join("\n");
const at = (line: number, text: string, nth = 0): Pos => {
  let col = -1;
  for (let i = 0; i <= nth; i++) col = LINES[line]!.indexOf(text, col + 1);
  return { line, col };
};
const arrow = (line: number, nth = 0): Pos => {
  const p = at(line, "->", nth);
  return { line, col: p.col + 1 };
};
const loc = (path: string, line: number, col: number): Location => ({
  path,
  range: { start: { line, col }, end: { line, col: col + 1 } },
});
const RUN = loc(RUNNABLE, 1, 18);
const APPLY = loc(PATH, 8, 8);

/** The server names the interface method of every lambda but the one with an unresolved type. */
const answer = async (_r: number, _d: number, _k: string, positions: Pos[]) => ({
  status: "ok",
  data: positions.map((p) => (p.line === 3 ? [APPLY] : p.line === 5 ? [] : [RUN])),
});

describe("lambda arrows", () => {
  const arrowsIn = (body: string[]) => {
    const doc = ["class A {", "  Object f(int i) {", ...body, "  }", "}"].join("\n");
    return lambdaArrows(completedSyntaxState(EditorState.create({ doc, extensions: java() })));
  };
  /** One unit into each `->` the line's text marks with `@` (dropped from the line). */
  const marked = (lines: string[]) => {
    const want: Pos[] = [];
    const body = lines.map((text, i) => {
      let out = "";
      for (const part of text.split("@")) {
        if (out || text.startsWith("@")) want.push({ line: i + 2, col: out.length + 1 });
        out += part;
      }
      return out;
    });
    // `split` yields one part more than there are marks.
    return {
      body,
      want: want.slice(
        0,
        lines.reduce((n, l) => n + l.split("@").length - 1, 0),
      ),
    };
  };

  it("are one unit into each lambda's arrow, past comments", () => {
    const { body, want } = marked([
      "    Op o = x@->x; F g = (a, b) @-> {}; R r = (int y) /* -> */ @-> y;",
      '    String s = "\u{1D4B3}"; Op p = z @-> z;',
      '    use("case", x @-> x); /* case */ Op q = y @-> y;',
      "    switch (i) { case 1: use(x @-> x); break; }",
      "    switch (i) { case 1 -> list.forEach(e @-> use(e)); default -> {} }",
      "    Op n = x @-> y @-> y; Op c = (Op) x @-> x; Op t = b ? x @-> x : y @-> y;",
      "    return () @-> {};",
      "    ((Runnable) () @-> {}).run(); int n = ((IntSupplier) () @-> 1).getAsInt();",
    ]);
    expect(arrowsIn(body)).toEqual(want);
  });

  it("are those whose arrow is in the range asked about", () => {
    const doc = ["class A {", "  Op o = x -> {", "    list.forEach(e -> use(e));", "  };", "}"].join("\n");
    const state = completedSyntaxState(EditorState.create({ doc, extensions: java() }));
    const line = state.doc.line(3);
    expect(lambdaArrows(state, line.from, line.to)).toEqual([{ line: 2, col: line.text.indexOf("->") + 1 }]);
  });

  it("are never a switch rule's", () => {
    const labels = [
      "case A",
      "case A, B",
      "default",
      'case "s"',
      "case 1",
      "case null, default",
      "case Foo f",
      "case Foo f when f.ok()",
      "case Point(int x, int y)",
      "case Point(var x, var y) when x > y",
    ];
    const bodies = [
      "x -> x + 1;",
      "(y) -> y;",
      "() -> {};",
      "(int a, int b) -> a;",
      "(Op) x -> x;",
      "run();",
      "1;",
      "{}",
    ];
    const places = ["    SW", "    Object v = SW;", "    v = SW;", "    return SW;", "    use(SW);", "    use(1, SW);"];
    let checked = 0;
    for (const place of places)
      for (const label of labels)
        for (const body of bodies) {
          const head = place.slice(0, place.indexOf("SW")) + "switch (i) { ";
          const line = head + `${label} -> ${body} default -> 0; }` + place.slice(place.indexOf("SW") + 2);
          const rules = [head.length + label.length + 1, line.indexOf("default -> 0") + "default ".length];
          const asked = arrowsIn([line]).map((p) => p.col - 1);
          for (const rule of rules) expect(asked, line).not.toContain(rule);
          checked++;
        }
    expect(checked).toBe(480);
  });
});

describe("lambda gutter setting", () => {
  it("is off unless turned on, whatever else was turned off", () => {
    const prefs = { showGutterIcons: true, gutterIconsDisabled: ["colors"] };
    expect(gutterIconGroupOn(prefs, "lambda")).toBe(false);
    expect(gutterIconGroupOn({ ...prefs, gutterIconsEnabled: [] }, "lambda")).toBe(false);
    expect(gutterIconGroupOn({ ...prefs, gutterIconsEnabled: ["lambda"] }, "lambda")).toBe(true);
    expect(gutterIconGroupOn(prefs, "recursion")).toBe(true);
    expect(gutterIconGroupOn(prefs, "colors")).toBe(false);
  });
});

describe("lambda gutter", () => {
  let view: EditorView | null = null;
  const { settings } = useProject.getState();
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.clearAllMocks();
    clearBackoffs();
    useProject.setState({ settings });
  });

  const setEditor = (editor: Record<string, unknown>) =>
    useProject.setState({
      settings: { ...settings!, editor: { ...settings?.editor, ...editor } } as typeof settings,
    });
  function open() {
    const ctx = { doc: 1, path: PATH, language: "java", virtual: false } as Parameters<typeof lambdaGutter>[0];
    const state = EditorState.create({ doc: SOURCE, extensions: [java(), lambdaGutter(ctx), iconAreaExtension] });
    view = new EditorView({ state: completedSyntaxState(state), parent: document.body });
  }
  const icons = () => [...view!.dom.querySelectorAll<HTMLButtonElement>("[data-lambda]")];
  const iconLines = () => {
    const lines: number[] = [];
    for (const source of view!.state.facet(iconAreaSource))
      source.markers(view!).between(0, view!.state.doc.length, (from) => {
        lines.push(view!.state.doc.lineAt(from).number - 1);
      });
    return lines;
  };
  const showAll = async () => {
    ipc.lspGotos.mockImplementation(answer);
    files.readManyFileLines.mockResolvedValue(
      new Map([
        [RUNNABLE, ["package java.lang;", "public interface Runnable { void run(); }"]],
        [PATH, LINES],
      ]),
    );
    setEditor({ gutterIconsEnabled: ["lambda"] });
    open();
    await vi.waitFor(() => expect(icons()).toHaveLength(3), { timeout: 2000 });
  };

  it("asks nothing while the setting is off", async () => {
    ipc.lspGotos.mockImplementation(answer);
    open();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ipc.lspGotos).not.toHaveBeenCalled();
    expect(iconLines()).toEqual([]);
  });

  it("marks the lambdas the server resolves, one icon a line, and opens the method", async () => {
    await showAll();
    expect(ipc.lspGotos).toHaveBeenCalledExactlyOnceWith(7, 1, "definition", [
      arrow(2),
      arrow(3),
      arrow(4),
      arrow(4, 1),
      arrow(5),
    ]);
    expect(iconLines()).toEqual([2, 3, 4]);
    const [run, apply, both] = icons();
    expect(run!.title).toBe("Implements method in Runnable");
    expect(run!.getAttribute("aria-label")).toBe(run!.title);
    expect(apply!.title).toBe("Implements method in Op");

    // A click asks again, at the line's arrows; one method for both lambdas opens directly.
    both!.click();
    await vi.waitFor(() => expect(nav.openTargets).toHaveBeenCalledOnce());
    expect(ipc.lspGotos).toHaveBeenLastCalledWith(7, 1, "definition", [arrow(4), arrow(4, 1)]);
    expect(nav.openTargets.mock.calls[0]![0]).toEqual([RUN]);
    apply!.click();
    await vi.waitFor(() => expect(nav.openTargets).toHaveBeenCalledTimes(2));
    expect(nav.openTargets.mock.calls[1]![0]).toEqual([APPLY]);

    setEditor({ gutterIconsEnabled: [] });
    expect(iconLines()).toEqual([]);
  });

  it("keeps resolved answers until the text changes and asks again where none came back", async () => {
    await showAll();
    // The unresolved lambda (a failed request answers nothing too) is asked again; a later answer shows it.
    ipc.lspGotos.mockResolvedValueOnce({ status: "ok", data: [[RUN]] });
    setEditor({ gutterIconsEnabled: ["lambda"], tabSize: 7 });
    await vi.waitFor(() => expect(iconLines()).toEqual([2, 3, 4, 5]), { timeout: 2000 });
    expect(ipc.lspGotos).toHaveBeenCalledTimes(2);
    expect(ipc.lspGotos.mock.calls[1]![3]).toEqual([arrow(5)]);

    view!.dispatch({ changes: { from: 0, insert: "// edited\n" } });
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(3), { timeout: 2000 });
  });

  const deferred = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };

  it("asks at the arrows where they are now, and not where a lambda is gone", async () => {
    await showAll();
    const OTHER = loc("/p/Other.java", 3, 4);
    ipc.lspGotos.mockResolvedValueOnce({ status: "ok", data: [[OTHER]] });
    view!.dispatch({ changes: { from: 0, insert: "// edited\n" } });
    icons()[0]!.click();
    await vi.waitFor(() => expect(nav.openTargets).toHaveBeenCalledOnce());
    expect(ipc.lspGotos).toHaveBeenLastCalledWith(7, 1, "definition", [{ ...arrow(2), line: 3 }]);
    expect(nav.openTargets.mock.calls[0]![0]).toEqual([OTHER]);

    // The lambda on the icon's line is replaced before the icons refresh: nothing is asked.
    const line = view!.state.doc.line(4);
    const lambda = line.from + line.text.indexOf("() -> {}");
    view!.dispatch({ changes: { from: lambda, to: lambda + "() -> {}".length, insert: "null" } });
    const calls = ipc.lspGotos.mock.calls.length;
    icons()[0]!.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ipc.lspGotos).toHaveBeenCalledTimes(calls);
    expect(nav.openTargets).toHaveBeenCalledOnce();
  });

  it("opens only the latest click's methods, and nothing after an edit", async () => {
    await showAll();
    const first = deferred();
    ipc.lspGotos.mockReturnValueOnce(first.promise);
    const [run, apply] = icons();
    run!.click();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(2));
    apply!.click();
    await vi.waitFor(() => expect(nav.openTargets).toHaveBeenCalledOnce());
    first.resolve({ status: "ok", data: [[RUN]] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(nav.openTargets).toHaveBeenCalledOnce();
    expect(nav.openTargets.mock.calls[0]![0]).toEqual([APPLY]);

    const late = deferred();
    ipc.lspGotos.mockReturnValueOnce(late.promise);
    run!.click();
    await vi.waitFor(() => expect(ipc.lspGotos).toHaveBeenCalledTimes(4));
    view!.dispatch({ changes: { from: 0, insert: " " } });
    late.resolve({ status: "ok", data: [[RUN]] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(nav.openTargets).toHaveBeenCalledOnce();
  });

  it("keeps the focused icon when a refresh places the same icons", async () => {
    await showAll();
    const button = icons()[1]!;
    button.focus();
    setEditor({ gutterIconsEnabled: ["lambda"], tabSize: 7 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(icons()[1]).toBe(button);
    expect(document.activeElement).toBe(button);
  });
});
