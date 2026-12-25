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
const { useProject: project } = await import("@/platform/project");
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

it("shows a lens whose command has no name as plain text instead of a dead button (#8778)", async () => {
  vi.useFakeTimers();
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [
      {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
        command: { title: "1 caller(s)", command: "", arguments: null },
      },
    ],
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "x",
      extensions: serverCodeLenses({ doc: 1, path: "/p/a", language: "java", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(400);
  const lenses = view.state.facet(codeLenses);
  expect(lenses.map((l) => l.title)).toEqual(["1 caller(s)"]);
  expect(lenses[0]!.run).toBeUndefined();
  expect(ipc.lspExecuteCommand).not.toHaveBeenCalled();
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

it("leaves reference and implementation counts to Code Vision's Usages and Inheritors", async () => {
  vi.useFakeTimers();
  const lens = (line: number, title: string) => ({
    range: { start: { line, col: 0 }, end: { line, col: 1 } },
    command: { title, command: "csharp.showReferences", arguments: [] },
  });
  ipc.lspCodeLens.mockResolvedValue({
    status: "ok",
    data: [
      lens(0, "3 Reference(s)"),
      lens(1, "1 reference"),
      lens(2, "12 references"),
      lens(3, "2 implementations"),
      // java-analyzer with a Chinese UI (#9329).
      lens(0, "1 处引用"),
      lens(3, "1 个实现"),
    ],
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
  // Implementation counts are Code Vision's Inheritors' while that hint is on (the default)…
  expect(view.state.facet(codeLenses).map((l) => l.title)).toEqual([]);
  // …and the server's own once it is off.
  project.setState({ settings: { editor: { inlay: { codeVision: true, codeVisionInheritors: false } } } as never });
  await vi.advanceTimersByTimeAsync(400);
  expect(view.state.facet(codeLenses).map((l) => l.title)).toEqual(["2 implementations", "1 个实现"]);
  project.setState({ settings: null });
});

it("does not fall back to Java implementation counts with Inheritors off", async () => {
  vi.useFakeTimers();
  const inlay = { codeVision: true, codeVisionInheritors: false };
  project.setState({ settings: { editor: { inlay } } as never });
  try {
    const lens = (title: string) => ({
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      command: { title, command: "test", arguments: [] },
    });
    ipc.lspCodeLens.mockResolvedValue({
      status: "ok",
      data: [lens("2 implementations"), lens("1 个实现"), lens("Run test")],
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "interface A {}",
        extensions: serverCodeLenses({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
      }),
      parent: document.body,
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(400);
    expect(ipc.lspCodeLens).toHaveBeenCalledWith(1, false);
    expect(view.state.facet(codeLenses).map((l) => l.title)).toEqual(["Run test"]);
  } finally {
    project.setState({ settings: null });
  }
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

const mount = (parent: HTMLElement | null) => {
  const view = new EditorView({
    state: EditorState.create({
      doc: "class A {}",
      extensions: serverCodeLenses({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
    }),
    ...(parent && { parent }),
  });
  views.push(view);
  return view;
};
const refresh = () => emitLocalIdeEvent({ type: "lspRefresh", kind: "codeLens" } as never);

it("asks once more after a slow answer, however many refreshes came meanwhile", async () => {
  vi.useFakeTimers();
  let answer = (_: unknown) => {};
  ipc.lspCodeLens.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  mount(document.body);
  await vi.advanceTimersByTimeAsync(400);
  expect(ipc.lspCodeLens).toHaveBeenCalledTimes(1);
  refresh();
  await vi.advanceTimersByTimeAsync(1000);
  refresh();
  await vi.advanceTimersByTimeAsync(1000);
  expect(ipc.lspCodeLens).toHaveBeenCalledTimes(1);
  answer({ status: "ok", data: [] });
  await vi.advanceTimersByTimeAsync(400);
  expect(ipc.lspCodeLens).toHaveBeenCalledTimes(2);
  answer({ status: "ok", data: [] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(ipc.lspCodeLens).toHaveBeenCalledTimes(2);
});

it("asks nothing for an editor that isn't shown", async () => {
  vi.useFakeTimers();
  mount(null);
  await vi.advanceTimersByTimeAsync(400);
  refresh();
  await vi.advanceTimersByTimeAsync(1000);
  expect(ipc.lspCodeLens).not.toHaveBeenCalled();
});
