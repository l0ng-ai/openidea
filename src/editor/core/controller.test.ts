import { closePopup, useLspPopup } from "@/editor/lsp/popupStore";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { getCM, Vim } from "@replit/codemirror-vim";
import {
  EditorController,
  fileKey,
  openFilePaths,
  useEditorStatus,
  useTabErrors,
  useTabRename,
  useTabs,
} from "./controller";
import { createMemoryBackend } from "./backend";
import * as light from "./openLightweightEditor";
import { closeTab, findTab, initialTabsState } from "./model/tabs";
import { registerSplit } from "./splitSizes";
import { useDocMeta } from "./model/document";
import { storeSession } from "./model/session";
import { resetDistractionFree, setDistractionFree } from "@/workbench/distractionFree";
import * as contributions from "@/workbench/contributions";
import {
  registerEditorKind,
  registerFileEditorProvider,
  registerMenuGroup,
  registerTextEditorWrapper,
  setProjectViewLead,
  useProjectViewLead,
} from "@/workbench/contributions";
import { registerActions } from "@/platform/actions";
import { IpcError, commands, type ErrorKind } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { hideContextMenu, resolveMenuItems, useContextMenuStore } from "@/ui";
import { evaluateWhen, getContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher } from "@/platform/keymap";
import { TEXT_WHEN } from "./actions";
import { EDITOR_WHEN } from "@/editor/lsp/actions";
import { registerEditorContribution, setShownLine } from "@/editor/api";
import { vimExtension } from "@/features/vim/engine";
import { registerProjectActions } from "@/features/project-tree/actions";
import { beginFeaturesReady, finishFeaturesReady } from "@/platform/startupReadiness";

/** `isTauri` is a spy (File Color writes need it true); the settings commands stand in for the backend. */
const ipc = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  settingsSet: vi.fn(async () => ({ status: "ok" as const, data: {} })),
  settingsGet: vi.fn(async () => ({})),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: ipc.isTauri,
    commands: { ...real.commands, settingsSet: ipc.settingsSet, settingsGet: ipc.settingsGet },
  };
});

let ctrl: EditorController | null = null;

afterEach(() => {
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
  useTabRename.setState({ target: null });
  useEditorStatus.setState({ status: null });
});

describe("restoring an editor session", () => {
  const root = "/session-restore";
  const existing = `${root}/existing.txt`;
  const unavailable = `${root}/unavailable.txt`;
  const text = "first\nsecond";
  let controller: EditorController | undefined;

  afterEach(() => {
    controller?.stop();
    controller = undefined;
    storeSession(root, null);
    useTabErrors.setState({}, true);
    vi.restoreAllMocks();
  });

  async function restoreWithOpenError(kind: ErrorKind, message: string) {
    storeSession(root, {
      version: 1,
      layout: { kind: "pane", tabs: [{ path: existing }, { path: unavailable }], active: 1 },
      activePane: 0,
      files: { [existing]: { anchor: 6, head: 6 } },
    });
    const backend = createMemoryBackend({ [existing]: text });
    // For an absent path the memory backend serves sample text, not a disk error.
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (path) => {
      if (path === unavailable) throw new IpcError({ kind, message });
      return open(path);
    });
    const editor = (controller = new EditorController(backend));
    editor.start();

    const restoring = editor.restoreSession(root);
    const state = useTabs.getState();
    const selected = state.panes[state.activePane]!.active!;
    // Restore opens the selected tab in the background. Join the same slot request.
    await Promise.all([restoring, editor.ensureSlot(selected)]);
    return { editor, selected };
  }

  it("distinguishes a restored tab from an explicit request to reveal the same file", async () => {
    storeSession(root, {
      version: 1,
      layout: { kind: "pane", tabs: [{ path: existing }], active: 0 },
      activePane: 0,
      files: {},
    });
    controller = new EditorController(createMemoryBackend({ [existing]: text }));
    controller.start();
    const change = vi.fn();
    const off = controller.onActiveInputChange(change, { includeReselect: true });
    try {
      await controller.restoreSession(root);
      expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: existing }), "restore");
      await controller.openFile(existing, { focus: false });
      expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ path: existing }));
    } finally {
      off();
    }
  });

  it("silently drops a deleted selected file and restores the remaining tab", async () => {
    const notify = vi.fn();
    vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
    const { editor, selected } = await restoreWithOpenError("notFound", `No such file: ${unavailable}`);

    expect(notify).not.toHaveBeenCalled();
    expect(useTabErrors.getState()).toEqual({});
    expect(openFilePaths(useTabs.getState())).toEqual([existing]);
    expect(editor.slotFor(selected)).toBeNull();
    expect(editor.activeInput()?.path).toBe(existing);

    // In the app the visible tab's editor host requests this slot after selection changes.
    const state = useTabs.getState();
    const slot = await editor.ensureSlot(state.panes[state.activePane]!.active!);
    expect(slot?.model.path).toBe(existing);
    expect(slot?.state.doc.toString()).toBe(text);
    expect(slot?.caret()).toMatchObject({ line: 1, col: 0 });
  });

  it("keeps a tab and reports its open error when access is denied", async () => {
    const message = `Permission denied: ${unavailable}`;
    const { editor, selected } = await restoreWithOpenError("permissionDenied", message);

    expect(openFilePaths(useTabs.getState())).toEqual([existing, unavailable]);
    expect(editor.activeInput()?.path).toBe(unavailable);
    expect(useTabErrors.getState()).toEqual({ [selected]: message });
  });

  it("waits for deferred features before restoring or saving tabs of their kinds", async () => {
    const custom = { kind: "testTable", key: "table-1", data: { name: "orders" } };
    storeSession(root, {
      version: 1,
      layout: {
        kind: "pane",
        tabs: [{ path: existing }, { input: custom }],
        active: 1,
      },
      activePane: 0,
      files: {},
    });
    beginFeaturesReady();
    try {
      controller = new EditorController(createMemoryBackend({ [existing]: text }));
      controller.start();
      const restoring = controller.restoreSession(root);
      expect(openFilePaths(useTabs.getState())).toEqual([]);
      expect(Object.values(useTabs.getState().panes).flatMap((p) => p.tabs)).toEqual([]);
      // A save before the kinds register must not overwrite the saved session without their tabs.
      controller.saveSession();
      expect(JSON.parse(localStorage.getItem(`openidea.editorSession.v1:${root}`)!).layout.tabs).toHaveLength(2);

      const dispose = registerEditorKind({
        kind: "testTable",
        component: () => null,
        title: () => "Orders",
        restorable: true,
      });
      try {
        finishFeaturesReady();
        await restoring;
        const tabs = useTabs.getState().panes[Object.keys(useTabs.getState().panes)[0]!]!.tabs;
        expect(tabs.map((t) => t.input)).toEqual([expect.objectContaining({ kind: "file", path: existing }), custom]);
        controller.saveSession();
        expect(JSON.parse(localStorage.getItem(`openidea.editorSession.v1:${root}`)!).layout.tabs).toHaveLength(2);
      } finally {
        dispose();
      }
    } finally {
      finishFeaturesReady();
    }
  });
});

describe("EditorController disk conflict notification", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function conflict(deleted: boolean) {
    const notify = vi.fn();
    vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
    const backend = createMemoryBackend({ "/p/a.ts": "one\n" });
    let handler: ((e: { doc: number; path: string; deleted: boolean }) => void) | undefined;
    backend.onDiskConflict = (h) => {
      handler = h;
      return () => {};
    };
    ctrl = new EditorController(backend);
    ctrl.start();
    handler!({ doc: 1, path: "/p/a.ts", deleted });
    return notify.mock.calls[0]![0] as { title: string; body: string; actions: { label: string }[] };
  }

  it("offers Load Changes from Disk for a changed file", () => {
    const n = conflict(false);
    expect(n.title).toBe("a.ts changed on disk");
    expect(n.actions.map((a) => a.label)).toContain("Load Changes from Disk");
  });

  /** An open, edited a.ts whose file changed on disk; `load` presses that notification's Load Changes from Disk. */
  async function editedConflict() {
    const notify = vi.fn();
    const expire = vi.fn();
    vi.spyOn(contributions, "notifications").mockReturnValue({ notify, expire });
    useProject.setState({
      project: { root: "/p", workspace: { projects: ["/p"] } } as never,
      settings: { files: { autoSave: false } } as never,
    });
    onTestFinished(() => useProject.setState({ project: null, settings: null }));
    const backend = createMemoryBackend({ "/p/a.ts": "a" });
    let handler: ((e: { doc: number; path: string; deleted: boolean }) => void) | undefined;
    backend.onDiskConflict = (h) => {
      handler = h;
      return () => {};
    };
    backend.reloadDiscarding = vi.fn(async () => {});
    const editor = (ctrl = new EditorController(backend));
    editor.start();
    await editor.openFile("/p/a.ts", { focus: false });
    const slot = async () => {
      const state = useTabs.getState();
      return (await editor.ensureSlot(state.panes[state.activePane]!.active!))!;
    };
    const type = async (insert: string) => {
      const s = await slot();
      const end = s.currentState().doc.length;
      s.dispatchLocal({ changes: { from: end, to: end, insert }, userEvent: "input.type" });
      await vi.waitFor(() => expect(editor.manager.get("/p/a.ts")?.getMeta().dirty).toBe(true));
    };
    const doc = () => editor.manager.get("/p/a.ts")!.getMeta().doc;
    const conflict = () => {
      handler!({ doc: doc(), path: "/p/a.ts", deleted: false });
      const n = notify.mock.calls.at(-1)![0] as { key: string; actions: { label: string; run: () => void }[] };
      return () => n.actions.find((a) => a.label === "Load Changes from Disk")!.run();
    };
    await type("1");
    return { backend, editor, slot, type, doc, conflict, expire };
  }

  it("ignores a Load Changes from Disk left from a conflict that a save resolved", async () => {
    const { backend, editor, type, conflict, expire } = await editedConflict();
    const load = conflict();
    // Saving over the changed file resolves the conflict; the user keeps typing.
    await editor.saveAll();
    await type("2");
    // The notification stays in the Notifications tool window, its button still clickable.
    load();
    expect(backend.reloadDiscarding).not.toHaveBeenCalled();
    expect(expire).toHaveBeenCalledWith("disk-conflict:/p/a.ts");

    // A new conflict's button still loads the disk version, also after an autosave that refused to overwrite it.
    const again = conflict();
    backend.autosave = vi.fn(async () => false);
    await editor.manager.saveAll("auto");
    expect(backend.autosave).toHaveBeenCalled();
    again();
    expect(backend.reloadDiscarding).toHaveBeenCalledTimes(1);
  });

  it("ignores a Load Changes from Disk after another window saved the document", async () => {
    const { backend, editor, type, doc, conflict } = await editedConflict();
    const load = conflict();
    // A lightweight editor window on the same document saves it.
    await editor.manager.get("/p/a.ts")!.sync.whenIdle();
    await backend.save(doc());
    await type("2");
    load();
    expect(backend.reloadDiscarding).not.toHaveBeenCalled();
  });

  it("keeps Load Changes from Disk working after the tab moved to another window and came back", async () => {
    const { backend, editor, slot, doc, conflict } = await editedConflict();
    ipc.isTauri.mockReturnValue(true);
    onTestFinished(() => void ipc.isTauri.mockReturnValue(false));
    const load = conflict();
    const id = doc();
    vi.spyOn(light, "openLightweightEditor").mockResolvedValue({
      label: "editor-main-1",
      path: "/p/a.ts",
      ok: true,
      doc: id,
    });
    // The lightweight editor window opens the same document before this window lets go of it.
    await backend.open("/p/a.ts");
    const state = useTabs.getState();
    expect(await editor.detachTab(state.activePane, state.panes[state.activePane]!.active!)).toBe(true);
    await vi.waitFor(() => expect(editor.manager.get("/p/a.ts")).toBeUndefined());
    await editor.openFile("/p/a.ts", { focus: false });
    expect((await slot()).model.getMeta()).toMatchObject({ doc: id, dirty: true });
    load();
    expect(backend.reloadDiscarding).toHaveBeenCalledWith(id);
  });

  it("reports a deleted file without a load action", () => {
    const n = conflict(true);
    expect(n.title).toBe("a.ts was deleted on disk");
    expect(n.body).toBe(
      "The file was deleted while it has unsaved changes in the editor. Saving recreates it with the editor's version.",
    );
    expect(n.actions.map((a) => a.label)).toEqual(["Keep Editor Changes"]);
  });
});

describe("EditorController", () => {
  it("reports the paths of the custom documents its save wrote, like notebooks", async () => {
    const dirty = new Set(["notebook:/p/n.ipynb"]);
    const lifecycle = {
      isDirty: (input: { key: string }) => dirty.has(input.key),
      flush: async () => {},
      save: async (input: { key: string }) => {
        dirty.delete(input.key);
      },
      prepareClose: async () => {},
      cancelClose: () => {},
      discard: async () => {},
      close: async () => {},
    };
    const stopKind = registerEditorKind({
      kind: "save-report-notebook",
      component: () => null,
      title: (i) => i.key,
      document: lifecycle as never,
    });
    try {
      ctrl = new EditorController(createMemoryBackend({}));
      ctrl.start();
      await ctrl.openInput({ kind: "save-report-notebook", key: "notebook:/p/n.ipynb", path: "/p/n.ipynb" });
      const written = new Set<string>();
      await ctrl.saveAll({ written });
      expect(written).toEqual(new Set(["/p/n.ipynb"]));
      // A clean custom document writes nothing and reports nothing.
      written.clear();
      await ctrl.openInput({ kind: "save-report-notebook", key: "notebook:/p/clean.ipynb", path: "/p/clean.ipynb" });
      await ctrl.saveAll({ written });
      expect(written.size).toBe(0);
    } finally {
      stopKind();
    }
  });

  it("adopts a document a comparison window hands over and shows it in a text tab", async () => {
    const backend = createMemoryBackend({ "/p/n.ipynb": "{}\n" });
    const handed = await backend.open("/p/n.ipynb");
    await backend.edit(handed.id, handed.version, [{ from: 0, to: 0, insert: "mine " }]);
    // A notebook editor keeps its own document, loaded from disk, so it would not show the changes.
    const lifecycle = {
      isDirty: () => false,
      flush: async () => {},
      save: async () => {},
      prepareClose: async () => {},
      cancelClose: () => {},
      discard: async () => {},
      close: async () => {},
    };
    const stopKind = registerEditorKind({
      kind: "adopt-test-notebook",
      component: () => null,
      title: (i) => i.key,
      document: lifecycle as never,
    });
    const stopProvider = registerFileEditorProvider({
      id: "adopt-test-notebook",
      resolve: (path) => ({ kind: "adopt-test-notebook", key: `notebook:${path}`, path }),
    });
    const stop = () => {
      stopProvider();
      stopKind();
    };
    try {
      ctrl = new EditorController(backend);
      ctrl.start();
      expect(await ctrl.adoptDocument("/p/n.ipynb", handed.id)).toBe(handed.id);
      await backend.close(handed.id);
      expect(ctrl.manager.get("/p/n.ipynb")?.getMeta().dirty).toBe(true);
      await vi.waitFor(() => expect(findTab(useTabs.getState(), fileKey("/p/n.ipynb"))).not.toBeNull());
      expect(findTab(useTabs.getState(), "notebook:/p/n.ipynb")).toBeNull();
    } finally {
      stop();
    }
  });

  it("reuses the model and tab it holds for a handed-over document, without switching tabs", async () => {
    const backend = createMemoryBackend({ "/p/link.ts": "one\n", "/p/b.ts": "two\n" });
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile("/p/link.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    const held = ctrl.manager.get("/p/link.ts")!;
    const open = vi.spyOn(backend, "open");
    // The comparison window opened the file under another path (a symlink to it).
    expect(await ctrl.adoptDocument("/p/a.ts", held.doc)).toBe(held.doc);
    expect(open).not.toHaveBeenCalled();
    expect(ctrl.manager.get("/p/a.ts")).toBeUndefined();
    expect(findTab(useTabs.getState(), fileKey("/p/a.ts"))).toBeNull();
    expect(ctrl.activePath()).toBe("/p/b.ts");
  });

  it("holds queued and new blur saves across overlapping close prompts", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const slot = ctrl.activeSlot!;
    slot.dispatchLocal({ changes: { from: 0, insert: "two " }, userEvent: "input.type" });
    const save = vi.spyOn(slot.model, "save");
    ctrl.onBlur(slot);
    const resume = ctrl.suspendAutoSave();
    const resumeOther = ctrl.suspendAutoSave();
    resume();
    await new Promise((resolve) => setTimeout(resolve, 0));
    ctrl.onBlur(slot);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(save).not.toHaveBeenCalled();
    resumeOther();
    ctrl.onBlur(slot);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(save).toHaveBeenCalledWith("auto");
  });

  it.each(["before", "during"])("skips a blur queued %s a close decision and resumes on cancel", async (when) => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const slot = ctrl.activeSlot!;
    slot.dispatchLocal({ changes: { from: 0, insert: "two " }, userEvent: "input.type" });
    const save = vi.spyOn(slot.model, "save");
    if (when === "before") ctrl.onBlur(slot);
    const session = await ctrl.prepareClose();
    if (when === "during") ctrl.onBlur(slot);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(save).not.toHaveBeenCalled();
    session.cancel();
    ctrl.onBlur(slot);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(save).toHaveBeenCalledWith("auto");
  });

  it("keeps a dirty file closed with autosave off under the path it was first opened under, and a link that still leads to it rejoins it", async () => {
    useProject.setState({ project: null, settings: { files: { autoSave: false } } as never });
    onTestFinished(() => useProject.setState({ project: null, settings: null }));
    const backend = createMemoryBackend({ "/p/lib/a.ts": "one\n" });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation((path) => open(path === "/p/app/a.ts" ? "/p/lib/a.ts" : path));
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile("/p/lib/a.ts", { focus: false });
    await ctrl.openFile("/p/app/a.ts", { focus: false });
    const linked = ctrl.activeSlot!;
    const model = linked.model;
    await ctrl.closeInput(fileKey("/p/lib/a.ts"));
    linked.dispatchLocal({ changes: { from: 0, insert: "two " }, userEvent: "input.type" });
    await ctrl.closeInput(fileKey("/p/app/a.ts"));
    await new Promise((r) => setTimeout(r, 0));
    expect(ctrl.manager.byId.get(model.doc)).toBe(model);
    expect([...model.paths]).toEqual(["/p/lib/a.ts"]);
    expect(ctrl.manager.get("/p/app/a.ts")).toBeUndefined();
    await ctrl.openFile("/p/app/a.ts", { focus: false });
    expect(ctrl.activeSlot!.model).toBe(model);
    expect(ctrl.activeSlot!.currentState().doc.toString()).toBe("two one\n");
    expect(useDocMeta.getState()["/p/app/a.ts"]?.dirty).toBe(true);
  });

  it("gives a tab opened under another spelling of a path the same document under its own path", async () => {
    const backend = createMemoryBackend({ "/p/lib/a.ts": "one\n" });
    const open = backend.open.bind(backend);
    // The host resolves the link to the file it opened first.
    vi.spyOn(backend, "open").mockImplementation((path) => open(path === "/p/app/a.ts" ? "/p/lib/a.ts" : path));
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile("/p/lib/a.ts", { focus: false });
    const real = ctrl.activeSlot!;
    await ctrl.openFile("/p/app/a.ts", { focus: false });
    const linked = ctrl.activeSlot!;
    expect(real).not.toBe(linked);
    expect(real.model).toBe(linked.model);
    expect(backend.docs.get(real.model.doc)?.refs).toBe(1);
    real.dispatchLocal({ changes: { from: 0, insert: "two " }, userEvent: "input.type" });
    expect(linked.currentState().doc.toString()).toBe("two one\n");
    expect(useDocMeta.getState()["/p/app/a.ts"]?.dirty).toBe(true);
    expect(ctrl.activeInput()?.path).toBe("/p/app/a.ts");
    // Commands on the editor see the document's path, as before.
    expect(ctrl.activePath()).toBe(linked.ctx.path);
    // A comparison window hands the document over: the link's tab already shows it.
    const tabs = () => Object.values(useTabs.getState().panes).flatMap((p) => p.tabs).length;
    const before = tabs();
    expect(await ctrl.adoptDocument("/p/lib/a.ts", real.model.doc)).toBe(real.model.doc);
    await ctrl.closeInput(fileKey("/p/lib/a.ts"));
    expect(await ctrl.adoptDocument("/p/lib/a.ts", linked.model.doc)).toBe(linked.model.doc);
    await new Promise((r) => setTimeout(r, 0));
    expect(tabs()).toBe(before - 1);
    expect(findTab(useTabs.getState(), fileKey("/p/lib/a.ts"))).toBeNull();
  });

  it("drops a handed-over document when the project changes while it opens", async () => {
    const backend = createMemoryBackend({ "/p/a.ts": "one\n" });
    // The comparison window's reference, with changes.
    const handed = await backend.open("/p/a.ts");
    await backend.edit(handed.id, handed.version, [{ from: 0, to: 0, insert: "mine " }]);
    const open = backend.open.bind(backend);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    vi.spyOn(backend, "open").mockImplementation(async (path) => {
      await paused;
      return open(path);
    });
    ctrl = new EditorController(backend);
    ctrl.start();
    const adopting = ctrl.adoptDocument("/p/a.ts", handed.id);
    useProject.setState({ project: { root: "/next", name: "next", settings: {} } as never });
    resume();
    await expect(adopting).rejects.toThrow("project changed");
    await vi.waitFor(() => expect(backend.docs.get(handed.id)?.refs).toBe(1));
    expect(ctrl.manager.get("/p/a.ts")).toBeUndefined();
    expect(findTab(useTabs.getState(), fileKey("/p/a.ts"))).toBeNull();
    useProject.setState({ project: null });
  });

  it("keeps the last text tab's live selection across agent tabs until the file closes", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one", "/p/b.ts": "two" }));
    ctrl.start();
    const chat = (key: string) => ctrl!.openInput({ kind: "agent-session", key });
    await chat("first");
    expect(ctrl.lastTextEditor()).toBeNull();
    await ctrl.openFile("/p/a.ts", { selection: { line: 0, col: 1, endLine: 0, endCol: 3 } });
    await chat("first");
    await chat("second");
    expect(ctrl.activeSlot).toBeNull();
    expect(ctrl.lastTextEditor()?.path).toBe("/p/a.ts");
    expect(ctrl.lastTextEditor()?.state.sliceDoc(1, 3)).toBe("ne");
    expect(ctrl.lastTextEditor()?.state.selection.main).toMatchObject({ from: 1, to: 3 });
    await ctrl.openFile("/p/b.ts", { focus: false });
    await chat("first");
    expect(ctrl.lastTextEditor()?.path).toBe("/p/b.ts");
    expect(ctrl.lastTextEditor()?.state.selection.main.empty).toBe(true);
    await ctrl.closeInput(fileKey("/p/b.ts"));
    await chat("second");
    expect(ctrl.lastTextEditor()).toBeNull();
  });

  it("tracks the selected split independently and drops it on project change", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "abc" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const first = useTabs.getState().activePane;
    ctrl.split(first, "row");
    const second = useTabs.getState().activePane;
    expect(second).not.toBe(first);
    await ctrl.openFile("/p/a.ts", { pane: second, selection: { line: 0, col: 1, endLine: 0, endCol: 2 } });
    await ctrl.openInput({ kind: "agent-session", key: "chat" }, { pane: second });
    expect(ctrl.lastTextEditor()?.state.selection.main).toMatchObject({ from: 1, to: 2 });
    ctrl.focusPane(first);
    ctrl.focusPane(second);
    expect(ctrl.lastTextEditor()?.state.selection.main.empty).toBe(true);
    onTestFinished(() => useProject.setState({ project: null }));
    useProject.setState({ project: { root: "/next", name: "next", settings: {} } as never });
    expect(ctrl.lastTextEditor()).toBeNull();
  });

  it("returns navigation context to the editor when activating a non-text tab", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    setProjectViewLead({ path: "/p/src", dir: true });
    await ctrl.openInput({ kind: "agent-session", key: "task" });
    expect(useProjectViewLead.getState().lead).toBeNull();
  });

  it.skipIf(process.platform !== "win32")(
    "opens one tab for a Windows file seen in native and IPC path spellings",
    async () => {
      const ipcPath = "C:/Users/u/AppData/Local/java-analyzer/sources/stubs/abc/module-info.java";
      const nativePath = "C:\\Users\\u\\AppData\\Local\\java-analyzer\\sources\\stubs\\abc\\module-info.java";
      expect(fileKey(nativePath)).toBe(fileKey(ipcPath));

      ctrl = new EditorController(createMemoryBackend({ [ipcPath]: "module demo {}" }));
      ctrl.start();
      await ctrl.openFile(ipcPath, { focus: false });
      await ctrl.openFile(nativePath, { focus: false });
      const tabs = Object.values(useTabs.getState().panes).flatMap((pane) => pane.tabs);
      expect(tabs).toHaveLength(1);
      expect(findTab(useTabs.getState(), fileKey(nativePath))).not.toBeNull();
    },
  );

  it("only reports reopening the active tab to listeners that ask for it", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one" }));
    ctrl.start();
    const change = vi.fn();
    const reveal = vi.fn();
    const off = ctrl.onActiveInputChange(change);
    const stop = ctrl.onActiveInputChange(reveal, { includeReselect: true });
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/a.ts", { focus: false });
    expect(change).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledTimes(2);
    stop();
    await ctrl.openFile("/p/a.ts", { focus: false });
    expect(reveal).toHaveBeenCalledTimes(2);
    off();
  });

  it("copies an open file's unsaved buffer without saving or retargeting its source", async () => {
    const backend = createMemoryBackend({ "/p/source.txt": "saved\n" });
    ctrl = new EditorController(backend);
    ctrl.start();
    expect(await ctrl.copyAs("/p/not-open.txt", "/p/not-open-copy.txt")).toBeNull();

    await ctrl.openFile("/p/source.txt", { focus: false });
    const sourceTab = useTabs.getState().panes[useTabs.getState().activePane]!.active!;
    const slot = ctrl.slotFor(sourceTab)!;
    slot.dispatchLocal({
      changes: { from: 0, to: slot.currentState().doc.length, insert: "dirty\n" },
      userEvent: "input.type",
    });
    await vi.waitFor(() => expect(slot.model.getMeta().dirty).toBe(true));
    const save = vi.spyOn(backend, "save");

    expect(await ctrl.copyAs("/p/source.txt", "/p/copy.txt")).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(backend.files.get("/p/source.txt")).toBe("saved\n");
    expect(backend.files.get("/p/copy.txt")).toBe("dirty\n");
    expect(ctrl.manager.get("/p/source.txt")?.getMeta()).toMatchObject({ path: "/p/source.txt", dirty: true });
    expect(ctrl.manager.get("/p/copy.txt")).toBeUndefined();
    await expect(ctrl.copyAs("/p/source.txt", "/p/copy.txt")).rejects.toMatchObject({ kind: "alreadyExists" });
  });

  it("goes back to the line a stand-in view shows (Markdown Preview only), not the hidden caret", async () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.md": text, "/p/b.md": "b\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.md", { selection: { line: 45, col: 0 }, focus: false });
    // The preview was scrolled after the file opened; then a link opens another file.
    setShownLine("/p/a.md", 20);
    try {
      await ctrl.openFile("/p/b.md", { focus: false });
      await ctrl.back();
      const slot = ctrl.activeSlot!;
      expect(slot.model.path).toBe("/p/a.md");
      expect(slot.caret().line).toBe(20);
    } finally {
      setShownLine("/p/a.md", null);
    }
  });

  it("preserves explicitly clicked Markdown preview lines over subsequent passive shownLine scroll updates", async () => {
    const text = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.md": text }));
    ctrl.start();
    await ctrl.openFile("/p/a.md", { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    const view = slot.mount(host);
    try {
      setShownLine("/p/a.md", 15);
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.line(21).from),
        userEvent: "select.pointer",
      });
      setShownLine("/p/a.md", 50);
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.line(56).from),
        userEvent: "select.pointer",
      });
      // Passive scroll after clicking must not overwrite the clicked entry on Back/Forward.
      setShownLine("/p/a.md", 50);
      await ctrl.back();
      expect(slot.caret().line).toBe(20);
      await ctrl.forward();
      expect(slot.caret().line).toBe(55);
    } finally {
      setShownLine("/p/a.md", null);
    }
  });

  it("restarts Last Edit Location from the newest edit once the caret moved", async () => {
    const text = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": text }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const slot = ctrl.activeSlot!;
    const view = slot.mount(document.createElement("div"));
    const moveTo = (line: number) =>
      view.dispatch({ selection: EditorSelection.cursor(view.state.doc.line(line + 1).from), userEvent: "select" });
    for (const line of [10, 40]) {
      moveTo(line);
      view.dispatch({ ...view.state.replaceSelection("x"), userEvent: "input.type" });
    }
    moveTo(60);
    await ctrl.lastEditLocation();
    expect(slot.caret().line).toBe(40);
    await ctrl.lastEditLocation();
    expect(slot.caret().line).toBe(10);
    moveTo(70);
    await ctrl.lastEditLocation();
    expect(slot.caret().line).toBe(40);
    await ctrl.lastEditLocation();
    expect(slot.caret().line).toBe(10);
    await ctrl.nextEditLocation();
    expect(slot.caret().line).toBe(40);
  });

  it("goes back to the file whose last tab was just closed, then to the place before it", async () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    ctrl = new EditorController(createMemoryBackend({ "/p/x.ts": "x\n", "/p/a.ts": text }));
    ctrl.start();
    await ctrl.openFile("/p/x.ts", { focus: false });
    await ctrl.openFile("/p/a.ts", { selection: { line: 30, col: 2 }, focus: false });
    await ctrl.closeEverything();
    expect(ctrl.activeSlot).toBeNull();
    await ctrl.back();
    expect(ctrl.activeSlot!.model.path).toBe("/p/a.ts");
    expect(ctrl.activeSlot!.caret()).toMatchObject({ line: 30, col: 2 });
    await ctrl.back();
    expect(ctrl.activeSlot!.model.path).toBe("/p/x.ts");
  });

  it("keeps a diff preview open when a file opens from it, and goes back to the diff", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/x.ts": "x\n", "/p/b.ts": "b\n" }));
    ctrl.start();
    await ctrl.openFile("/p/x.ts", { focus: false });
    const diff = { kind: "diff", key: "diff:/p/a.ts", path: "/p/a.ts" };
    await ctrl.openInput(diff, { preview: true });
    // ⌘/Ctrl-click in the diff: the declaration opens in a tab of its own.
    await ctrl.openFile("/p/b.ts", { focus: false });
    const keys = () => Object.values(useTabs.getState().panes).flatMap((p) => p.tabs.map((t) => t.input.key));
    expect(keys()).toContain(diff.key);
    await ctrl.back();
    expect(ctrl.activeInput()?.key).toBe(diff.key);
    await ctrl.back();
    expect(ctrl.activeSlot!.model.path).toBe("/p/x.ts");
    await ctrl.forward();
    expect(ctrl.activeInput()?.key).toBe(diff.key);
    // Recent Locations lists text places only.
    expect(ctrl.nav.snapshot().entries.map((e) => e.path)).toEqual(["/p/x.ts", "/p/b.ts"]);
  });

  it("goes back to a diff closed without leaving it first", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const diff = { kind: "diff", key: "diff:/p/a.ts", path: "/p/a.ts" };
    await ctrl.openInput(diff, { preview: true });
    await ctrl.closeEverything();
    await ctrl.back();
    expect(ctrl.activeInput()?.key).toBe(diff.key);
    await ctrl.back();
    expect(ctrl.activeSlot!.model.path).toBe("/p/a.ts");
  });

  it("goes back to a diff where it was left, open or closed", async () => {
    // The diff viewer gives the input that reopens it at its caret.
    const dispose = registerEditorKind({
      kind: "diff",
      title: () => "diff",
      component: () => null,
      navigationInput: (input) => ({ ...input, data: { line: 7 } }),
    });
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/b.ts": "b\n" }));
      ctrl.start();
      const diff = { kind: "diff", key: "diff:/p/a.ts", path: "/p/a.ts", data: { line: null } };
      await ctrl.openInput(diff, { preview: true });
      await ctrl.openFile("/p/b.ts", { focus: false });
      // Still open, it shows afresh when activated: at the caret too.
      await ctrl.back();
      expect(ctrl.activeInput()).toMatchObject({ key: diff.key, data: { line: 7 } });
      await ctrl.forward();
      await ctrl.closeInput(diff.key);
      await ctrl.back();
      expect(ctrl.activeInput()).toMatchObject({ key: diff.key, data: { line: 7 } });
    } finally {
      dispose();
    }
  });

  it("opens a diff of a .class file as the diff, not the resolved class tab", async () => {
    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();
    const resolve = vi.spyOn(commands, "lspResolveClassFile");
    const diff = { kind: "diff", key: "diff:/p/A.class", path: "/p/A.class" };
    try {
      await ctrl.openInput(diff, { preview: true });
      expect(ctrl.activeInput()?.key).toBe(diff.key);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });

  it("gives the keyboard to the next tab when the focused one closes", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a\n", "/p/b.ts": "b\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const first = ctrl.activeSlot!;
    await ctrl.openFile("/p/b.ts", { focus: false });
    const second = ctrl.activeSlot!;
    const hosts = [document.createElement("div"), document.createElement("div")];
    document.body.append(...hosts);
    try {
      const a = first.mount(hosts[0]!);
      ctrl.onMounted(first);
      const b = second.mount(hosts[1]!);
      ctrl.onMounted(second);
      b.focus();
      expect(b.hasFocus).toBe(true);
      await ctrl.closeActiveTab();
      expect(a.hasFocus).toBe(true);
    } finally {
      hosts.forEach((h) => h.remove());
    }
  });

  it("autosaves on blur, but not while focus is in a popup over the editor", async () => {
    const backend = createMemoryBackend({ "/p/a.c": "int main() {\n    \n}\n" });
    const save = vi.spyOn(backend, "save");
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile("/p/a.c", { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    const popup = document.createElement("div");
    popup.setAttribute("data-popup", "");
    const popupList = document.createElement("button");
    popup.appendChild(popupList);
    const elsewhere = document.createElement("button");
    document.body.append(host, popup, elsewhere);
    try {
      const view = slot.mount(host);
      ctrl.onMounted(slot);
      const type = () => view.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
      // Into a popup (⌥↵ intentions): nothing is saved while it is open.
      view.focus();
      type();
      popupList.focus();
      await new Promise((r) => setTimeout(r, 20));
      expect(save).not.toHaveBeenCalled();
      // Back to the editor (popup closed): still nothing.
      view.focus();
      await new Promise((r) => setTimeout(r, 20));
      expect(save).not.toHaveBeenCalled();
      // From the popup elsewhere: saved then.
      popupList.focus();
      await new Promise((r) => setTimeout(r, 20));
      elsewhere.focus();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      // Straight elsewhere: saved.
      view.focus();
      type();
      elsewhere.focus();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    } finally {
      host.remove();
      popup.remove();
      elsewhere.remove();
    }
  });

  it("leaves modified Enter to a non-text editor after switching from a focused file", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\ntwo\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    ctrl.onMounted(slot);
    view.focus();
    await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));

    const splitLine = vi.fn();
    const dispose = registerActions([
      {
        id: "code.splitLine",
        title: "Split Line",
        when: TEXT_WHEN,
        run: splitLine,
      },
    ]);
    const uninstall = installKeyboardDispatcher(window);
    const message = document.createElement("textarea");
    const send = vi.fn();
    message.addEventListener("keydown", send);
    try {
      await ctrl.openInput({ kind: "agent-session", key: "task" });
      slot.unmount();
      host.appendChild(message);
      message.focus();
      message.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(splitLine).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(getContext().editorTextFocus).toBe(false);

      await ctrl.openFile("/p/a.ts", { focus: false });
      const reopened = slot.mount(host);
      ctrl.onMounted(slot);
      reopened.focus();
      await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));
      reopened.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(splitLine).toHaveBeenCalledOnce();
    } finally {
      uninstall();
      dispose();
      slot.unmount();
      host.remove();
    }
  });

  it("updates the caret status synchronously on programmatic selection changes", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\ntwo\nthree\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const s = useTabs.getState();
    const slot = ctrl.slotFor(s.panes[s.activePane]!.active!)!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    ctrl.onMounted(slot);
    view.dispatch({ selection: { anchor: 6 } });
    expect(useEditorStatus.getState().status).toMatchObject({ path: "/p/a.ts", line: 1, col: 2, offset: 6 });
    view.dispatch({ selection: { anchor: 4, head: 9 } });
    expect(useEditorStatus.getState().status).toMatchObject({ line: 2, col: 1, selectedChars: 5, selectedLines: 1 });
    slot.unmount();
    host.remove();
  });

  it("reconfigures open editors when Distraction Free Mode toggles", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\ntwo\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const s = useTabs.getState();
    const slot = ctrl.slotFor(s.panes[s.activePane]!.active!)!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    expect(view.dom.querySelector(".cm-lineNumbers")).not.toBeNull();
    setDistractionFree(true);
    expect(view.dom.querySelector(".cm-lineNumbers")).toBeNull();
    expect(view.dom.classList.contains("cm-openidea-distractionFree")).toBe(true);
    setDistractionFree(false);
    expect(view.dom.querySelector(".cm-lineNumbers")).not.toBeNull();
    expect(view.dom.classList.contains("cm-openidea-distractionFree")).toBe(false);
    resetDistractionFree();
    slot.unmount();
    host.remove();
  });

  it("lists open file paths across panes", async () => {
    ctrl = new EditorController(createMemoryBackend());
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false, side: true });
    await ctrl.openFile("/p/a.ts", { focus: false, side: true });
    expect(openFilePaths(useTabs.getState())).toEqual(["/p/a.ts", "/p/b.ts"]);
  });

  it("opens a copy of a tab in the opposite group, splitting when there is none", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    const paths = (paneId: string) => useTabs.getState().panes[paneId]!.tabs.map((t) => t.input.path);
    const first = useTabs.getState().activePane;
    const tabA = useTabs.getState().panes[first]!.tabs[0]!.id;
    ctrl.openInOpposite(first, tabA);
    const second = useTabs.getState().activePane;
    expect(second).not.toBe(first);
    expect(paths(second)).toEqual(["/p/a.ts"]);
    ctrl.openInOpposite(first, useTabs.getState().panes[first]!.tabs[1]!.id);
    expect(paths(second)).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(paths(first)).toEqual(["/p/a.ts", "/p/b.ts"]);
  });

  it("closes read-only tabs and keeps a preview tab open from the tab menu", async () => {
    useProject.setState({ settings: { editor: { tabs: { previewTab: true } } } });
    onTestFinished(() => useProject.setState({ project: null, settings: null }));
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "", "/p/c.ts": "" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    await ctrl.openFile("/p/c.ts", { focus: false, preview: true });
    const pane = () => useTabs.getState().panes[useTabs.getState().activePane]!;
    const labels = () => resolveMenuItems(ctrl!.tabMenu(pane().id, pane().tabs[2]!)).map((i) => i.label);
    expect(labels()).toContain("Keep Tab Open");
    expect(labels()).not.toContain("Close All Read-Only Tabs");
    ctrl.keepTab(pane().id, pane().tabs[2]!.id);
    expect(pane().tabs[2]!.preview).toBe(false);
    useDocMeta.setState({ "/p/b.ts": { ...useDocMeta.getState()["/p/b.ts"]!, readOnly: true } });
    expect(labels()).toContain("Close All Read-Only Tabs");
    await ctrl.closeReadOnly(pane().id);
    expect(pane().tabs.map((t) => t.input.path)).toEqual(["/p/a.ts", "/p/c.ts"]);
  });

  it("reopens the last closed tab from the tab menu, disabled when there is none to reopen", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    const dispose = registerActions([
      { id: "editor.reopenClosedTab", title: "Reopen Closed Tab", run: () => ctrl!.reopenClosed() },
    ]);
    onTestFinished(dispose);
    const pane = () => useTabs.getState().panes[useTabs.getState().activePane]!;
    const items = () => resolveMenuItems(ctrl!.tabMenu(pane().id, pane().tabs[0]!));
    const reopen = () => items().find((i) => i.label === "Reopen Closed Tab");
    expect(reopen()?.disabled).toBe(true);
    // IDEA's EditorTabPopupMenu: after Configure Editor Tabs…, in its own group.
    const raw = ctrl.tabMenu(pane().id, pane().tabs[0]!);
    const at = raw.findIndex((i) => "label" in i && i.label === "Configure Editor Tabs…");
    expect(raw.slice(at + 1, at + 4).map((i) => ("action" in i ? i.action : i.kind))).toEqual([
      "separator",
      "editor.reopenClosedTab",
      "separator",
    ]);

    await ctrl.closeTab(pane().id, pane().tabs[1]!.id);
    expect(reopen()?.disabled).toBe(false);
    reopen()!.run!();
    await vi.waitFor(() => expect(pane().tabs.map((t) => t.input.path)).toEqual(["/p/a.ts", "/p/b.ts"]));
    expect(reopen()?.disabled).toBe(true);

    // The closed file was opened again by other means: nothing left to reopen.
    await ctrl.closeTab(pane().id, pane().tabs[1]!.id);
    await ctrl.openFile("/p/b.ts", { focus: false });
    expect(reopen()?.disabled).toBe(true);
  });

  it("offers Rename on a renamable tab and not on a file tab", async () => {
    const dispose = registerEditorKind({
      kind: "renamable",
      component: () => null,
      title: () => "Alpha",
      rename: () => undefined,
    });
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      await ctrl.openInput({ kind: "renamable", key: "k" }, { focus: false });
      const pane = () => useTabs.getState().panes[useTabs.getState().activePane]!;
      const session = pane().tabs.find((t) => t.input.kind === "renamable")!;
      const file = pane().tabs.find((t) => t.input.kind === "file")!;
      expect(ctrl!.tabMenu(pane().id, file).some((i) => "label" in i && i.label === "Rename…")).toBe(false);
      const item = ctrl!.tabMenu(pane().id, session).find((i) => "label" in i && i.label === "Rename…");
      if (!item || !("run" in item) || !item.run) throw new Error("Rename is missing");
      item.run();
      expect(useTabRename.getState().target).toMatchObject({ paneId: pane().id, tabId: session.id });
    } finally {
      dispose();
    }
  });

  it("offers the project view's File Color submenu through actions", async () => {
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: false, settings: {} } as never,
      settings: {} as never,
    });
    ipc.isTauri.mockReturnValue(true);
    const disposeActions = registerProjectActions();
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "", "/elsewhere/c.ts": "" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      const pane = () => useTabs.getState().panes[useTabs.getState().activePane]!;
      const raw = ctrl!.tabMenu(pane().id, pane().tabs[0]!);
      const entry = raw.find((i) => "label" in i && i.label === "File Color");
      expect(entry).toBeDefined();
      const items = resolveMenuItems((entry as { submenu: typeof raw }).submenu);
      expect(items.filter((i) => i.kind === "item").map((i) => i.label)).toEqual([
        "Blue",
        "Green",
        "Orange",
        "Rose",
        "Violet",
        "Yellow",
        "Gray",
        "Edit File Colors…",
      ]);
      items.find((i) => i.label === "Blue")!.run!();
      await vi.waitFor(() => expect(ipc.settingsSet).toHaveBeenCalledTimes(2));
      expect(ipc.settingsSet).toHaveBeenNthCalledWith(1, "project", "scopes", expect.stringContaining('"file:a.ts"'));
      expect(ipc.settingsSet).toHaveBeenNthCalledWith(2, "project", "fileColors", expect.stringContaining("blue"));
      // A file outside the project has no File Color, as in the project view.
      await ctrl.openFile("/elsewhere/c.ts", { focus: false });
      const outside = pane().tabs.find((t) => t.input.path === "/elsewhere/c.ts")!;
      expect(ctrl.tabMenu(pane().id, outside).some((i) => "label" in i && i.label === "File Color")).toBe(false);
      ipc.isTauri.mockReturnValue(false);
      useProject.setState({ project: null, settings: null });
    } finally {
      disposeActions();
    }
  });
  it("keeps editor tabs and unsaved documents through attach and detach", async () => {
    const settings = {};
    useProject.setState({
      project: { root: "/attach-a", name: "A", trusted: true, isGit: false, settings },
      settings,
      lightEdit: false,
    });
    ctrl = new EditorController(createMemoryBackend({ "/attach-a/one.txt": "one", "/attach-a/two.txt": "two" }));
    ctrl.start();
    await ctrl.openFile("/attach-a/one.txt", { focus: false, preview: false });
    await ctrl.openFile("/attach-a/two.txt", { focus: false, preview: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    const view = slot.mount(host);
    ctrl.onMounted(slot);
    view.dispatch({ changes: { from: 0, insert: "unsaved " }, userEvent: "input.type" });
    const tabs = useTabs.getState();
    useProject.setState({
      project: {
        root: "/attach-a",
        name: "A, attach-b",
        trusted: true,
        isGit: false,
        settings,
        workspace: { version: 1, name: "A", projects: ["/attach-a", "/attach-b"] },
      },
    });
    expect(useTabs.getState()).toBe(tabs);
    expect(ctrl.activeSlot).toBe(slot);
    expect(view.state.doc.toString()).toContain("unsaved ");
    expect(openFilePaths(useTabs.getState())).toEqual(["/attach-a/one.txt", "/attach-a/two.txt"]);
    useProject.setState({ project: { root: "/attach-a", name: "A", trusted: true, isGit: false, settings } });
    expect(useTabs.getState()).toBe(tabs);
    expect(ctrl.activeSlot).toBe(slot);
    expect(view.state.doc.toString()).toContain("unsaved ");
    host.remove();
    useProject.setState({ project: null });
  });

  it("reopens the LightEdit files the next time a window switches to LightEdit", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/x/a.txt": "a", "/y/b.md": "b" }));
    ctrl.start();
    useProject.setState({ lightEdit: true });
    await ctrl.openFile("/x/a.txt", { focus: false });
    await ctrl.openFile("/y/b.md", { focus: false });
    // The LightEdit window closes with its tabs open.
    useProject.setState({ lightEdit: false });
    expect(openFilePaths(useTabs.getState())).toEqual([]);
    useProject.setState({ lightEdit: true });
    await vi.waitFor(() => expect(openFilePaths(useTabs.getState())).toEqual(["/x/a.txt", "/y/b.md"]));
    // Clearing the session must not resurrect its other files on the next explicit open.
    await ctrl.closeEverything();
    useProject.setState({ lightEdit: false });
    useProject.setState({ lightEdit: true });
    await ctrl.openFile("/x/a.txt", { focus: false });
    expect(openFilePaths(useTabs.getState())).toEqual(["/x/a.txt"]);
    useProject.setState({ lightEdit: false });
  });

  it("opens a file requested while the LightEdit session is being restored", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/x/a.txt": "a", "/y/b.md": "b", "/z/launch.lua": "l" }));
    ctrl.start();
    useProject.setState({ lightEdit: true });
    await ctrl.openFile("/x/a.txt", { focus: false });
    await ctrl.openFile("/y/b.md", { focus: false });
    useProject.setState({ lightEdit: false });
    // A launch with a file path: LightEdit starts and the file opens before the old tabs are back.
    useProject.setState({ lightEdit: true });
    await ctrl.openFile("/z/launch.lua", { focus: false });
    expect(openFilePaths(useTabs.getState())).toEqual(["/x/a.txt", "/y/b.md", "/z/launch.lua"]);
    const s = useTabs.getState();
    const active = s.panes[s.activePane]!;
    expect(active.tabs.find((t) => t.id === active.active)?.input.path).toBe("/z/launch.lua");
    await ctrl.closeEverything();
    useProject.setState({ lightEdit: false });
  });

  it("closes a tab by its input key", async () => {
    ctrl = new EditorController(createMemoryBackend());
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    const key = Object.values(useTabs.getState().panes)
      .flatMap((p) => p.tabs)
      .find((t) => t.input.path === "/p/b.ts")!.input.key;
    await ctrl.closeInput(key);
    expect(openFilePaths(useTabs.getState())).toEqual(["/p/a.ts"]);
  });

  // Go to Source Definition is vtsls': only in JavaScript and TypeScript files.
  it.each([
    ["/p/a.ts", ["navigate.sourceDefinition"]],
    ["/p/a.py", []],
  ])("offers Find Usages immediately before Go To in the editor context menu (%s)", async (path, typescript) => {
    ctrl = new EditorController(createMemoryBackend({ [path]: "one\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    try {
      ctrl.onContextMenu(slot, new MouseEvent("contextmenu"));
      const items = useContextMenuStore.getState().menu!.items;
      const goTo = items.findIndex((item) => "label" in item && item.label === "Go To");
      expect(items[goTo - 1]).toEqual({ kind: "action", action: "find.usages", label: "Find Usages" });
      const submenu = resolveMenuItems(items).find((item) => item.label === "Go To")!.submenu!;
      expect(submenu.map((item) => (item.kind === "action" ? item.action : "-"))).toEqual([
        "navigate.declaration",
        "navigate.implementation",
        "navigate.typeDeclaration",
        ...typescript,
        "navigate.superMethod",
        "navigate.relatedSymbol",
        "navigate.gotoTest",
        "-",
        "navigate.callHierarchy",
        "navigate.typeHierarchy",
        "navigate.methodHierarchy",
      ]);
    } finally {
      hideContextMenu();
      slot.unmount();
      host.remove();
    }
  });

  it("passes the selected line range, and no line for a caret, to Copy Agent Reference", async () => {
    const path = "/p/a.ts";
    ctrl = new EditorController(createMemoryBackend({ [path]: "first\nsecond\nthird\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    try {
      for (const [selection, lines] of [
        // A caret alone gives a plain path (#11195).
        [{ anchor: 7 }, undefined],
        [
          { anchor: 0, head: 13 },
          { from: 1, to: 2 },
        ],
      ] as const) {
        view.dispatch({ selection });
        ctrl.onContextMenu(slot, new MouseEvent("contextmenu"));
        const copy = useContextMenuStore
          .getState()
          .menu!.items.find((item) => "label" in item && item.label === "Copy / Paste Special");
        expect(copy).toMatchObject({
          submenu: expect.arrayContaining([
            expect.objectContaining({ action: "agents.copyAgentReference", arg: [{ path, lines }] }),
          ]),
        });
      }
    } finally {
      hideContextMenu();
      slot.unmount();
      host.remove();
    }
  });

  it("offers the copy format Rich-Text Copy doesn't give in Copy / Paste Special", async () => {
    const path = "/p/a.ts";
    ctrl = new EditorController(createMemoryBackend({ [path]: "first\nsecond\nthird\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    const settings = useProject.getState().settings;
    const special = (richTextCopy: boolean, selection: EditorSelection) => {
      useProject.setState({ settings: { editor: { general: { richTextCopy } } } as never });
      view.dispatch({ selection });
      ctrl!.onContextMenu(slot, new MouseEvent("contextmenu"));
      const menu = useContextMenuStore
        .getState()
        .menu!.items.find((item) => "label" in item && item.label === "Copy / Paste Special");
      return (menu as { submenu: { action?: string }[] }).submenu
        .map((item) => item.action)
        .filter((id) => id?.startsWith("code."));
    };
    try {
      const one = EditorSelection.single(0, 5);
      const two = EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(6, 12)]);
      expect(special(true, one)).toEqual(["code.copyAsPlainText", "code.pasteAsPlainText", "code.pasteFromHistory"]);
      expect(special(false, one)).toEqual(["code.copyAsRichText", "code.pasteAsPlainText", "code.pasteFromHistory"]);
      expect(special(true, two)[0]).toBe("code.copyAsPlainText");
      // Rich text is copied from one selection only.
      expect(special(false, two)[0]).toBe("code.pasteAsPlainText");
      expect(special(true, EditorSelection.single(3))[0]).toBe("code.pasteAsPlainText");
      expect(special(false, EditorSelection.single(3))[0]).toBe("code.pasteAsPlainText");
    } finally {
      useProject.setState({ settings });
      hideContextMenu();
      slot.unmount();
      host.remove();
    }
  });

  it("includes copyPasteSpecial menu group contributions in Copy / Paste Special", async () => {
    const path = "/p/api.http";
    ctrl = new EditorController(createMemoryBackend({ [path]: "GET https://example.test/\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const slot = ctrl.activeSlot!;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = slot.mount(host);
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    const dispose = registerMenuGroup({
      id: "test.copyPasteSpecial",
      menus: ["copyPasteSpecial"],
      items: (_menu, ctx) => (ctx.line === 0 ? [{ kind: "action", action: "http.copyAsCurl" }] : []),
    });
    try {
      ctrl.onContextMenu(slot, new MouseEvent("contextmenu"));
      const copy = useContextMenuStore
        .getState()
        .menu!.items.find((item) => "label" in item && item.label === "Copy / Paste Special");
      expect(copy).toMatchObject({
        submenu: expect.arrayContaining([{ kind: "separator" }, { kind: "action", action: "http.copyAsCurl" }]),
      });
    } finally {
      dispose();
      hideContextMenu();
      slot.unmount();
      host.remove();
    }
  });

  it("builds IDEA's editor tab menu", async () => {
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    const ids = [
      "navigate.selectIn",
      "project.revealInFinder",
      "vcs.localHistory",
      "vcs.commit",
      "project.copyAbsolutePath",
      "project.rename",
      "file.settings",
    ];
    const dispose = registerActions(ids.map((id) => ({ id, title: id, run: () => undefined })));
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });
    const s = useTabs.getState();
    const pane = s.panes[s.activePane]!;
    const items = resolveMenuItems(ctrl.tabMenu(pane.id, pane.tabs[0]!));
    expect(items.find((i) => i.label === "Close Tabs to the Left")?.disabled).toBe(true);
    expect(items.find((i) => i.label === "Close Tabs to the Right")?.disabled).toBe(false);
    expect(items.find((i) => i.label === "Pin Tab")!.icon).toBeUndefined();
    expect(items.find((i) => i.label === "Split Right")!.icon).toBe("split");
    const tabMenu = () => ctrl!.tabMenu(pane.id, pane.tabs[0]!);
    const openIn = () => resolveMenuItems(resolveMenuItems(tabMenu()).find((i) => i.label === "Open In")!.submenu!);
    const reveal = "project.revealInFinder|/p/a.ts";
    expect(openIn().map((i) => i.key)).toContain(reveal);
    useRemote.setState({
      session: { target: { kind: "ssh", config: "box" }, root: "/p", host: "box", os: "linux", commands: [] },
    });
    expect(openIn().map((i) => i.key)).not.toContain(reveal);
    useRemote.setState({ session: null });
    dispose();
    useProject.setState({ project: null, settings: null });
  });

  it("lists contributed Copy Path links in the tab menu's chooser like the other copy menus", async () => {
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    const links = registerMenuGroup({
      id: "test.link",
      menus: ["copyPath"],
      items: () => [
        { id: "test.copyLink", label: "GitHub Link", verbatim: true, preview: "https://x/a.ts", run: () => undefined },
      ],
    });
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "", "/p/b.ts": "" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      await ctrl.openFile("/p/b.ts", { focus: false });
      const s = useTabs.getState();
      const pane = s.panes[s.activePane]!;
      // The tab that isn't active: its chooser lists the file's rows, then the contributed ones.
      const other = pane.tabs.find((t) => t.id !== pane.active)!;
      const item = resolveMenuItems(ctrl.tabMenu(pane.id, other)).find((i) => i.label === "Copy Path/Reference…")!;
      expect(item.submenu).toBeUndefined();
      item.run!();
      const popup = useLspPopup.getState().popup;
      expect(popup?.kind === "list" && popup.items.map((i) => i.label)).toEqual([
        "Absolute Path",
        "File Name",
        "Path From Content Root",
        "GitHub Link",
      ]);
    } finally {
      closePopup();
      links();
      useProject.setState({ project: null, settings: null });
    }
  });

  it.each(["editor", "tab"])(
    "offers grouped Git actions in the %s menu and preserves action enablement",
    async (menu) => {
      const groups = [
        ["vcs.commit", "vcs.addToVcs"],
        [
          "vcs.annotate",
          "vcs.showDiff",
          "vcs.compareWithBranch",
          "vcs.compareWithRevision",
          "vcs.compareWithLatest",
          "vcs.showHistory",
          "vcs.showCurrentRevision",
          ...(menu === "editor" ? ["vcs.showHistoryForSelection"] : []),
          "vcs.rollback",
        ],
        ["vcs.push", "vcs.pull", "vcs.fetch"],
        ["vcs.merge", "vcs.rebase"],
        ["vcs.branches", "vcs.newBranch", "vcs.newTag", "vcs.resetHead"],
        ["vcs.stash", "vcs.unstash"],
        ["GitHub", "vcs.manageRemotes", "vcs.clone"],
      ];
      const github = [
        "github.pullRequests",
        "github.createPullRequest",
        "github.checkoutPullRequest",
        "github.openInBrowser",
      ];
      const ids = new Set([...groups.flat().filter((id) => id !== "GitHub"), ...github, "vcs.showHistoryForSelection"]);
      const dispose = registerActions(
        [...ids].map((id) => ({
          id,
          title: id,
          when: id === "vcs.clone" ? undefined : id.startsWith("github.") ? "projectOpen" : "vcsAvailable",
          run: () => undefined,
        })),
      );
      useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\n" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      const slot = ctrl.activeSlot!;
      const host = document.createElement("div");
      document.body.appendChild(host);
      const view = slot.mount(host);
      vi.spyOn(view, "posAtCoords").mockReturnValue(null);
      const items = () => {
        if (menu === "editor") {
          ctrl!.onContextMenu(slot, new MouseEvent("contextmenu"));
          return useContextMenuStore.getState().menu!.items;
        }
        const state = useTabs.getState();
        const pane = state.panes[state.activePane]!;
        return ctrl!.tabMenu(pane.id, pane.tabs[0]!);
      };
      const gitItems = () => resolveMenuItems(items()).find((item) => item.label === "Git")!.submenu!;
      try {
        setContext("projectOpen", true);
        setContext("vcsAvailable", true);
        expect(
          gitItems().map((item) =>
            item.kind === "separator" ? "-" : item.kind === "action" ? item.action : item.label,
          ),
        ).toEqual(groups.flatMap((group, i) => (i ? ["-", ...group] : group)));
        const resolved = resolveMenuItems(gitItems());
        expect(resolved.filter((item) => item.kind === "item").every((item) => !item.disabled)).toBe(true);
        const githubItems = resolved.find((item) => item.label === "GitHub")!.submenu!;
        expect(resolveMenuItems(githubItems).map((item) => item.key)).toEqual(github);
        expect(gitItems()).toContainEqual({
          kind: "action",
          action: "vcs.compareWithBranch",
          arg: "/p/a.ts",
          label: "Compare with Branch…",
        });

        setContext("vcsAvailable", false);
        expect(
          resolveMenuItems(gitItems())
            .filter((item) => item.kind === "item" && item.key.startsWith("vcs.") && item.key !== "vcs.clone")
            .every((item) => item.disabled),
        ).toBe(true);
        expect(resolveMenuItems(gitItems()).find((item) => item.key === "vcs.clone")?.disabled).toBe(false);
        setContext("projectOpen", false);
        expect(resolveMenuItems(githubItems).every((item) => item.disabled)).toBe(true);
      } finally {
        dispose();
        hideContextMenu();
        slot.unmount();
        host.remove();
        useProject.setState({ project: null, settings: null });
        setContext("vcsAvailable", false);
        setContext("projectOpen", false);
      }
    },
  );

  it("scopes the tab menu's Git entries to its file, like the project view does", async () => {
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    const dispose = registerActions(
      ["vcs.commit", "vcs.ignoreShared", "vcs.ignoreLocal"].map((id) => ({ id, title: id, run: () => undefined })),
    );
    try {
      setContext("vcsAvailable", true);
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      const state = useTabs.getState();
      const pane = state.panes[state.activePane]!;
      const git = () => resolveMenuItems(ctrl!.tabMenu(pane.id, pane.tabs[0]!)).find((i) => i.label === "Git")!;
      expect(git().submenu).toContainEqual({
        kind: "action",
        action: "vcs.commit",
        arg: "/p/a.ts",
        label: "Commit File…",
      });
      const gitMenu = git().submenu!;
      expect(
        resolveMenuItems(gitMenu)
          .filter((i) => i.kind === "item")
          .some((i) => i.label === "Add to .gitignore" && i.submenu?.length === 2),
      ).toBe(true);
      setContext("vcsAvailable", false);
    } finally {
      dispose();
      useProject.setState({ project: null, settings: null });
      setContext("vcsAvailable", false);
    }
  });

  it("switches an open image tab to a text tab when a matching text editor wrapper registers", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/arch.diagram.svg": "<svg/>" }));
    ctrl.start();
    await ctrl.openInput({ kind: "image", key: "image:/p/arch.diagram.svg", path: "/p/arch.diagram.svg" });
    expect(openFilePaths(useTabs.getState())).toEqual([]);
    const offWrapper = registerTextEditorWrapper({
      id: "plugin.acme.diagram.canvas",
      matches: (p) => p.endsWith(".diagram.svg"),
      component: () => null,
    });
    try {
      expect(openFilePaths(useTabs.getState())).toEqual(["/p/arch.diagram.svg"]);
      await vi.waitFor(() => expect(ctrl?.activeSlot?.model.path).toBe("/p/arch.diagram.svg"));
    } finally {
      offWrapper();
    }
  });

  it("opens inputs at explicit strip indices or split edges and never clones singleton kinds", async () => {
    let seq = 1;
    const dispose = registerEditorKind({
      kind: "singleton-term",
      component: () => null,
      title: (i) => i.key,
      singleton: true,
      splitInput: () => ({ kind: "singleton-term", key: `singleton-term:${++seq}` }),
    });
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      await ctrl.openFile("/p/b.ts", { focus: false });
      const p1 = useTabs.getState().activePane;

      // Explicit strip index inserts between a.ts and b.ts.
      const term1 = { kind: "singleton-term", key: "singleton-term:1" };
      await ctrl.openInput(term1, { pane: p1, index: 1, focus: false });
      expect(useTabs.getState().panes[p1]!.tabs.map((t) => t.input.key)).toEqual([
        "file:/p/a.ts",
        "singleton-term:1",
        "file:/p/b.ts",
      ]);

      // Splitting a singleton tab opens `splitInput` in the new pane instead of duplicating the key.
      ctrl.activate(p1, useTabs.getState().panes[p1]!.tabs[1]!.id, false);
      ctrl.split(p1, "row");
      await vi.waitFor(() => expect(Object.keys(useTabs.getState().panes)).toHaveLength(2));
      const p2 = Object.keys(useTabs.getState().panes).find((id) => id !== p1)!;
      expect(useTabs.getState().panes[p1]!.tabs.map((t) => t.input.key)).toContain("singleton-term:1");
      expect(useTabs.getState().panes[p2]!.tabs.map((t) => t.input.key)).toEqual(["singleton-term:2"]);

      // Re-opening an already open singleton at an edge moves it into the new split instead of duplicating it.
      await ctrl.openInput(term1, { pane: p2, edge: "bottom", focus: false });
      const allTerm1 = Object.values(useTabs.getState().panes).flatMap((p) =>
        p.tabs.filter((t) => t.input.key === "singleton-term:1"),
      );
      expect(allTerm1).toHaveLength(1);
    } finally {
      dispose();
    }
  });
});

describe("editor action when clauses", () => {
  const editorBehind = { textEditorActive: true, editorTextFocus: false, editorFocus: false, popupOpen: true };

  it.each([
    ["TEXT_WHEN", TEXT_WHEN],
    ["EDITOR_WHEN", EDITOR_WHEN],
  ])("%s runs on the editor from a popup such as Find Action", (_, when) => {
    expect(evaluateWhen(when, { ...editorBehind, toolWindowFocus: false })).toBe(true);
  });

  it.each([
    ["TEXT_WHEN", TEXT_WHEN],
    ["EDITOR_WHEN", EDITOR_WHEN],
  ])("%s leaves keys to a tool window's speed search, e.g. ⌘⌫ to Delete Line", (_, when) => {
    expect(evaluateWhen(when, { ...editorBehind, toolWindowFocus: true })).toBe(false);
  });

  it.each([
    ["TEXT_WHEN", TEXT_WHEN],
    ["EDITOR_WHEN", EDITOR_WHEN],
  ])("%s leaves keys to a focused preview, e.g. ⌥⌘L in Find in Files", (_, when) => {
    expect(evaluateWhen(when, { ...editorBehind, toolWindowFocus: false, embeddedEditorFocus: true })).toBe(false);
  });
});

describe("non-file tabs and split panes in Back / Forward", () => {
  it("keeps the restored caret when a Vim editor regains focus", async () => {
    const from = "/p/caller.ts";
    const to = "/p/callee.ts";
    const source = "import { callee } from './callee';\n\n    callee(123);\n    callee(456);\n";
    const controller = (ctrl = new EditorController(
      createMemoryBackend({ [from]: source, [to]: "export function callee(arg: number) {}" }),
    ));
    controller.start();
    onTestFinished(registerEditorContribution({ id: "vim-jumps", extensions: vimExtension }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const mount = () => {
      const slot = controller.activeSlot!;
      const view = slot.mount(host);
      controller.onMounted(slot);
      view.focus();
      return { slot, view };
    };
    const nextFrame = () => new Promise(requestAnimationFrame);

    await controller.openFile(from);
    const { slot: caller, view } = mount();
    view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 7 }, userEvent: "select.pointer" });
    view.dispatch({ selection: { anchor: view.state.doc.line(4).from + 8 }, userEvent: "select.pointer" });
    await controller.openFile(to, { selection: { line: 0, col: 16 } });
    caller.unmount();
    const { slot: callee } = mount();
    await nextFrame();

    await controller.back();
    callee.unmount();
    mount();
    await nextFrame();
    await nextFrame();
    expect(controller.activePath()).toBe(from);
    expect(caller.caret()).toMatchObject({ line: 3, col: 8 });
  });

  it("skips Vim-only motion when walking IDE Back and Forward", async () => {
    const text = Array.from({ length: 8 }, (_, index) => `line ${index}`).join("\n");
    const controller = (ctrl = new EditorController(createMemoryBackend({ "/p/a.txt": text, "/p/b.txt": text })));
    controller.start();
    onTestFinished(registerEditorContribution({ id: "vim-jumps", extensions: vimExtension }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());

    await controller.openFile("/p/a.txt", { selection: { line: 2, col: 4 }, focus: false });
    await controller.openFile("/p/b.txt", { selection: { line: 1, col: 5 }, focus: false });
    const slot = controller.activeSlot!;
    const view = slot.mount(host);
    controller.onMounted(slot);
    Vim.handleKey(getCM(view)!, "G", "user");
    expect(slot.caret()).toMatchObject({ line: 7, col: 0 });

    await controller.back();
    expect(controller.activePath()).toBe("/p/a.txt");
    expect(controller.activeSlot?.caret()).toMatchObject({ line: 2, col: 4 });
    await controller.forward();
    expect(controller.activePath()).toBe("/p/b.txt");
  });

  it("walks IDE and Vim jumps together with Ctrl+O, Ctrl+I, and Vim counts", async () => {
    const text = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    const controller = (ctrl = new EditorController(createMemoryBackend({ "/p/a.txt": text, "/p/b.txt": text })));
    controller.start();
    onTestFinished(registerEditorContribution({ id: "vim-jumps", extensions: vimExtension }));
    onTestFinished(
      registerActions([
        { id: "vim.jumpBack", title: "Back", run: ({ arg }) => controller.walkVimJumps("back", arg) },
        { id: "vim.jumpForward", title: "Forward", run: ({ arg }) => controller.walkVimJumps("forward", arg) },
      ]),
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const mount = () => {
      const slot = controller.activeSlot!;
      const view = slot.mount(host);
      controller.onMounted(slot);
      view.focus();
      return getCM(view)!;
    };
    const place = () => ({ path: controller.activePath(), ...controller.activeSlot?.caret() });
    const waitForPlace = (path: string, line: number, col: number) =>
      vi.waitFor(() => expect(place()).toMatchObject({ path, line, col }));

    await controller.openFile("/p/a.txt", { selection: { line: 1, col: 5 }, focus: false });
    const a = mount();
    Vim.handleKey(a, "G", "user");
    expect(place()).toMatchObject({ path: "/p/a.txt", line: 7, col: 0 });
    Vim.handleKey(a, "2", "user");
    Vim.handleKey(a, "G", "user");
    expect(place()).toMatchObject({ path: "/p/a.txt", line: 1, col: 0 });

    await controller.openFile("/p/b.txt", { selection: { line: 2, col: 3 }, focus: false });
    const b = mount();
    Vim.handleKey(b, "<C-o>", "user");
    await waitForPlace("/p/a.txt", 1, 0);
    Vim.handleKey(a, "2", "user");
    Vim.handleKey(a, "<C-o>", "user");
    await waitForPlace("/p/a.txt", 1, 5);
    Vim.handleKey(a, "3", "user");
    Vim.handleKey(a, "<C-i>", "user");
    await waitForPlace("/p/b.txt", 2, 3);

    let releaseNavigation!: () => void;
    const navigationGate = new Promise<void>((resolve) => {
      releaseNavigation = resolve;
    });
    const openFile = controller.openFile.bind(controller);
    const delayed = vi.spyOn(controller, "openFile").mockImplementationOnce(async (...args) => {
      await navigationGate;
      return openFile(...args);
    });
    onTestFinished(releaseNavigation);
    Vim.handleKey(b, "<C-o>", "user");
    Vim.handleKey(b, "<C-o>", "user");
    await vi.waitFor(() => expect(delayed).toHaveBeenCalledTimes(1));
    releaseNavigation();
    await waitForPlace("/p/a.txt", 7, 0);
    expect(controller.nav.snapshot().entries.map(({ path }) => path)).toEqual(["/p/a.txt", "/p/b.txt"]);
  });

  it("navigates back and forward across text files and non-path custom tabs while keeping Recent Locations text-only", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\ntwo\n", "/p/b.ts": "three\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const chat = { kind: "agent-session", key: "agent:task-1", data: { task: "task-1" } };
    const cli = { kind: "cli", key: "cli:term-1", data: { name: "Local", command: "" } };
    await ctrl.openInput(chat, { focus: false });
    await ctrl.openInput(cli, { focus: false });
    await ctrl.openFile("/p/b.ts", { focus: false });

    await ctrl.back();
    expect(ctrl.activeInput()?.key).toBe(cli.key);
    await ctrl.back();
    expect(ctrl.activeInput()?.key).toBe(chat.key);
    await ctrl.back();
    expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");

    await ctrl.forward();
    expect(ctrl.activeInput()?.key).toBe(chat.key);
    await ctrl.forward();
    expect(ctrl.activeInput()?.key).toBe(cli.key);
    await ctrl.forward();
    expect(ctrl.activeSlot?.model.path).toBe("/p/b.ts");

    expect(ctrl.nav.snapshot().entries.map((e) => e.path)).toEqual(["/p/a.ts", "/p/b.ts"]);
  });

  it("skips stale entries via canNavigate and collapses duplicates exposed by skipping them", async () => {
    let taskExists = true;
    const disposeTask = registerEditorKind({
      kind: "ephemeral-task",
      title: () => "Task",
      component: () => null,
      canNavigate: (_input, open) => open || taskExists,
    });
    const disposeCli = registerEditorKind({
      kind: "ephemeral-cli",
      title: () => "Terminal",
      component: () => null,
      canNavigate: (_input, open) => open,
    });
    try {
      ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a\n", "/p/b.ts": "b\n" }));
      ctrl.start();
      await ctrl.openFile("/p/a.ts", { focus: false });
      const task = { kind: "ephemeral-task", key: "ephemeral:task-1" };
      const cli = { kind: "ephemeral-cli", key: "ephemeral:cli-1" };
      await ctrl.openInput(task, { focus: false });
      await ctrl.openFile("/p/b.ts", { focus: false });
      await ctrl.openInput(cli, { focus: false });
      await ctrl.closeInput(cli.key);
      await ctrl.closeInput(task.key);
      taskExists = false;

      // Closing cli activated b.ts; Back skips both closed cli and deleted task and lands directly on a.ts.
      expect(ctrl.activeSlot?.model.path).toBe("/p/b.ts");
      await ctrl.back();
      expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");
      await ctrl.forward();
      expect(ctrl.activeSlot?.model.path).toBe("/p/b.ts");
    } finally {
      disposeTask();
      disposeCli();
    }
  });

  it("tracks split panes for both text and non-text tabs, and does not duplicate a moved tab", async () => {
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a\n", "/p/b.ts": "b\n" }));
    ctrl.start();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const p1 = useTabs.getState().activePane;

    // Splitting duplicates a.ts into p2; Back / Forward returns to the recorded pane.
    ctrl.split(p1, "row");
    await vi.waitFor(() => expect(Object.keys(useTabs.getState().panes)).toHaveLength(2));
    const p2 = Object.keys(useTabs.getState().panes).find((id) => id !== p1)!;
    const p2Tab = useTabs.getState().panes[p2]!.active!;
    await ctrl.ensureSlot(p2Tab);
    expect(useTabs.getState().activePane).toBe(p2);

    // Open a non-text tab in p2, then focus back into p1 via focusPane (simulating clicking the inactive pane).
    const chat = { kind: "agent-session", key: "agent:task-1", data: { task: "task-1" } };
    await ctrl.openInput(chat, { pane: p2, focus: false });
    expect(useTabs.getState().activePane).toBe(p2);

    ctrl.focusPane(p1);
    expect(useTabs.getState().activePane).toBe(p1);
    ctrl.focusPane(p2);
    expect(useTabs.getState().activePane).toBe(p2);

    await ctrl.back();
    expect(useTabs.getState().activePane).toBe(p1);
    expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");

    await ctrl.back();
    expect(useTabs.getState().activePane).toBe(p2);
    expect(ctrl.activeInput()?.key).toBe(chat.key);

    await ctrl.back();
    expect(useTabs.getState().activePane).toBe(p2);
    expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");

    await ctrl.back();
    expect(useTabs.getState().activePane).toBe(p1);
    expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");

    // Moving a tab to the opposite pane keeps Back immediate and avoids duplicating the tab in its old pane.
    await ctrl.openFile("/p/b.ts", { pane: p1, focus: false });
    const bTabId = useTabs.getState().panes[p1]!.active!;
    ctrl.moveToOpposite(p1, bTabId);
    expect(useTabs.getState().activePane).toBe(p2);
    await ctrl.back();
    expect(useTabs.getState().activePane).toBe(p1);
    expect(ctrl.activeSlot?.model.path).toBe("/p/a.ts");
    await ctrl.forward();
    expect(useTabs.getState().activePane).toBe(p2);
    expect(ctrl.activeSlot?.model.path).toBe("/p/b.ts");
    expect(useTabs.getState().panes[p1]!.tabs.some((t) => t.input.path === "/p/b.ts")).toBe(false);
  });

  it("keeps forced edge splits (splitRight / splitBottom / splitLeft) creating a new split even when a neighbor exists", async () => {
    // Web-tab kinds are NOT globally singleton; forced edge splits always create a new split group.
    const dispose = registerEditorKind({
      kind: "plugin-web-tab-test",
      component: () => null,
      title: (input) => input.key,
      keepAlive: true,
    });
    onTestFinished(dispose);

    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();

    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "a" }, { focus: false });
    const p1 = useTabs.getState().activePane;

    // First splitRight creates p2.
    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "b" }, { focus: false, edge: "right" });
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(2);

    // Focus back on p1 (which ALREADY has a right neighbor p2) and call edge: "right" -> STILL creates a 3rd split!
    ctrl.focusPane(p1);
    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "c" }, { focus: false, edge: "right" });
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(3);

    // First splitBottom from p1 creates p4 below p1.
    ctrl.focusPane(p1);
    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "d" }, { focus: false, edge: "bottom" });
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(4);

    // Focus back on p1 (which ALREADY has a bottom neighbor) and call edge: "bottom" -> STILL creates a 5th split!
    ctrl.focusPane(p1);
    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "e" }, { focus: false, edge: "bottom" });
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(5);

    // edge: "left" creates a new split on the left even when a left neighbor exists.
    const pRight = Object.keys(useTabs.getState().panes).find((id) => id !== p1)!;
    ctrl.focusPane(pRight);
    await ctrl.openInput({ kind: "plugin-web-tab-test", key: "f" }, { focus: false, edge: "left" });
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(6);
  });

  it("reuses the immediate-right tab group for beside: 'right', splits only when none exists on the right, and relocates singleton tabs without duplicating", async () => {
    // Non-singleton editor kind opting into singleton relocation ONLY via OpenOptions.singleton.
    const dispose = registerEditorKind({
      kind: "slack-web-tab",
      component: () => null,
      title: (input) => input.key,
      keepAlive: true,
    });
    onTestFinished(dispose);

    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();

    const ch = { kind: "slack-web-tab", key: "ch:C1" };
    const th1 = { kind: "slack-web-tab", key: "th:C1:100" };
    const th2 = { kind: "slack-web-tab", key: "th:C1:200" };
    const th3 = { kind: "slack-web-tab", key: "th:C1:300" };
    const file = { kind: "slack-web-tab", key: "file:F1" };
    const besideRight = { focus: false, beside: "right" as const, singleton: true, refreshData: true };

    const allKeys = () => Object.values(useTabs.getState().panes).flatMap((p) => p.tabs.map((t) => t.input.key));
    const paneKeys = (paneId: string) => useTabs.getState().panes[paneId]?.tabs.map((t) => t.input.key) ?? [];

    // 1. Open channel in initial pane p1; no pane to the right -> beside: "right" splits off p2 on the right.
    await ctrl.openInput(ch, { focus: false });
    const p1 = useTabs.getState().activePane;

    await ctrl.openInput(th1, besideRight);
    const panesAfterFirst = Object.keys(useTabs.getState().panes);
    expect(panesAfterFirst).toHaveLength(2);
    const p2 = panesAfterFirst.find((id) => id !== p1)!;
    expect(paneKeys(p1)).toEqual([ch.key]);
    expect(paneKeys(p2)).toEqual([th1.key]);

    // 2. Focus back on p1 and open a second thread beside: "right" -> reuses p2 as a new tab (no 3rd split).
    ctrl.focusPane(p1);
    await ctrl.openInput(th2, besideRight);
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(2);
    expect(paneKeys(p2)).toEqual([th1.key, th2.key]);
    expect(useTabs.getState().activePane).toBe(p2);
    expect(ctrl.activeInput()?.key).toBe(th2.key);

    // 3. From rightmost pane p2, open th3 beside: "right" -> creates a new split p3 to the right (never wraps left to p1).
    await ctrl.openInput(th3, besideRight);
    const panesAfterRightmost = Object.keys(useTabs.getState().panes);
    expect(panesAfterRightmost).toHaveLength(3);
    const p3 = panesAfterRightmost.find((id) => id !== p1 && id !== p2)!;
    expect(paneKeys(p3)).toEqual([th3.key]);

    // 4. From p1 in [p1 | p2 | p3], opening a file beside: "right" goes into immediate-right p2 (not p3).
    ctrl.focusPane(p1);
    await ctrl.openInput(file, besideRight);
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(3);
    expect(paneKeys(p2)).toEqual([th1.key, th2.key, file.key]);

    // 5. Drag th1 out of p2 into p3, then click th1 again from p1 with beside: "right" -> relocates th1
    //    into immediate-right p2 without duplicating it or adding splits.
    const th1TabId = useTabs.getState().panes[p2]!.tabs.find((t) => t.input.key === th1.key)!.id;
    ctrl.moveTab(p2, th1TabId, p3, 0);
    expect(paneKeys(p3)).toEqual([th1.key, th3.key]);

    ctrl.focusPane(p1);
    await ctrl.openInput(th1, besideRight);
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(3);
    expect(useTabs.getState().activePane).toBe(p2);
    expect(ctrl.activeInput()?.key).toBe(th1.key);
    expect(paneKeys(p2)).toEqual([th2.key, file.key, th1.key]);
    expect(paneKeys(p3)).toEqual([th3.key]);
    expect(allKeys().filter((k) => k === th1.key)).toHaveLength(1);

    // 6. Reopening an existing singleton tab refreshes input.data (including explicit null) when refreshData is true,
    //    and preserves stored metadata when refreshData is omitted.
    const fileTabId = useTabs.getState().panes[p2]!.tabs.find((t) => t.input.key === file.key)!.id;
    ctrl.moveTab(p2, fileTabId, p3, 0);
    const beforeTab = useTabs.getState().panes[p3]!.tabs.find((t) => t.input.key === file.key)!;
    const updatedFile = { kind: "slack-web-tab", key: file.key, data: { title: "Canvas v2", params: null } };
    ctrl.focusPane(p1);
    await ctrl.openInput(updatedFile, { focus: false, singleton: true, refreshData: true });
    const afterTab = useTabs.getState().panes[p3]!.tabs.find((t) => t.input.key === file.key)!;
    expect(useTabs.getState().activePane).toBe(p3);
    expect(afterTab.id).toBe(beforeTab.id);
    expect(afterTab.input.data).toEqual({ title: "Canvas v2", params: null });

    // Reopening from p1 with beside: "right" + singleton + refreshData relocates file into p2 AND refreshes data.
    ctrl.focusPane(p1);
    const updatedFile2 = { kind: "slack-web-tab", key: file.key, data: { title: "Canvas v3", params: '{"v":3}' } };
    await ctrl.openInput(updatedFile2, besideRight);
    expect(useTabs.getState().activePane).toBe(p2);
    const afterTab2 = useTabs.getState().panes[p2]!.tabs.find((t) => t.input.key === file.key)!;
    expect(afterTab2.id).toBe(beforeTab.id);
    expect(afterTab2.input.data).toEqual({ title: "Canvas v3", params: '{"v":3}' });

    // Focus-only reopen with partial data (without refreshData) must NOT clobber stored metadata.
    ctrl.focusPane(p1);
    await ctrl.openInput(
      { kind: "slack-web-tab", key: file.key, data: { title: "Partial" } },
      { focus: false, singleton: true },
    );
    const afterPartial = useTabs.getState().panes[p2]!.tabs.find((t) => t.input.key === file.key)!;
    expect(useTabs.getState().activePane).toBe(p2);
    expect(afterPartial.id).toBe(beforeTab.id);
    expect(afterPartial.input.data).toEqual({ title: "Canvas v3", params: '{"v":3}' });
  });

  it("enforces immediate-left and immediate-right placement for beside: 'left' / 'right', creating a split and relocating existing tabs when needed", async () => {
    const dispose = registerEditorKind({
      kind: "slack-web-tab",
      component: () => null,
      title: (input) => input.key,
      keepAlive: true,
    });
    onTestFinished(dispose);

    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();

    const ch = { kind: "slack-web-tab", key: "ch:C1" };
    const th = { kind: "slack-web-tab", key: "th:C1:100" };
    const code = { kind: "slack-web-tab", key: "file:F_CODE" };
    const besideLeft = { focus: false, beside: "left" as const, singleton: true };
    const besideRight = { focus: false, beside: "right" as const, singleton: true };
    const paneKeys = (paneId: string) => useTabs.getState().panes[paneId]?.tabs.map((t) => t.input.key) ?? [];
    const orderedPanes = () => {
      const out: string[] = [];
      const walk = (n: ReturnType<typeof useTabs.getState>["layout"]) =>
        n.kind === "pane" ? out.push(n.paneId) : n.children.forEach(walk);
      walk(useTabs.getState().layout);
      return out;
    };

    // 1. Thread alone in p1, parent channel is CLOSED -> beside: "left" creates a new left split with channel.
    await ctrl.openInput(th, { focus: false });
    const pThread = useTabs.getState().activePane;
    await ctrl.openInput(ch, besideLeft);
    const [left1, right1] = orderedPanes();
    expect(right1).toBe(pThread);
    expect(paneKeys(left1!)).toEqual([ch.key]);
    expect(paneKeys(right1!)).toEqual([th.key]);
    expect(useTabs.getState().activePane).toBe(left1);

    // 2. Clicking channel again from thread when channel is already immediate-left -> focuses in place (no new split).
    ctrl.focusPane(right1!);
    await ctrl.openInput(ch, besideLeft);
    expect(orderedPanes()).toEqual([left1, right1]);
    expect(useTabs.getState().activePane).toBe(left1);

    // 3. Reversed layout [Thread | Channel] -> clicking channel from Thread with beside: "left"
    //    creates a new split on the left and moves Channel there (collapsing the old right pane).
    ctrl.focusPane(left1!);
    await ctrl.openInput(code, { focus: false }); // left1 now has [ch, code]
    const thTabId = useTabs.getState().panes[right1!]!.tabs[0]!.id;
    const chTabId = useTabs.getState().panes[left1!]!.tabs.find((t) => t.input.key === ch.key)!.id;
    ctrl.moveTab(left1!, chTabId, right1!, 1);
    ctrl.moveTab(right1!, thTabId, left1!, 1);
    expect(paneKeys(left1!)).toEqual([code.key, th.key]);
    expect(paneKeys(right1!)).toEqual([ch.key]);

    ctrl.focusPane(left1!);
    await ctrl.openInput(ch, besideLeft);
    const panesAfterReversed = orderedPanes();
    expect(panesAfterReversed).toHaveLength(2);
    expect(paneKeys(panesAfterReversed[0]!)).toEqual([ch.key]);
    expect(paneKeys(panesAfterReversed[1]!)).toEqual([code.key, th.key]);
    expect(useTabs.getState().activePane).toBe(panesAfterReversed[0]);

    // 4. Thread and Channel in the SAME pane -> from Channel, beside: "right" moves Thread into right pane.
    const currentLeft = panesAfterReversed[0]!;
    const currentRight = panesAfterReversed[1]!;
    const thId2 = useTabs.getState().panes[currentRight]!.tabs.find((t) => t.input.key === th.key)!.id;
    ctrl.moveTab(currentRight, thId2, currentLeft, 1);
    ctrl.focusPane(currentLeft);
    await ctrl.openInput(ch, { focus: false });
    await ctrl.openInput(th, besideRight);
    expect(useTabs.getState().activePane).toBe(currentRight);
    expect(paneKeys(currentLeft)).toEqual([ch.key]);
    expect(paneKeys(currentRight)).toEqual([code.key, th.key]);

    // 5. Sole tab in its pane calling beside on itself stays put (never vacates caller pane).
    ctrl.focusPane(currentLeft);
    await ctrl.openInput(ch, besideRight);
    expect(useTabs.getState().activePane).toBe(currentLeft);
    expect(paneKeys(currentLeft)).toEqual([ch.key]);

    // 6. Moving a pinned tab via `beside` preserves pinned ordering ahead of unpinned tabs.
    const pinnedTab = { kind: "slack-web-tab", key: "th:C1:pinned" };
    await ctrl.openInput(pinnedTab, { focus: false, pinned: true });
    expect(useTabs.getState().panes[currentLeft]!.tabs.find((t) => t.input.key === pinnedTab.key)?.pinned).toBe(true);
    await ctrl.openInput(pinnedTab, besideRight);
    const rightTabs = useTabs.getState().panes[currentRight]!.tabs;
    expect(rightTabs[0]!.input.key).toBe(pinnedTab.key);
    expect(rightTabs[0]!.pinned).toBe(true);

    // 7. Cross-pane duplicate from a legacy restored session: relocating with refreshData updates the surviving tab.
    const dupKey = "th:C1:legacy-dup";
    const sWithDup = useTabs.getState();
    const leftPane = sWithDup.panes[currentLeft]!;
    const rightPane = sWithDup.panes[currentRight]!;
    useTabs.setState(
      {
        ...sWithDup,
        activePane: currentLeft,
        panes: {
          ...sWithDup.panes,
          [currentLeft]: {
            ...leftPane,
            tabs: [
              ...leftPane.tabs,
              {
                id: "dup-src",
                input: { kind: "slack-web-tab", key: dupKey, data: { v: 1 } },
                preview: false,
                pinned: false,
              },
            ],
          },
          [currentRight]: {
            ...rightPane,
            tabs: [
              ...rightPane.tabs,
              {
                id: "dup-dst",
                input: { kind: "slack-web-tab", key: dupKey, data: { v: 1 } },
                preview: false,
                pinned: false,
              },
            ],
          },
        },
      },
      true,
    );
    await ctrl.openInput(
      { kind: "slack-web-tab", key: dupKey, data: { v: 2 } },
      { focus: false, beside: "right", singleton: true, refreshData: true },
    );
    const surviving = useTabs.getState().panes[currentRight]!.tabs.find((t) => t.input.key === dupKey)!;
    expect(surviving.id).toBe("dup-dst");
    expect(surviving.input.data).toEqual({ v: 2 });
    expect(useTabs.getState().panes[currentLeft]!.tabs.some((t) => t.input.key === dupKey)).toBe(false);

    // 8. Stale (superseded) beside reopen must leave layout and placement unchanged and not override newer active tab.
    ctrl.focusPane(currentLeft);
    const layoutBefore = useTabs.getState().layout;
    const thPaneBefore = findTab(useTabs.getState(), th.key)?.paneId;
    const staleReopen = ctrl.openInput(th, { focus: false, pane: currentLeft, beside: "left", singleton: true });
    const newerActive = ctrl.openInput(code, { focus: false, pane: currentRight });
    await Promise.all([staleReopen, newerActive]);
    expect(useTabs.getState().layout).toEqual(layoutBefore);
    expect(findTab(useTabs.getState(), th.key)?.paneId).toBe(thPaneBefore);
    expect(useTabs.getState().activePane).toBe(currentRight);
    expect(ctrl.activeInput()?.key).toBe(code.key);
  });

  it("places beside: 'bottom' and beside: 'right' into the edge-sharing leaf in 2x2 nested layouts", async () => {
    const dispose = registerEditorKind({
      kind: "slack-web-tab",
      component: () => null,
      title: (input) => input.key,
      keepAlive: true,
    });
    onTestFinished(dispose);

    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();

    // Build column(row(topLeft, topRight), row(botLeft, botRight))
    await ctrl.openInput({ kind: "slack-web-tab", key: "tl" }, { focus: false });
    const topLeft = useTabs.getState().activePane;
    await ctrl.openInput({ kind: "slack-web-tab", key: "bl" }, { focus: false, beside: "bottom", singleton: true });
    const botLeft = useTabs.getState().activePane;
    ctrl.focusPane(topLeft);
    await ctrl.openInput({ kind: "slack-web-tab", key: "tr" }, { focus: false, beside: "right", singleton: true });
    const topRight = useTabs.getState().activePane;
    ctrl.focusPane(botLeft);
    await ctrl.openInput({ kind: "slack-web-tab", key: "br" }, { focus: false, beside: "right", singleton: true });
    const botRight = useTabs.getState().activePane;

    // From topRight, beside: "bottom" selects lower-right botRight (sharing its bottom edge), not botLeft.
    ctrl.focusPane(topRight);
    await ctrl.openInput(
      { kind: "slack-web-tab", key: "under-tr" },
      { focus: false, beside: "bottom", singleton: true },
    );
    expect(useTabs.getState().activePane).toBe(botRight);
    expect(useTabs.getState().panes[botRight]!.tabs.map((t) => t.input.key)).toEqual(["br", "under-tr"]);
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(4);

    // From botRight (bottommost), beside: "bottom" splits below without wrapping up.
    await ctrl.openInput(
      { kind: "slack-web-tab", key: "below-br" },
      { focus: false, beside: "bottom", singleton: true },
    );
    expect(Object.keys(useTabs.getState().panes)).toHaveLength(5);
  });

  it("uses mounted split sizes when resolving beside placement in resized nested layouts", async () => {
    const dispose = registerEditorKind({
      kind: "slack-web-tab",
      component: () => null,
      title: (input) => input.key,
      keepAlive: true,
    });
    onTestFinished(dispose);

    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();

    // Build row(column(A, B, C), column(D, E)) with resized heights 40/20/40 on left and 20/80 on right.
    await ctrl.openInput({ kind: "slack-web-tab", key: "A" }, { focus: false });
    const paneA = useTabs.getState().activePane;
    await ctrl.openInput({ kind: "slack-web-tab", key: "D" }, { focus: false, beside: "right", singleton: true });
    const paneD = useTabs.getState().activePane;
    ctrl.focusPane(paneA);
    await ctrl.openInput({ kind: "slack-web-tab", key: "B" }, { focus: false, beside: "bottom", singleton: true });
    const paneB = useTabs.getState().activePane;
    await ctrl.openInput({ kind: "slack-web-tab", key: "C" }, { focus: false, beside: "bottom", singleton: true });
    const paneC = useTabs.getState().activePane;
    ctrl.focusPane(paneD);
    await ctrl.openInput({ kind: "slack-web-tab", key: "E" }, { focus: false, beside: "bottom", singleton: true });
    const paneE = useTabs.getState().activePane;

    const root = useTabs.getState().layout;
    if (root.kind !== "split") throw new Error("expected root row split");
    const leftCol = root.children[0]!;
    const rightCol = root.children[1]!;
    if (leftCol.kind !== "split" || rightCol.kind !== "split") throw new Error("expected nested column splits");

    const mountSplit = (splitId: string, pcts: Record<string, number>) =>
      registerSplit(splitId, {
        getLayout: () => ({ ...pcts }),
        setLayout: () => {},
        size: (id) => (pcts[id] ?? 0) * 10,
      });

    onTestFinished(mountSplit(leftCol.id, { [paneA]: 40, [paneB]: 20, [paneC]: 40 }));
    onTestFinished(mountSplit(rightCol.id, { [paneD]: 20, [paneE]: 80 }));

    // B spans [40%, 60%]; only E ([20%, 100%]) shares B's right edge (D is [0%, 20%]).
    ctrl.focusPane(paneB);
    await ctrl.openInput(
      { kind: "slack-web-tab", key: "reply-from-B" },
      { focus: false, beside: "right", singleton: true },
    );
    expect(useTabs.getState().activePane).toBe(paneE);
    expect(useTabs.getState().panes[paneE]!.tabs.map((t) => t.input.key)).toEqual(["E", "reply-from-B"]);
  });
});

describe("closing a focused tab hands focus to its successor", () => {
  // Fake non-text editor kind: component renders nothing, but the tab's host div gets
  // data-editor-focus (the real DOM does this for non-text tabs, EditorArea.tsx:818).
  function registerStubKind() {
    return registerEditorKind({ kind: "focus-test", title: () => "focus-test", component: () => null });
  }
  // Mirror EditorSurface: only the active tab exposes a focus target.
  async function openTwoFocusedSecond(backend: ReturnType<typeof createMemoryBackend>) {
    const stopKind = registerStubKind();
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openInput({ kind: "focus-test", key: "one" }, { focus: false });
    await ctrl.openInput({ kind: "focus-test", key: "two" }, { focus: false });
    const pane = useTabs.getState().panes[useTabs.getState().activePane]!;
    const host = document.createElement("div");
    host.setAttribute("data-pane-id", pane.id);
    const successor = document.createElement("div");
    const unsubscribe = useTabs.subscribe((state) => {
      successor.toggleAttribute("data-editor-focus", state.panes[pane.id]?.active === pane.tabs[0]!.id);
    });
    successor.tabIndex = -1;
    const closing = document.createElement("div");
    closing.tabIndex = -1;
    closing.setAttribute("data-editor-focus", "");
    host.append(successor, closing);
    document.body.appendChild(host);
    onTestFinished(() => {
      unsubscribe();
      host.remove();
      stopKind();
    });
    return { pane, host, successor, closing };
  }

  it("closeInput moves focus into the remaining tab", async () => {
    const { successor, closing } = await openTwoFocusedSecond(createMemoryBackend({}));
    closing.focus();
    expect(document.activeElement).toBe(closing);
    expect(await ctrl!.closeInput("two")).toBe(true);
    expect(document.activeElement).toBe(successor);
    const pane = useTabs.getState().panes[useTabs.getState().activePane]!;
    expect(pane.tabs.map((t) => t.input.key)).toEqual(["one"]);
  });

  it("closeInput without focus does not steal focus", async () => {
    await openTwoFocusedSecond(createMemoryBackend({}));
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    onTestFinished(() => elsewhere.remove());
    elsewhere.focus();
    expect(await ctrl!.closeInput("two")).toBe(true);
    expect(document.activeElement).toBe(elsewhere);
    expect(useTabs.getState().panes[useTabs.getState().activePane]!.tabs.map((t) => t.input.key)).toEqual(["one"]);
  });

  it.each(["closeInput", "closeTab"])("%s leaves focus in the active tab when closing a sibling", async (method) => {
    const { pane, closing } = await openTwoFocusedSecond(createMemoryBackend({}));
    closing.focus();
    const sibling = pane.tabs.find((t) => t.input.key === "one")!;
    if (method === "closeTab") await ctrl!.closeTab(pane.id, sibling.id);
    else await ctrl!.closeInput(sibling.input.key);
    expect(document.activeElement).toBe(closing);
  });

  it("closeTab also hands focus over for non-text tabs", async () => {
    const { pane, successor, closing } = await openTwoFocusedSecond(createMemoryBackend({}));
    closing.focus();
    const target = pane.tabs.find((t) => t.input.key === "two")!;
    expect(await ctrl!.closeTab(pane.id, target.id)).toBe(true);
    expect(document.activeElement).toBe(successor);
    expect(useTabs.getState().panes[useTabs.getState().activePane]!.tabs.map((t) => t.input.key)).toEqual(["one"]);
  });
});

describe("a file whose editor takes a moment to choose", () => {
  /** A file editor provider that answers (with no editor: the file opens as text) when released. */
  function slowProvider() {
    let release: () => void = () => {};
    const answered = new Promise<void>((resolve) => (release = resolve));
    const stop = registerFileEditorProvider({
      id: "slow-probe-test",
      resolve: async () => {
        await answered;
        return null;
      },
    });
    onTestFinished(stop);
    return { release: () => release() };
  }
  const tabKeys = () => Object.values(useTabs.getState().panes).flatMap((p) => p.tabs.map((t) => t.input.key));

  it("shows a loading tab at once, then the file in its place", async () => {
    const probe = slowProvider();
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "one\n", "/p/slow.ts": "two\n" }));
    ctrl.start();
    probe.release();
    await ctrl.openFile("/p/a.ts", { focus: false });
    const again = slowProvider();
    const opening = ctrl.openFile("/p/slow.ts", { focus: false });
    await vi.waitFor(() => expect(tabKeys()).toEqual([fileKey("/p/a.ts"), "file-loading:/p/slow.ts"]));
    // A second click finds the loading tab instead of starting another open beside it.
    void ctrl.openFile("/p/slow.ts", { focus: false });
    again.release();
    await opening;
    await vi.waitFor(() => expect(tabKeys()).toEqual([fileKey("/p/a.ts"), fileKey("/p/slow.ts")]));
    expect(ctrl.activePath()).toBe("/p/slow.ts");
  });

  it("opens a quickly answered file without a loading tab", async () => {
    const seen = new Set<string>();
    const stopWatching = useTabs.subscribe((s) => {
      for (const pane of Object.values(s.panes)) for (const tab of pane.tabs) seen.add(tab.input.kind);
    });
    onTestFinished(stopWatching);
    ctrl = new EditorController(createMemoryBackend({ "/p/quick.ts": "one\n" }));
    ctrl.start();
    await ctrl.openFile("/p/quick.ts", { focus: false });
    expect(tabKeys()).toEqual([fileKey("/p/quick.ts")]);
    expect(seen.has("file-loading")).toBe(false);
  });

  it("stops the open when the loading tab is closed first", async () => {
    const probe = slowProvider();
    ctrl = new EditorController(createMemoryBackend({ "/p/slow.ts": "two\n" }));
    ctrl.start();
    const opening = ctrl.openFile("/p/slow.ts", { focus: false });
    await vi.waitFor(() => expect(tabKeys()).toEqual(["file-loading:/p/slow.ts"]));
    const s = useTabs.getState();
    const pane = s.panes[s.activePane]!;
    useTabs.setState(closeTab(s, s.activePane, pane.tabs[0]!.id), true);
    probe.release();
    await opening;
    expect(tabKeys()).toEqual([]);
  });
});
