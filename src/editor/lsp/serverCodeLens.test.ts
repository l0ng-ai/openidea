import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeLenses, setLibraryRoots } from "@/editor/api";
const ipc = vi.hoisted(() => ({
  lspCodeLens: vi.fn(),
  lspExecuteCommand: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { ...(await original<typeof import("@/platform/ipc")>()).commands, ...ipc },
}));
const { serverCodeLenses } = await import("./serverCodeLens");
const { emitLocalIdeEvent } = await import("@/platform/ipc");
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  vi.clearAllMocks();
});
it("renders LSP and plugin lens commands in the shared facet and invokes their commands", async () => {
  vi.useFakeTimers();
  const command = { title: "Run fixture", command: "openidea.plugin-language:p:run", arguments: ['"lens"'] };
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } }, command }],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "x",
      extensions: serverCodeLenses({ doc: 1, path: "/p/a", language: "text", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  const lenses = view.state.facet(codeLenses);
  expect(lenses.map((l) => l.title)).toEqual(["Run fixture"]);
  lenses[0]!.run!(view, new MouseEvent("click"));
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(1, command);
});

it("asks nothing in library sources, where resolving a lens searches the whole project", async () => {
  vi.useFakeTimers();
  const off = setLibraryRoots("test", ["/venv/site-packages"]);
  try {
    for (const ctx of [
      { doc: 1, path: "/venv/site-packages/m/a.ts", language: "typescript", uiMode: null, readOnly: true },
      { doc: 2, path: "jdt://contents/A.class", language: "java", uiMode: null, readOnly: true, virtual: true },
    ]) {
      const view = new EditorView({
        state: EditorState.create({ doc: "x", extensions: serverCodeLenses(ctx) }),
        parent: document.body,
      });
      views.push(view);
    }
    await vi.advanceTimersByTimeAsync(400);
    expect(ipc.lspCodeLens).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("keeps mapped lenses across edits instead of clearing them (#2710)", async () => {
  vi.useFakeTimers();
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 3 } },
        command: { title: "Run test", command: "csharp.runTest", arguments: [] },
      },
    ],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "a\nfoo\nb",
      extensions: serverCodeLenses({ doc: 1, path: "/p/a.cs", language: "csharp", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  const before = view.state.facet(codeLenses);
  expect(before).toHaveLength(1);
  const posBefore = before[0]!.pos;
  // Insert a line above the lens — clearing on edit used to drop the block widget and jump scroll.
  view.dispatch({ changes: { from: 0, insert: "\n" } });
  const after = view.state.facet(codeLenses);
  expect(after).toHaveLength(1);
  expect(after[0]!.pos).toBe(posBefore + 1);
  expect(after[0]!.title).toBe("Run test");
});

it("leaves reference counts to Code Vision's usages", async () => {
  vi.useFakeTimers();
  const lens = (line: number, title: string) => ({
    range: { start: { line, col: 0 }, end: { line, col: 1 } },
    command: { title, command: "csharp.showReferences", arguments: [] },
  });
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [lens(0, "3 Reference(s)"), lens(1, "1 reference"), lens(2, "12 references"), lens(3, "2 implementations")],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "a\nb\nc\nd",
      extensions: serverCodeLenses({ doc: 1, path: "/p/a.cs", language: "csharp", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  expect(view.state.facet(codeLenses).map((l) => l.title)).toEqual(["2 implementations"]);
});

it("shows a lens whose command has no name as plain text", async () => {
  vi.useFakeTimers();
  const lens = (line: number, title: string, command: string) => ({
    range: { start: { line, col: 0 }, end: { line, col: 1 } },
    command: { title, command, arguments: [] },
  });
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    // java-analyzer resolves a count with an empty command name for clients that cannot list locations.
    data: [lens(0, "1 implementation(s)", ""), lens(1, "2 implementations", "csharp.showImplementations")],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "a\nb",
      extensions: serverCodeLenses({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  const [count, action] = view.state.facet(codeLenses);
  expect([count!.title, action!.title]).toEqual(["1 implementation(s)", "2 implementations"]);
  expect(count!.run).toBeUndefined();
  action!.run!(view, new MouseEvent("click"));
  expect(ipc.lspExecuteCommand).toHaveBeenCalledTimes(1);
  expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ command: "csharp.showImplementations" }),
  );
});

it("keeps the shown lenses while the server is busy answering empty or failing, until it settles", async () => {
  vi.useFakeTimers();
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
        command: { title: "Run test", command: "csharp.runTest", arguments: [] },
      },
    ],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "x",
      extensions: serverCodeLenses({ doc: 1, path: "/p/a.cs", language: "csharp", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  expect(view.state.facet(codeLenses)).toHaveLength(1);
  // An empty answer while the server is busy keeps what is shown.
  ipc.lspCodeLens.mockResolvedValue({ status: "ok", data: [] });
  emitLocalIdeEvent({ type: "languageServer", server: 1, name: "csharp-ls", status: "busy", message: null });
  view.dispatch({ changes: { from: 1, insert: "\n" } });
  await vi.advanceTimersByTimeAsync(500);
  expect(view.state.facet(codeLenses)).toHaveLength(1);
  // So does a failed request: it says nothing about the lenses shown.
  ipc.lspCodeLens.mockResolvedValue({
    status: "error",
    error: { kind: "unavailable", message: "csharp-ls is not running", data: null },
  });
  view.dispatch({ changes: { from: 2, insert: "\n" } });
  await vi.advanceTimersByTimeAsync(500);
  expect(view.state.facet(codeLenses)).toHaveLength(1);
  // Once the spell ends, a settled empty answer applies.
  ipc.lspCodeLens.mockResolvedValue({ status: "ok", data: [] });
  await vi.advanceTimersByTimeAsync(1600);
  emitLocalIdeEvent({ type: "languageServer", server: 1, name: "csharp-ls", status: "ready", message: null });
  await vi.advanceTimersByTimeAsync(500);
  expect(view.state.facet(codeLenses)).toHaveLength(0);
});

it("hides language-server lenses while Code Vision is off and asks again when it is back on", async () => {
  vi.useFakeTimers();
  const { useProject } = await import("@/platform/project");
  const codeVision = (on: boolean) =>
    useProject.setState({ settings: { editor: { inlay: { codeVision: on } } } as never });
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
        command: { title: "Run test", command: "csharp.runTest", arguments: [] },
      },
    ],
  });
  try {
    codeVision(false);
    const view = new EditorView({
      state: EditorState.create({
        doc: "x",
        extensions: serverCodeLenses({ doc: 1, path: "/p/a.cs", language: "csharp", uiMode: null, readOnly: false }),
      }),
      parent: document.body,
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(400);
    expect(view.state.facet(codeLenses)).toHaveLength(0);
    expect(ipc.lspCodeLens).not.toHaveBeenCalled();
    codeVision(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(view.state.facet(codeLenses).map((l) => l.title)).toEqual(["Run test"]);
    codeVision(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(view.state.facet(codeLenses)).toHaveLength(0);
  } finally {
    useProject.setState({ settings: null });
  }
});
