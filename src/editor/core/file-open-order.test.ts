import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerEditorKind,
  registerExternalFileOpenHandler,
  registerFileEditorProvider,
} from "@/workbench/contributions";
import { EditorController, openFilePaths, useTabs } from "./controller";
import { createMemoryBackend } from "./backend";
import { storeSession } from "./model/session";
import { initialTabsState } from "./model/tabs";
import { useProject } from "@/platform/project";

let ctrl: EditorController | null = null;
let dispose: (() => void) | undefined;
const initialSettings = useProject.getState().settings;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
  useProject.setState({ settings: initialSettings });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function activePath() {
  const state = useTabs.getState();
  const pane = state.panes[state.activePane]!;
  return pane.tabs.find((tab) => tab.id === pane.active)?.input.path;
}

function setup() {
  ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a\nsecond", "/p/b.ts": "b", "/p/c.ts": "c" }));
  ctrl.start();
  return ctrl;
}

function delayProvider(path = "/p/a.ts") {
  const started = deferred();
  const response = deferred();
  let delayed = false;
  dispose = registerFileEditorProvider({
    id: "delayed-file",
    resolve: async (requested) => {
      if (requested === path && !delayed) {
        delayed = true;
        started.resolve();
        await response.promise;
      }
      return null;
    },
  });
  return { started, response };
}

function tabFor(path: string) {
  return Object.values(useTabs.getState().panes)
    .flatMap((pane) => pane.tabs)
    .find((tab) => tab.input.path === path);
}

describe("file open order", () => {
  it("leaves a file for another application unopened when external opens are off", async () => {
    const open = vi.fn(() => true);
    dispose = registerExternalFileOpenHandler({ id: "ext", matches: (p) => p === "/p/a.ts", open });
    const controller = setup();
    await controller.openFile("/p/a.ts", { focus: false, external: false });
    expect(open).not.toHaveBeenCalled();
    expect(openFilePaths(useTabs.getState())).toEqual([]);
    await controller.openFile("/p/a.ts", { focus: false });
    expect(open).toHaveBeenCalledWith("/p/a.ts");
  });

  it("keeps the caret and activation of a file opened while the project's session restores", async () => {
    const before = setup();
    before.restoreSession("/p");
    await before.openFile("/p/b.ts", { focus: false });
    before.stop();
    useTabs.setState(initialTabsState(), true);
    try {
      const controller = setup();
      const open = controller.openFile("/p/a.ts", { selection: { line: 1, col: 2 }, focus: false });
      controller.restoreSession("/p");
      await open;
      expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
      expect(activePath()).toBe("/p/a.ts");
      expect(controller.slotFor(tabFor("/p/a.ts")!.id)?.caret()).toMatchObject({ line: 1, col: 2 });
    } finally {
      storeSession("/p", null);
    }
  });

  it.each([1, 30])("keeps the newer file active after an earlier probe (tab limit: %s)", async (tabLimit) => {
    useProject.setState({ settings: { editor: { tabs: { tabLimit } } } as never });
    const { started, response } = delayProvider();
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { focus: false });
    await started.promise;
    await controller.openFile("/p/b.ts", { focus: false });
    expect(activePath()).toBe("/p/b.ts");
    response.resolve();
    await first;
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(tabLimit === 1 ? ["/p/b.ts"] : ["/p/a.ts", "/p/b.ts"]);
    expect(activePath()).toBe("/p/b.ts");
    expect(controller.activeSlot?.model.path).toBe("/p/b.ts");
  });

  it("activates the newer file after an earlier probe finishes while both are pending", async () => {
    const a = { started: deferred(), response: deferred() };
    const b = { started: deferred(), response: deferred() };
    dispose = registerFileEditorProvider({
      id: "two-delayed-files",
      resolve: async (path) => {
        const pending = path === "/p/a.ts" ? a : b;
        pending.started.resolve();
        await pending.response.promise;
        return null;
      },
    });
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { focus: false });
    await a.started.promise;
    const second = controller.openFile("/p/b.ts", { focus: false });
    await b.started.promise;
    a.response.resolve();
    await first;
    b.response.resolve();
    await second;
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(activePath()).toBe("/p/b.ts");
  });

  it("discards an earlier preview without replacing the newer preview", async () => {
    useProject.setState({ settings: { editor: { tabs: { previewTab: true } } } });
    const { started, response } = delayProvider();
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { preview: true, focus: false });
    await started.promise;
    await controller.openFile("/p/b.ts", { preview: true, focus: false });
    response.resolve();
    await first;
    expect(openFilePaths(useTabs.getState())).toEqual(["/p/b.ts"]);
    expect(tabFor("/p/b.ts")?.preview).toBe(true);
    expect(activePath()).toBe("/p/b.ts");
  });

  it("keeps a busy preview when another input would replace it", async () => {
    dispose = registerEditorKind({
      kind: "test-review",
      reusesPreviewTab: true,
      component: () => null,
      title: (input) => input.key,
      isBusy: (input) => input.key === "draft",
    });
    const controller = setup();
    const preview = (key: string) =>
      controller.openInput({ kind: "test-review", key }, { preview: true, focus: false });
    await preview("draft");
    await preview("clean");
    await preview("next");
    const state = useTabs.getState();
    expect(state.panes[state.activePane]!.tabs.map((t) => [t.input.key, t.preview])).toEqual([
      ["draft", false],
      ["next", true],
    ]);
  });

  it("reuses one tab for kinds that ask for it while the preview tab is off", async () => {
    useProject.setState({ settings: { editor: { tabs: { previewTab: false } } } });
    dispose = registerEditorKind({
      kind: "test-diff",
      reusesPreviewTab: true,
      component: () => null,
      title: (input) => input.key,
    });
    const controller = setup();
    const diff = (key: string) => ({ kind: "test-diff", key });
    await controller.openInput(diff("one"), { preview: true, focus: false });
    await controller.openInput(diff("two"), { preview: true, focus: false });
    const tabs = () => Object.values(useTabs.getState().panes).flatMap((pane) => pane.tabs);
    expect(tabs().map((t) => [t.input.key, t.preview])).toEqual([["two", true]]);
    expect(controller.activeInput({ previewOnly: true })?.key).toBe("two");
    // Files still don't preview.
    await controller.openFile("/p/a.ts", { preview: true, focus: false });
    await controller.openFile("/p/b.ts", { preview: true, focus: false });
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
    // A kept diff tab stays.
    const pane = useTabs.getState().activePane;
    controller.keepTab(pane, tabs().find((t) => t.input.key == "two")!.id);
    await controller.openInput(diff("three"), { preview: true, focus: false });
    expect(
      tabs()
        .filter((t) => t.input.kind == "test-diff")
        .map((t) => t.input.key),
    ).toEqual(["two", "three"]);
  });

  it("keeps an earlier regular file without removing the newer preview", async () => {
    useProject.setState({ settings: { editor: { tabs: { previewTab: true } } } });
    const { started, response } = delayProvider();
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { focus: false });
    await started.promise;
    await controller.openFile("/p/b.ts", { preview: true, focus: false });
    response.resolve();
    await first;
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(tabFor("/p/a.ts")?.preview).toBe(false);
    expect(tabFor("/p/b.ts")?.preview).toBe(true);
    expect(activePath()).toBe("/p/b.ts");
  });

  it("keeps manual tab activation while an earlier probe is pending", async () => {
    const { started, response } = delayProvider();
    const controller = setup();
    await controller.openFile("/p/b.ts", { focus: false });
    await controller.openFile("/p/c.ts", { focus: false });
    const first = controller.openFile("/p/a.ts", { focus: false });
    await started.promise;
    controller.activate(useTabs.getState().activePane, tabFor("/p/b.ts")!.id, false);
    response.resolve();
    await first;
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts", "/p/c.ts"]);
    expect(activePath()).toBe("/p/b.ts");
  });

  it("keeps a newer explicit open regular when the same file's preview resolves late", async () => {
    const { started, response } = delayProvider();
    const controller = setup();
    const preview = controller.openFile("/p/a.ts", { preview: true, focus: false });
    await started.promise;
    await controller.openFile("/p/a.ts", { focus: false });
    response.resolve();
    await preview;
    expect(openFilePaths(useTabs.getState())).toEqual(["/p/a.ts"]);
    expect(tabFor("/p/a.ts")?.preview).toBe(false);
    expect(activePath()).toBe("/p/a.ts");
  });

  it("promotes an admitted preview when the same file is opened explicitly", async () => {
    useProject.setState({ settings: { editor: { tabs: { previewTab: true } } } });
    const controller = setup();
    await controller.openFile("/p/a.ts", { preview: true, focus: false });
    const tabId = tabFor("/p/a.ts")!.id;
    expect(tabFor("/p/a.ts")?.preview).toBe(true);
    await controller.openFile("/p/a.ts", { focus: false });
    expect(openFilePaths(useTabs.getState())).toEqual(["/p/a.ts"]);
    expect(tabFor("/p/a.ts")).toMatchObject({ id: tabId, preview: false });
    expect(activePath()).toBe("/p/a.ts");
  });

  it("keeps the newer selection when an earlier open of the same file resolves late", async () => {
    const { started, response } = delayProvider();
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { selection: { line: 0, col: 0 }, focus: false });
    await started.promise;
    await controller.openFile("/p/a.ts", { selection: { line: 1, col: 0 }, focus: false });
    response.resolve();
    await first;
    const state = controller.slotFor(tabFor("/p/a.ts")!.id)!.currentState();
    expect(state.doc.lineAt(state.selection.main.head).number).toBe(2);
  });

  it.each([false, true])("keeps a pending navigation selection after a plain open (same file: %s)", async (same) => {
    const backend = createMemoryBackend({ "/p/a.ts": "a\nsecond", "/p/b.ts": "b" });
    const started = deferred();
    const response = deferred();
    const open = backend.open.bind(backend);
    backend.open = async (path) => {
      if (path === "/p/a.ts") {
        started.resolve();
        await response.promise;
      }
      return open(path);
    };
    ctrl = new EditorController(backend);
    ctrl.start();
    const navigation = ctrl.openFile("/p/a.ts", { selection: { line: 1, col: 2 } });
    await started.promise;
    const plain = ctrl.openFile(same ? "/p/a.ts" : "/p/b.ts", { focus: false });
    if (!same) await plain;
    response.resolve();
    await Promise.all([navigation, plain]);
    const slot = ctrl.slotFor(tabFor("/p/a.ts")!.id)!;
    expect(slot.caret()).toMatchObject({ line: 1, col: 2 });
    expect(slot.wantsFocus).toBe(false);
    expect(activePath()).toBe(same ? "/p/a.ts" : "/p/b.ts");
  });

  it.each([true, false])("keeps a delayed open in its origin pane (explicit: %s)", async (explicit) => {
    const { started, response } = delayProvider();
    const controller = setup();
    await controller.openFile("/p/b.ts", { focus: false });
    const origin = useTabs.getState().activePane;
    controller.split(origin, "row");
    const other = useTabs.getState().activePane;
    expect(other).not.toBe(origin);
    controller.activate(origin, tabFor("/p/b.ts")!.id, false);
    const first = controller.openFile("/p/a.ts", { ...(explicit ? { pane: origin } : {}), focus: false });
    await started.promise;
    await controller.openFile("/p/c.ts", { pane: other, focus: false });
    response.resolve();
    await first;
    const state = useTabs.getState();
    expect(state.panes[origin]!.tabs.some((tab) => tab.input.path === "/p/a.ts")).toBe(true);
    expect(state.panes[other]!.tabs.some((tab) => tab.input.path === "/p/a.ts")).toBe(false);
    expect(activePath()).toBe("/p/c.ts");
  });

  it("does not request focus when an earlier document finishes loading late", async () => {
    const backend = createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b" });
    const started = deferred();
    const response = deferred();
    const open = backend.open.bind(backend);
    backend.open = async (path) => {
      if (path === "/p/a.ts") {
        started.resolve();
        await response.promise;
      }
      return open(path);
    };
    ctrl = new EditorController(backend);
    ctrl.start();
    const first = ctrl.openFile("/p/a.ts");
    await started.promise;
    await ctrl.openFile("/p/b.ts", { focus: false });
    response.resolve();
    await first;
    expect(openFilePaths(useTabs.getState()).sort()).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(activePath()).toBe("/p/b.ts");
    expect(ctrl.slotFor(tabFor("/p/a.ts")!.id)?.wantsFocus).toBe(false);
  });

  it("does not run queued mount focus after a newer file becomes active", async () => {
    const controller = setup();
    await controller.openFile("/p/a.ts");
    const slot = controller.slotFor(tabFor("/p/a.ts")!.id)!;
    expect(slot.wantsFocus).toBe(true);
    const focus = vi.spyOn(slot, "focus");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    try {
      controller.onMounted(slot);
      expect(frames.length).toBeGreaterThan(0);
      await controller.openFile("/p/b.ts", { focus: false });
      for (const frame of frames) frame(0);
      expect(focus).not.toHaveBeenCalled();
      expect(activePath()).toBe("/p/b.ts");
    } finally {
      vi.unstubAllGlobals();
      focus.mockRestore();
    }
  });

  it("rolls back a superseded custom preview before provider admission", async () => {
    const started = deferred();
    const response = deferred();
    const commit = vi.fn();
    const rollback = vi.fn(async () => {});
    dispose = registerFileEditorProvider({
      id: "delayed-custom-preview",
      resolve: async (path, context) => {
        if (path !== "/p/a.ts") return null;
        context.onAdmission(commit, rollback);
        started.resolve();
        await response.promise;
        return { kind: "image", key: "image:/p/a.ts", path };
      },
    });
    useProject.setState({ settings: { editor: { tabs: { previewTab: true } } } });
    const controller = setup();
    const first = controller.openFile("/p/a.ts", { preview: true, focus: false });
    await started.promise;
    await controller.openFile("/p/b.ts", { preview: true, focus: false });
    response.resolve();
    await first;
    expect(commit).not.toHaveBeenCalled();
    expect(rollback).toHaveBeenCalledOnce();
    expect(activePath()).toBe("/p/b.ts");
    expect(tabFor("/p/a.ts")).toBeUndefined();
  });

  it.each([
    ["file", "a viewer of the file", "image"],
    ["shared-doc-test", "an editor sharing the document", "shared-doc-test"],
  ])("reopens a closed tab's unsaved buffer as %s when %s handles it", async (reopened, _, viewerKind) => {
    useProject.setState({ settings: { files: { autoSave: false } } as never });
    const unregister = registerEditorKind({
      kind: "shared-doc-test",
      component: () => null,
      title: (i) => i.key,
      document: {
        isDirty: () => false,
        flush: async () => {},
        save: async () => {},
        prepareClose: async () => {},
        cancelClose: () => {},
        discard: async () => {},
        close: async () => {},
      },
    });
    const viewer = registerFileEditorProvider({
      id: "binary-viewer",
      resolve: async (path) => (path === "/p/a.ts" ? { kind: viewerKind, key: `${viewerKind}:/p/a.ts`, path } : null),
    });
    dispose = () => {
      viewer();
      unregister();
    };
    const controller = setup();
    await controller.openFile("/p/a.ts", { asText: true, focus: false });
    const slot = controller.activeSlot!;
    slot.dispatchLocal({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    await vi.waitFor(() => expect(slot.model.getMeta().dirty).toBe(true));
    const tab = tabFor("/p/a.ts")!;
    const pane = Object.values(useTabs.getState().panes).find((p) => p.tabs.includes(tab))!;
    await controller.closeTab(pane.id, tab.id);
    expect(tabFor("/p/a.ts")).toBeUndefined();
    expect(controller.manager.get("/p/a.ts")?.getMeta().dirty).toBe(true);
    await controller.openFile("/p/a.ts", { focus: false });
    expect(tabFor("/p/a.ts")?.input.kind).toBe(reopened);
  });
});
