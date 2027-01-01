import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerSaveParticipant } from "@/editor/api";
import { EditorController, fileKey, useTabs } from "./controller";
import { createMemoryBackend } from "./backend";
import { initialTabsState } from "./model/tabs";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import * as contributions from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import type * as Messages from "@/workbench/messages";
import { registerEditorKind, type EditorDocumentLifecycle } from "@/workbench/contributions";
import * as light from "./openLightweightEditor";
import * as embedded from "./embeddedDocuments";

const aux = vi.hoisted(() => ({ window: null as { kind: string; parent: string } | null, close: vi.fn() }));
vi.mock("@/platform/auxWindow", async (original) => ({
  ...(await original<typeof import("@/platform/auxWindow")>()),
  auxiliaryWindow: () => aux.window,
}));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({ close: aux.close }),
}));

vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<typeof Messages>()),
  ask: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => {
  const mod = await original<typeof import("@/platform/ipc")>();
  return { ...mod, isTauri: () => true };
});

const notify = vi.fn();
let ctrl: EditorController;
let unregister: (() => void) | undefined;
const path = "/p/a.ts";
const current = () => {
  const s = useTabs.getState();
  return [s.activePane, s.panes[s.activePane]!.active!] as const;
};
const hasTab = (id: string) => Object.values(useTabs.getState().panes).some((p) => p.tabs.some((t) => t.id === id));

beforeEach(() => {
  notify.mockReset();
  vi.spyOn(contributions, "notifications").mockReturnValue({ notify });
  useTabs.setState(initialTabsState(), true);
  useProject.setState({ project: null, settings: { files: { autoSave: false } } as never });
  vi.spyOn(commands, "windowOpenFileInNewWindow").mockResolvedValue({
    status: "ok",
    data: { kind: "opened", label: "second" },
  });
  // Like the window: it reports the document it opened the file in.
  vi.spyOn(light, "openLightweightEditor").mockImplementation(async (launch) => ({
    label: "editor-main-1",
    path: launch.path ?? "",
    ok: true,
    ...(launch.path ? { doc: ctrl.manager.get(launch.path)?.doc } : {}),
  }));
});
afterEach(() => {
  ctrl?.stop();
  unregister?.();
  unregister = undefined;
  vi.restoreAllMocks();
  vi.mocked(ask).mockReset();
  useProject.setState({ project: null, settings: null });
  aux.window = null;
  aux.close.mockReset();
});

describe("returnTab", () => {
  const openInWindow = async () => {
    aux.window = { kind: "editor", parent: "main" };
    const backend = createMemoryBackend({ [path]: "one\ntwo\n" });
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, insert: "new " }, selection: { anchor: 9, head: 11 } });
    return { backend, pane, id, model: ctrl.slotFor(id)!.model };
  };

  it("hands the unsaved document and its selection to the project window, then closes", async () => {
    const { backend, pane, id, model } = await openInWindow();
    const save = vi.spyOn(backend, "save");
    const handOff = vi.spyOn(embedded, "handOff").mockResolvedValue();
    expect(await ctrl.returnTab(pane, id)).toBe(true);
    expect(handOff).toHaveBeenCalledWith("main", [model], [{ start: { line: 1, col: 1 }, end: { line: 1, col: 3 } }]);
    expect(hasTab(id)).toBe(false);
    expect(aux.close).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ctrl.manager.get(path)).toBeUndefined());
  });

  it("keeps the tab when the project window can't take it", async () => {
    const { pane, id, model } = await openInWindow();
    vi.spyOn(embedded, "handOff").mockRejectedValue(new Error("refused"));
    expect(await ctrl.returnTab(pane, id)).toBe(false);
    expect(hasTab(id)).toBe(true);
    expect(model.getMeta().dirty).toBe(true);
    expect(aux.close).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "refused" }));
  });

  it("is offered in an editor window only", async () => {
    const { pane, id } = await openInWindow();
    const tab = useTabs.getState().panes[pane]!.tabs.find((t) => t.id === id)!;
    expect(ctrl.canReturnTab(tab)).toBe(true);
    aux.window = { kind: "settings", parent: "main" };
    expect(ctrl.canReturnTab(tab)).toBe(false);
    aux.window = null;
    expect(ctrl.canReturnTab(tab)).toBe(false);
  });

  it("shows a tab that comes back with its selection, even when the file is already open", async () => {
    ctrl = new EditorController(createMemoryBackend({ [path]: "one\ntwo\n", "/p/b.ts": "b\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const doc = ctrl.activeSlot!.model.doc;
    await ctrl.openFile("/p/b.ts", { focus: false, preview: false });
    await ctrl.adoptDocument(path, doc, { start: { line: 1, col: 1 }, end: { line: 1, col: 3 } });
    await vi.waitFor(() => expect(ctrl.activePath()).toBe(path));
    await vi.waitFor(() => expect(ctrl.activeSlot!.currentState().selection.main).toMatchObject({ from: 5, to: 7 }));
  });
});

describe("detachTab", () => {
  it("leaves the move to an editor kind that moves its own tabs", async () => {
    const openInWindow = vi.fn(async () => true);
    unregister = registerEditorKind({ kind: "chat", component: () => null, title: () => "Chat", openInWindow });
    ctrl = new EditorController(createMemoryBackend({}));
    ctrl.start();
    await ctrl.openInput({ kind: "chat", key: "chat:1", data: { id: 1 } }, { focus: false });
    const [pane, id] = current();
    expect(await ctrl.detachTab(pane, id)).toBe(true);
    expect(openInWindow).toHaveBeenCalledWith(expect.objectContaining({ key: "chat:1", data: { id: 1 } }));
    expect(light.openLightweightEditor).not.toHaveBeenCalled();
    await ctrl.openInWindow({ kind: "chat", key: "chat:1", data: { id: 1 } });
    expect(light.openLightweightEditor).toHaveBeenCalledWith(
      { input: JSON.stringify({ kind: "chat", key: "chat:1", data: { id: 1 } }) },
      null,
    );
  });

  it("moves a project file to a lightweight editor without saving first", async () => {
    useProject.setState({
      project: { root: "/p", workspace: { projects: ["/p"] } } as never,
      settings: { files: { autoSave: false } } as never,
    });
    const backend = createMemoryBackend({ [path]: "original\n" });
    const save = vi.spyOn(backend, "save");
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, to: 8, insert: "edited" } });
    expect(await ctrl.detachTab(pane, id)).toBe(true);
    expect(hasTab(id)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
    expect(light.openLightweightEditor).toHaveBeenCalledWith(
      expect.objectContaining({ path, line: expect.any(Number), column: expect.any(Number) }),
      null,
    );
    await vi.waitFor(() => expect(ctrl.manager.get(path)).toBeUndefined());
  });

  it("keeps unsaved changes when the lightweight editor opens another document at the tab's path", async () => {
    useProject.setState({
      project: { root: "/p", workspace: { projects: ["/p"] } } as never,
      settings: { files: { autoSave: false } } as never,
    });
    const [t1, t2, link] = ["/p/t1.txt", "/p/t2.txt", "/p/link.txt"];
    const backend = createMemoryBackend({ [t1]: "one\n", [t2]: "two\n" });
    const open = backend.open.bind(backend);
    // The host resolves the symlink to its current target.
    let target = t1;
    vi.spyOn(backend, "open").mockImplementation((p) => open(p === link ? target : p));
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(t1, { focus: false });
    await ctrl.openFile(link, { focus: false });
    const [pane, id] = current();
    const slot = ctrl.slotFor(id)!;
    const model = slot.model;
    await ctrl.closeInput(fileKey(t1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    slot.dispatchLocal({ changes: { from: 0, insert: "edited " } });
    target = t2;
    // Like the window: it opens the tab's path and reports the document it got.
    vi.mocked(light.openLightweightEditor).mockImplementation(async (launch) => ({
      label: "editor-main-1",
      path: launch.path!,
      ok: true,
      doc: (await backend.open(launch.path!)).id,
    }));
    expect(await ctrl.detachTab(pane, id)).toBe(true);
    expect(hasTab(id)).toBe(false);
    // Past the release, which waits for the typed text to reach the host before it closes.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await model.sync.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(backend.docs.get(model.doc)?.refs).toBe(1);
    expect(ctrl.manager.byId.get(model.doc)).toBe(model);
    expect(model.getMeta().dirty).toBe(true);
    // Kept without a tab under its own path only: the link is looked up again when opened.
    expect(ctrl.manager.get(link)).toBeUndefined();
    await ctrl.manager.saveAll("explicit");
    expect(backend.files.get(t1)).toBe("edited one\n");
    await ctrl.openFile(link, { focus: false });
    expect(ctrl.activeSlot!.model).not.toBe(model);
    expect(ctrl.activeSlot!.currentState().doc.toString()).toBe("two\n");
  });

  it("keeps the tab when the lightweight editor fails to open", async () => {
    useProject.setState({
      project: { root: "/p", workspace: { projects: ["/p"] } } as never,
      settings: { files: { autoSave: false } } as never,
    });
    ctrl = new EditorController(createMemoryBackend({ [path]: "original\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    vi.mocked(light.openLightweightEditor).mockRejectedValue(new Error("window failed"));
    expect(await ctrl.detachTab(pane, id)).toBe(false);
    expect(hasTab(id)).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "window failed" }));
  });

  it.each([false, true])("waits for text save before opening a full window, autosave=%s", async (autoSave) => {
    useProject.setState({ settings: { files: { autoSave } } as never });
    const backend = createMemoryBackend({ [path]: "original\n" });
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, to: 8, insert: "edited" } });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const originalSave = backend.save;
    const save = vi.spyOn(backend, "save").mockImplementation(async (doc) => {
      await gate;
      await originalSave(doc);
    });
    vi.mocked(commands.windowOpenFileInNewWindow).mockImplementation(async () => {
      expect(hasTab(id)).toBe(true);
      expect((await backend.snapshot(ctrl.slotFor(id)!.model.doc)).text).toBe("edited\n");
      return { status: "ok", data: { kind: "opened", label: "second" } };
    });
    const result = ctrl.detachTab(pane, id);
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
    expect(light.openLightweightEditor).not.toHaveBeenCalled();
    expect(hasTab(id)).toBe(true);
    finish();
    expect(await result).toBe(true);
    expect(hasTab(id)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps the tab instead of saving over a file another program changed, deleted=%s",
    async (deleted) => {
      const backend = createMemoryBackend({ [path]: "original\n" });
      ctrl = new EditorController(backend);
      ctrl.start();
      await ctrl.openFile(path, { focus: false });
      const [pane, id] = current();
      const model = ctrl.slotFor(id)!.model;
      ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, to: 8, insert: "edited" } });
      if (deleted) backend.files.delete(path);
      else backend.files.set(path, "external\n");
      // The host refuses the write.
      backend.autosave = vi.fn(async () => false);
      notify.mockClear();
      expect(await ctrl.detachTab(pane, id)).toBe(false);
      expect(backend.files.get(path)).toBe(deleted ? undefined : "external\n");
      expect(hasTab(id)).toBe(true);
      expect(model.getMeta().dirty).toBe(true);
      expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
      // The move says why it stopped, whatever became of the conflict's own notification.
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warning", key: `app.open:${path}`, userInitiated: true }),
      );
    },
  );

  it("runs the explicit save's participants once when nothing changed on disk", async () => {
    const backend = createMemoryBackend({ [path]: "original\n" });
    backend.autosave = vi.fn(async (doc) => {
      await backend.save(doc);
      return true;
    });
    const beforeSave = vi.fn(async () => {});
    const off = registerSaveParticipant({ id: "detach-test", order: 1, beforeSave });
    onTestFinished(off);
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, to: 8, insert: "edited" } });
    expect(await ctrl.detachTab(pane, id)).toBe(true);
    expect(beforeSave).toHaveBeenCalledOnce();
    expect(backend.autosave).toHaveBeenCalledOnce();
    expect(backend.files.get(path)).toBe("edited\n");
    expect(ask).not.toHaveBeenCalled();
  });

  it("keeps the tab and opens no window when text saving fails", async () => {
    const backend = createMemoryBackend({ [path]: "original\n" });
    ctrl = new EditorController(backend);
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    // Clean documents skip saving entirely, so the document must be dirty for
    // the mocked save failure to be reached.
    ctrl.slotFor(id)!.dispatchLocal({ changes: { from: 0, to: 8, insert: "edited" } });
    vi.spyOn(backend, "save").mockRejectedValue(new Error("save failed"));
    expect(await ctrl.detachTab(pane, id)).toBe(false);
    expect(hasTab(id)).toBe(true);
    expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "save failed" }));
  });

  it("keeps a pinned text tab if window creation fails", async () => {
    ctrl = new EditorController(createMemoryBackend({ [path]: "original\n" }));
    ctrl.start();
    await ctrl.openFile(path, { focus: false });
    const [pane, id] = current();
    ctrl.togglePin(pane, id);
    vi.mocked(commands.windowOpenFileInNewWindow).mockRejectedValue(new Error("window failed"));
    expect(await ctrl.detachTab(pane, id)).toBe(false);
    expect(useTabs.getState().panes[pane]!.tabs.find((t) => t.id === id)?.pinned).toBe(true);
  });

  it.each(["save", "discard", "cancel", "save failure", "window failure"])(
    "runs the custom document guard once: %s",
    async (decision) => {
      const events: string[] = [];
      const lifecycle: EditorDocumentLifecycle = {
        isDirty: () => true,
        flush: async () => {},
        prepareClose: async () => {
          events.push("prepare");
        },
        cancelClose: () => {
          events.push("cancelClose");
        },
        save: async () => {
          events.push("save");
          if (decision === "save failure") throw new Error("save failed");
        },
        discard: async () => {
          events.push("discard");
        },
        close: async () => {
          events.push("close");
        },
      };
      unregister = registerEditorKind({
        kind: "detach-test",
        title: () => "test",
        component: () => null,
        document: lifecycle,
      });
      ctrl = new EditorController(createMemoryBackend());
      ctrl.start();
      await ctrl.openInput({ kind: "detach-test", key: "custom", path: "/p/a.ipynb" }, { focus: false });
      const [pane, id] = current();
      vi.mocked(ask).mockImplementation(async () => {
        events.push("ask");
        expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
        return {
          button: decision === "save failure" || decision === "window failure" ? "save" : decision,
          checked: false,
        };
      });
      vi.mocked(commands.windowOpenFileInNewWindow).mockImplementation(async () => {
        events.push("open");
        expect(hasTab(id)).toBe(true);
        if (decision === "window failure") throw new Error("window failed");
        return { status: "ok", data: { kind: "opened", label: "second" } };
      });
      const success = decision === "save" || decision === "discard";
      expect(await ctrl.detachTab(pane, id)).toBe(success);
      expect(hasTab(id)).toBe(!success);
      expect(ask).toHaveBeenCalledOnce();
      expect(events).toEqual(
        success
          ? ["prepare", "ask", decision, "open", "close"]
          : decision === "cancel"
            ? ["prepare", "ask", "cancelClose"]
            : decision === "save failure"
              ? ["prepare", "ask", "save", "cancelClose"]
              : ["prepare", "ask", "save", "open", "cancelClose"],
      );
    },
  );

  it.each([
    ["C:\\project\\a.ts", ["C:/project"], true],
    ["C:\\other\\a.ts", ["C:/project", "C:/other"], true],
    ["C:\\project-other\\a.ts", ["C:/project"], false],
  ])("routes %s by workspace containment", async (file, projects, lightPath) => {
    useProject.setState({ project: { root: "C:/project", workspace: { projects } } as never });
    ctrl = new EditorController(createMemoryBackend({ [file]: "text\n" }));
    ctrl.start();
    await ctrl.openFile(file, { focus: false });
    expect(await ctrl.detachTab(...current())).toBe(true);
    if (lightPath) {
      expect(light.openLightweightEditor).toHaveBeenCalledWith(expect.objectContaining({ path: file }), null);
      expect(commands.windowOpenFileInNewWindow).not.toHaveBeenCalled();
    } else {
      expect(commands.windowOpenFileInNewWindow).toHaveBeenCalledWith(null, file);
      expect(light.openLightweightEditor).not.toHaveBeenCalled();
    }
  });
});
