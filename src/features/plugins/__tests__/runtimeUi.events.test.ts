import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EventKind, PluginEditor, ProjectInfo, WorkbenchEvent } from "@/bindings";
import { _emitEditorEvent, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeActionFrom, registerAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import * as ipc from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { createMemoryPluginsBackend, setPluginsBackend, tauriPluginsBackend } from "../backend";
import { providePluginEditorContext } from "../editorContext";
import { refreshEventKinds, startRuntimeUi } from "../runtimeUi";
import { notifyJavaClassesRedefined, notifyProjectViewExpanded } from "@/workbench/contributions";
import { publishLocalDiagnostics } from "@/platform/localDiagnostics";

const project: ProjectInfo = { root: "/work", name: "work", trusted: true, isGit: false, settings: {} };
let received: WorkbenchEvent[];
let views: EditorView[];
let a: TextEditorHandle;
let stop: () => void;

function editor(doc: number, path: string): TextEditorHandle {
  const view = new EditorView({ state: EditorState.create({ doc: "one\ntwo\nthree" }) });
  views.push(view);
  return { view, ctx: { doc, path, language: "typescript", uiMode: null, readOnly: false } };
}

function activate(handle: TextEditorHandle | null) {
  _setActiveEditor(handle);
  _emitEditorEvent({ type: "activeEditorChanged", path: handle?.ctx.path ?? null, doc: handle?.ctx.doc ?? null });
}

function move(handle = a, line = 1, col = 2) {
  _emitEditorEvent({ type: "caretMoved", doc: handle.ctx.doc, path: handle.ctx.path, line, col, offset: 6 });
}

beforeEach(async () => {
  vi.useFakeTimers();
  received = [];
  views = [];
  useProject.setState({ project });
  a = editor(1, "/work/a.ts");
  activate(a);
  setPluginsBackend({
    ...createMemoryPluginsBackend(),
    eventKinds: async () => ["caret-moved", "file-closed", "file-saved", "input-mode-changed"],
    postEvents: async (events) => {
      received.push(...events);
    },
  });
  stop = startRuntimeUi();
  await Promise.resolve();
});

afterEach(() => {
  stop();
  activate(null);
  views.forEach((view) => view.destroy());
  useProject.setState({ project: null });
  setPluginsBackend(null);
  vi.useRealTimers();
});

describe("runtime UI caret event lifetime", () => {
  it("drops queued and delayed caret events when their active document closes", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    activate(null);
    _emitEditorEvent({ type: "docClosed", doc: 1, path: "/work/a.ts" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([{ kind: "fileClosed", value: "/work/a.ts" }]);
  });
});

it("posts Vim mode transitions immediately and in order without a later duplicate", async () => {
  const path = "/work/a.ts";
  _emitEditorEvent({ type: "docSaved", doc: 1, path });
  expect(received).toEqual([]);
  for (const mode of ["normal", "insert"]) {
    _emitEditorEvent({ type: "inputModeChanged", path, mode, sub: null });
  }
  expect(received).toEqual([
    { kind: "fileSaved", value: path },
    { kind: "inputModeChanged", value: { path, mode: "normal", sub: null } },
    { kind: "inputModeChanged", value: { path, mode: "insert", sub: null } },
  ]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(received).toHaveLength(3);
});

describe("project tree expansion events", () => {
  it("are posted with the folder at once, together with the events already queued", async () => {
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      eventKinds: async () => ["file-saved", "project-tree-expanded"],
      postEvents: async (events) => {
        received.push(...events);
      },
    });
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
    _emitEditorEvent({ type: "docSaved", doc: 1, path: "/work/a.ts" });
    notifyProjectViewExpanded(["/work/src"]);
    expect(received).toEqual([
      { kind: "fileSaved", value: "/work/a.ts" },
      { kind: "projectTreeExpanded", value: ["/work/src"] },
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toHaveLength(2);
  });
});

describe("action events", () => {
  let posts: WorkbenchEvent[][];
  let disposeActions: (() => void)[];

  beforeEach(async () => {
    posts = [];
    disposeActions = [
      registerAction({ id: "test.first", title: "First", run: () => {} }),
      registerAction({ id: "test.second", title: "Second", run: () => {} }),
    ];
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      eventKinds: async () => ["file-saved", "action-performed"],
      postEvents: async (events) => {
        posts.push(events);
      },
    });
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(() => disposeActions.forEach((dispose) => dispose()));

  it("are posted at once, together with the events already queued", async () => {
    const batch = [
      { kind: "fileSaved", value: "/work/a.ts" },
      { kind: "actionPerformed", value: { action: "test.first", title: "First", source: "menu", shortcut: null } },
    ];
    _emitEditorEvent({ type: "docSaved", doc: 1, path: "/work/a.ts" });
    await executeActionFrom("menu", "test.first");
    expect(posts).toEqual([batch]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toEqual([batch]);
  });

  it("are posted one by one in the order they ran", async () => {
    const batches = [
      [{ kind: "actionPerformed", value: { action: "test.first", title: "First", source: "menu", shortcut: null } }],
      [{ kind: "actionPerformed", value: { action: "test.second", title: "Second", source: "menu", shortcut: null } }],
    ];
    await executeActionFrom("menu", "test.first");
    await executeActionFrom("menu", "test.second");
    expect(posts).toEqual(batches);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toEqual(batches);
  });
});

it("reports the window's focus at once, for a new subscriber too", async () => {
  setPluginsBackend({
    ...createMemoryPluginsBackend(),
    eventKinds: async () => ["window-focused"],
    postEvents: async (events) => {
      received.push(...events);
    },
  });
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  refreshEventKinds();
  await vi.advanceTimersByTimeAsync(0);
  expect(received).toEqual([]);
  window.dispatchEvent(new Event("focus"));
  expect(received).toEqual([{ kind: "windowFocused" }]);
  hasFocus.mockReturnValue(true);
  refreshEventKinds();
  await vi.advanceTimersByTimeAsync(0);
  expect(received).toEqual([{ kind: "windowFocused" }, { kind: "windowFocused" }]);
  hasFocus.mockRestore();
});

describe("problems-changed-paths events", () => {
  async function withKinds(kinds: EventKind[]) {
    received = [];
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      eventKinds: async () => kinds,
      postEvents: async (events) => {
        received.push(...events);
      },
    });
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
  }

  it("coalesces local and backend diagnostic changes into one deduplicated paths event", async () => {
    await withKinds(["problems-changed-paths"]);
    publishLocalDiagnostics("/work/a.ts", "spelling", []);
    publishLocalDiagnostics("/work/a.ts", "spelling", []);
    publishLocalDiagnostics("/work/b.ts", "spelling", []);
    ipc.emitLocalIdeEvent({ type: "diagnostics", path: "/work/c.ts", source: "rust-analyzer", items: [] });
    await vi.advanceTimersByTimeAsync(499);
    expect(received).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual([
      { kind: "problemsChangedPaths", value: { paths: ["/work/a.ts", "/work/b.ts", "/work/c.ts"], full: false } },
    ]);
    // A later batch starts fresh: the paths of the previous flush are not repeated.
    publishLocalDiagnostics("/work/d.ts", "spelling", []);
    await vi.advanceTimersByTimeAsync(500);
    expect(received.at(-1)).toEqual({
      kind: "problemsChangedPaths",
      value: { paths: ["/work/d.ts"], full: false },
    });
  });

  it("promotes more than 256 paths and pathless changes to a full refresh", async () => {
    await withKinds(["problems-changed-paths"]);
    for (let i = 0; i < 256; i++) publishLocalDiagnostics(`/work/f${i}.ts`, "spelling", []);
    await vi.advanceTimersByTimeAsync(500);
    expect(received.at(-1)).toMatchObject({ kind: "problemsChangedPaths", value: { full: false } });
    expect((received.at(-1) as { value: { paths: string[] } }).value.paths).toHaveLength(256);

    received = [];
    for (let i = 0; i < 257; i++) publishLocalDiagnostics(`/work/g${i}.ts`, "spelling", []);
    await vi.advanceTimersByTimeAsync(500);
    expect(received).toEqual([{ kind: "problemsChangedPaths", value: { paths: [], full: true } }]);

    received = [];
    ipc.emitLocalIdeEvent({ type: "diagnostics", path: "", source: "rust-analyzer", items: [] });
    await vi.advanceTimersByTimeAsync(500);
    expect(received).toEqual([{ kind: "problemsChangedPaths", value: { paths: [], full: true } }]);
  });

  it("keeps posting the legacy event alongside paths when a plugin wants both", async () => {
    await withKinds(["problems-changed", "problems-changed-paths"]);
    publishLocalDiagnostics("/work/a.ts", "spelling", []);
    await vi.advanceTimersByTimeAsync(500);
    expect(received).toEqual([
      { kind: "problemsChanged" },
      { kind: "problemsChangedPaths", value: { paths: ["/work/a.ts"], full: false } },
    ]);
  });
});

const transitions = [
  {
    name: "closing the active document",
    run: () => {
      activate(null);
      _emitEditorEvent({ type: "docClosed", doc: 1, path: "/work/a.ts" });
    },
  },
  { name: "a non-text tab", run: () => activate(null) },
  {
    name: "a non-text tab with the same path",
    run: () => {
      _setActiveEditor(null);
      _emitEditorEvent({ type: "activeEditorChanged", doc: null, path: "/work/a.ts" });
    },
  },
  { name: "another document", run: () => activate(editor(2, "/work/b.ts")) },
  { name: "another editor of the same document", run: () => activate(editor(1, "/work/a.ts")) },
  { name: "another document with the same path", run: () => activate(editor(2, "/work/a.ts")) },
  { name: "a different project", run: () => useProject.setState({ project: { ...project, root: "/other" } }) },
  { name: "a replacement project at the same root", run: () => useProject.setState({ project: { ...project } }) },
  { name: "closing the project", run: () => useProject.setState({ project: null }) },
  {
    name: "rapid document A to B to A",
    run: () => {
      activate(editor(2, "/work/b.ts"));
      activate(a);
    },
  },
  {
    name: "rapid editor A to B to A on the same document",
    run: () => {
      activate(editor(1, "/work/a.ts"));
      activate(a);
    },
  },
  {
    name: "rapid project A to B to A",
    run: () => {
      useProject.setState({ project: { ...project, root: "/other" } });
      useProject.setState({ project });
    },
  },
];

describe.each(transitions)("caret lifetime after $name", ({ run }) => {
  it.each([
    { phase: "before the fast batch", elapsed: 40 },
    { phase: "while the settled timer waits", elapsed: 200 },
    { phase: "after the settled event is queued", elapsed: 650 },
  ])("invalidates work $phase without requiring another caret move", async ({ elapsed }) => {
    move();
    await vi.advanceTimersByTimeAsync(elapsed);
    expect(received.filter((event) => event.kind === "caretMoved")).toHaveLength(elapsed < 120 ? 0 : 1);
    received = [];
    run();
    await vi.advanceTimersByTimeAsync(1000);
    expect(received.filter((event) => event.kind === "caretMoved")).toEqual([]);
  });
});

describe("runtime UI caret scheduling contract", () => {
  it("coalesces movement into the 120ms batch and settles 600ms after the last move", async () => {
    move();
    await vi.advanceTimersByTimeAsync(80);
    move(a, 2, 1);
    await vi.advanceTimersByTimeAsync(39);
    expect(received).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual([{ kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 1, settled: false } }]);
    await vi.advanceTimersByTimeAsync(559);
    expect(received).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(received).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 1, settled: false } },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 1, settled: true } },
    ]);
  });

  it("replaces an already queued settled position when movement resumes", async () => {
    move();
    await vi.advanceTimersByTimeAsync(650);
    received = [];
    move(a, 2, 0);
    await vi.advanceTimersByTimeAsync(70);
    expect(received).toEqual([{ kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 0, settled: false } }]);
    await vi.advanceTimersByTimeAsync(650);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 0, settled: false } },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 0, settled: true } },
    ]);
  });

  it("preserves non-caret events when invalidating a mixed fast batch", async () => {
    _emitEditorEvent({ type: "docSaved", doc: 1, path: "/work/a.ts" });
    move();
    await vi.advanceTimersByTimeAsync(40);
    activate(null);
    await vi.advanceTimersByTimeAsync(79);
    expect(received).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual([{ kind: "fileSaved", value: "/work/a.ts" }]);
  });

  it("keeps the 500ms batch interval for ordinary file events", async () => {
    _emitEditorEvent({ type: "docSaved", doc: 1, path: "/work/a.ts" });
    await vi.advanceTimersByTimeAsync(499);
    expect(received).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual([{ kind: "fileSaved", value: "/work/a.ts" }]);
  });

  it("does not invalidate the active caret when an unrelated document closes", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    _emitEditorEvent({ type: "docClosed", doc: 2, path: "/work/b.ts" });
    await vi.advanceTimersByTimeAsync(680);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 1, col: 2, settled: false } },
      { kind: "fileClosed", value: "/work/b.ts" },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 1, col: 2, settled: true } },
    ]);
  });

  it("allows a fresh move after A to B to A without replaying A's previous position", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    activate(editor(2, "/work/b.ts"));
    activate(a);
    move(a, 2, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 1, settled: false } },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 1, settled: true } },
    ]);
  });

  it("ignores late caret events from an inactive document", async () => {
    const b = editor(2, "/work/b.ts");
    activate(b);
    move(b, 2, 0);
    move(a);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/b.ts", line: 2, col: 0, settled: false } },
      { kind: "caretMoved", value: { path: "/work/b.ts", line: 2, col: 0, settled: true } },
    ]);
  });

  it("ignores late caret events while a non-text editor is active", async () => {
    activate(null);
    move();
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([]);
  });

  it("does not cancel the caret for settings changes or the same editor being refocused", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    useProject.setState({ settings: {} });
    activate(a);
    await vi.advanceTimersByTimeAsync(680);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 1, col: 2, settled: false } },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 1, col: 2, settled: true } },
    ]);
  });

  it("unsubscribes and drops queued work when runtime UI stops, then starts cleanly", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    stop();
    move();
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([]);
    stop = startRuntimeUi();
    await Promise.resolve();
    move(a, 2, 0);
    await vi.advanceTimersByTimeAsync(720);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 0, settled: false } },
      { kind: "caretMoved", value: { path: "/work/a.ts", line: 2, col: 0, settled: true } },
    ]);
  });
});

describe("runtime UI caret identity revalidation", () => {
  it("does not let a new caret overwrite the identity guarding an older queued document", async () => {
    move();
    await vi.advanceTimersByTimeAsync(40);
    a.ctx = { ...a.ctx, doc: 2, path: "/work/b.ts" };
    move(a, 2, 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([
      { kind: "caretMoved", value: { path: "/work/b.ts", line: 2, col: 0, settled: false } },
      { kind: "caretMoved", value: { path: "/work/b.ts", line: 2, col: 0, settled: true } },
    ]);
  });
});

describe.each([
  {
    name: "document id",
    change: () => {
      a.ctx = { ...a.ctx, doc: 2 };
    },
  },
  {
    name: "document path",
    change: () => {
      a.ctx = { ...a.ctx, path: "/work/renamed.ts" };
    },
  },
])("runtime UI dispatch revalidates $name", ({ change }) => {
  it.each([40, 200, 650])(
    "drops obsolete caret work after %ims even when the handle stays the same",
    async (elapsed) => {
      move();
      await vi.advanceTimersByTimeAsync(elapsed);
      received = [];
      change();
      await vi.advanceTimersByTimeAsync(1000);
      expect(received).toEqual([]);
    },
  );
});

it("invalidates a matching document-close event independently of an active-editor notification", async () => {
  move();
  await vi.advanceTimersByTimeAsync(40);
  _emitEditorEvent({ type: "docClosed", doc: 1, path: "/work/a.ts" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(received).toEqual([{ kind: "fileClosed", value: "/work/a.ts" }]);
});

describe("tauriPluginsBackend window event ordering", () => {
  it("serializes async focus and event IPC calls while snapshotting editor state at call time", async () => {
    const calls: string[] = [];
    let currentEditor: PluginEditor | null = { path: "/work/a.ts", language: "typescript", selections: [] };
    const disposeContext = providePluginEditorContext(() => currentEditor);
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const setActiveSpy = vi.spyOn(commands, "pluginSetActiveFile").mockImplementation(async (path, snap) => {
      calls.push(`active:start:${path}:${snap?.path ?? "none"}`);
      await firstGate;
      calls.push(`active:done:${path}`);
    });
    const postSpy = vi.spyOn(commands, "pluginPostEvents").mockImplementation(async (events, snap) => {
      calls.push(`post:${events.map((e) => e.kind).join(",")}:${snap?.path ?? "none"}`);
    });

    try {
      const p1 = tauriPluginsBackend.setActiveFile("/work/a.ts");
      const p2 = tauriPluginsBackend.postEvents([{ kind: "fileSaved", value: "/work/a.ts" }]);
      // Mutate the active editor while p1 is still in flight; p2 must keep /work/a.ts.
      currentEditor = { path: "/work/b.ts", language: "typescript", selections: [] };
      await Promise.resolve();
      expect(calls).toEqual(["active:start:/work/a.ts:/work/a.ts"]);

      releaseFirst();
      await Promise.all([p1, p2]);
      expect(calls).toEqual([
        "active:start:/work/a.ts:/work/a.ts",
        "active:done:/work/a.ts",
        "post:fileSaved:/work/a.ts",
      ]);
    } finally {
      disposeContext();
      setActiveSpy.mockRestore();
      postSpy.mockRestore();
    }
  });
});

describe("java-classes-redefined events", () => {
  it("post a session's HotSwap reload only to plugins that subscribed to it", async () => {
    const reload = { session: "1", config: "orders", classes: ["com.x.A"], error: null };
    notifyJavaClassesRedefined(reload);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([]);

    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      eventKinds: async () => ["java-classes-redefined"],
      postEvents: async (events) => {
        received.push(...events);
      },
    });
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
    notifyJavaClassesRedefined(reload);
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual([{ kind: "javaClassesRedefined", value: reload }]);
  });
});

describe("OS input-method state events", () => {
  function watch(kinds: EventKind[]) {
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      eventKinds: async () => kinds,
      postEvents: async (events) => {
        received.push(...events);
      },
    });
    refreshEventKinds();
  }

  let focused = true;

  beforeEach(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.restoreAllMocks();
  });

  it("announces the current state and posts later transitions without duplicates", async () => {
    const en = { language: "EN", hkl: "04090409", ime_open: false };
    const cn = { language: "CN", hkl: "08040804", ime_open: true };
    const desktop = vi.spyOn(ipc, "callDesktop").mockResolvedValue(en);
    watch(["input-method-changed"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toEqual([
      { kind: "inputMethodChanged", value: { language: "EN", hkl: "04090409", imeOpen: false } },
    ]);
    // Same state on the next tick: no duplicate.
    await vi.advanceTimersByTimeAsync(250);
    expect(received).toHaveLength(1);
    desktop.mockResolvedValue(cn);
    await vi.advanceTimersByTimeAsync(250);
    expect(received).toEqual([
      { kind: "inputMethodChanged", value: { language: "EN", hkl: "04090409", imeOpen: false } },
      { kind: "inputMethodChanged", value: { language: "CN", hkl: "08040804", imeOpen: true } },
    ]);
    // Re-reading the event kinds announces the state again for a newly subscribed plugin.
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveLength(3);
    expect(received[2]).toEqual(received[1]);
  });

  it("polls only while a plugin wants the event", async () => {
    const desktop = vi
      .spyOn(ipc, "callDesktop")
      .mockResolvedValue({ language: "EN", hkl: "04090409", ime_open: false });
    watch(["file-saved"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(desktop).not.toHaveBeenCalled();
    watch(["input-method-changed"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toHaveBeenCalledTimes(1);
    expect(desktop).toHaveBeenCalledWith("input_method_state", {});
    watch([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(desktop).toHaveBeenCalledTimes(1);
  });

  it("reads the state only while this window has focus, and at once when it gains focus", async () => {
    const en = { language: "EN", hkl: "04090409", ime_open: false };
    const cn = { language: "CN", hkl: "08040804", ime_open: true };
    const desktop = vi.spyOn(ipc, "callDesktop").mockResolvedValue(en);
    watch(["input-method-changed"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toHaveBeenCalledTimes(1);
    focused = false;
    desktop.mockResolvedValue(cn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(desktop).toHaveBeenCalledTimes(1);
    focused = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toHaveBeenCalledTimes(2);
    expect(received).toEqual([
      { kind: "inputMethodChanged", value: { language: "EN", hkl: "04090409", imeOpen: false } },
      { kind: "inputMethodChanged", value: { language: "CN", hkl: "08040804", imeOpen: true } },
    ]);
  });

  it("stops polling when the platform has no input-method state and retries after a refresh", async () => {
    const unavailable = new Error("Automatic input-method switching is not available on this platform (state)");
    const desktop = vi.spyOn(ipc, "callDesktop").mockRejectedValue(unavailable);
    watch(["input-method-changed"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(desktop).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
    desktop.mockResolvedValue({ language: "EN", hkl: "04090409", ime_open: false });
    refreshEventKinds();
    await vi.advanceTimersByTimeAsync(0);
    expect(desktop).toHaveBeenCalledTimes(2);
    expect(received).toEqual([
      { kind: "inputMethodChanged", value: { language: "EN", hkl: "04090409", imeOpen: false } },
    ]);
  });
});
