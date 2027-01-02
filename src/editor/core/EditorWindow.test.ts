import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fileHighlightingLevel, loadHighlightingLevels } from "@/platform/highlightingLevels";
import { useProject } from "@/platform/project";
import type { EditorInput } from "@/workbench/contributions";
import { activateEditorWindow } from "./EditorWindow";
import { createMemoryBackend, type MemoryBackend } from "./backend";
import { DocumentManager, type DocModel } from "./model/document";
import { EditorSlot, type SlotHost } from "./model/slot";

const boot = vi.hoisted(() => ({
  emit: vi.fn(async () => {}),
  prepare: vi.fn(async (input: EditorInput) => input),
  openInput: vi.fn(async (_input: EditorInput, _options: unknown) => {}),
  openFile: vi.fn(async () => {}),
  focusEditor: vi.fn(),
  focusWindow: vi.fn(async () => {}),
  takeLaunch: vi.fn(),
  onCloseRequested: vi.fn(async (_handler: (event: { preventDefault: () => void }) => Promise<void>) => {}),
  editorController: vi.fn(),
  ask: vi.fn(),
  docClose: vi.fn(async (_doc: number) => ({ status: "ok", data: null })),
}));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: boot.emit }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "editor-main-3",
    onCloseRequested: boot.onCloseRequested,
    setTitle: async () => {},
    setFocus: boot.focusWindow,
  }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const module = await original<typeof import("@/platform/ipc")>();
  return {
    ...module,
    commands: {
      ...module.commands,
      windowTakeLaunch: boot.takeLaunch,
      projectCurrent: async () => ({ name: "Project", root: "/project", settings: {} }),
      docClose: boot.docClose,
    },
  };
});
vi.mock("@/platform/context", () => ({ setContext: vi.fn() }));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  restoreRemote: async () => null,
}));
vi.mock("@/platform/platformInfo", () => ({
  usePlatform: Object.assign(
    vi.fn(() => ({ os: "macos" })),
    { getState: () => ({ os: "macos" }) },
  ),
}));
vi.mock("@/ui", () => ({ Spinner: () => null, T: () => null, isPopupOpen: () => false }));
vi.mock("@/workbench/contributions", () => ({
  editorService: () => ({ openInput: boot.openInput, openFile: boot.openFile, focus: boot.focusEditor }),
  notifications: () => ({ notify: vi.fn() }),
  useContributions: {
    getState: () => ({ editorKinds: new Map([["agent-session", { prepareWindowInput: boot.prepare }]]) }),
  },
  OWNS_FILE_DROP: { "data-owns-file-drop": "" },
}));
vi.mock("@/workbench/EditorArea", () => ({ EditorArea: () => null }));
vi.mock("@/workbench/OverlayHost", () => ({ OverlayHost: () => null }));
vi.mock("@/workbench/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("@/workbench/WindowResizeHandles", () => ({ WindowResizeHandles: () => null }));
vi.mock("@/workbench/theme", () => ({ useApplyTheme: () => {} }));
vi.mock("@/workbench/messages", () => ({ ask: boot.ask }));
vi.mock("./controller", () => ({ editorController: boot.editorController, tabTitle: () => "Conversation" }));

let stop: (() => void) | undefined;
const input: EditorInput = { kind: "agent-session", key: "agent:one", data: { task: "one" } };
beforeEach(() => {
  vi.clearAllMocks();
  boot.takeLaunch.mockResolvedValue({ editor: { input: JSON.stringify(input) } });
});
afterEach(() => {
  stop?.();
  useProject.setState({ project: null, settings: null });
  vi.restoreAllMocks();
});

describe("lightweight window handoff", () => {
  it("opens and reports ready only after its kind prepared the input", async () => {
    let ready!: (input: EditorInput) => void;
    boot.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    stop = activateEditorWindow("main");
    await vi.waitFor(() => expect(boot.prepare).toHaveBeenCalledWith(input));
    expect(boot.openInput).not.toHaveBeenCalled();
    expect(boot.emit).not.toHaveBeenCalled();
    const recovered = { ...input, data: { task: "one", draft: { text: "Latest draft" } } };
    ready(recovered);
    await vi.waitFor(() =>
      expect(boot.emit).toHaveBeenCalledWith("main", "openidea://editor/ready", {
        label: "editor-main-3",
        path: input.key,
        ok: true,
      }),
    );
    expect(boot.openInput).toHaveBeenCalledWith(recovered, { focus: true });
  });

  it("reports the document it opened a file in, under the launch's request", async () => {
    boot.takeLaunch.mockResolvedValueOnce({ editor: { path: "/project/a.ts", request: "r1" } });
    boot.editorController.mockReturnValue({
      manager: { get: (path: string) => (path === "/project/a.ts" ? { doc: 7 } : undefined) },
    });
    stop = activateEditorWindow("main");
    await vi.waitFor(() =>
      expect(boot.emit).toHaveBeenCalledWith("main", "openidea://editor/ready", {
        label: "editor-main-3",
        path: "/project/a.ts",
        request: "r1",
        ok: true,
        doc: 7,
      }),
    );
  });

  it("knows the project's highlighting levels before it opens a file", async () => {
    const key = "openidea.highlightingLevels.v1:/project";
    localStorage.setItem(key, JSON.stringify({ "/project/a.ts": "syntax" }));
    onTestFinished(() => {
      localStorage.removeItem(key);
      loadHighlightingLevels(null);
    });
    boot.takeLaunch.mockResolvedValueOnce({ editor: { path: "/project/a.ts" } });
    boot.editorController.mockReturnValue({ manager: { get: () => undefined } });
    let level: string | undefined;
    boot.openFile.mockImplementationOnce(async () => {
      level = fileHighlightingLevel("/project/a.ts");
    });
    stop = activateEditorWindow("main");
    await vi.waitFor(() => expect(level).toBe("syntax"));
  });

  it("reports failure without opening a broken conversation", async () => {
    boot.takeLaunch.mockResolvedValueOnce({ editor: { input: JSON.stringify(input), request: "r2" } });
    boot.prepare.mockRejectedValueOnce(new Error("Cannot load conversation"));
    stop = activateEditorWindow("main");
    await vi.waitFor(() =>
      expect(boot.emit).toHaveBeenCalledWith("main", "openidea://editor/ready", {
        label: "editor-main-3",
        path: input.key,
        request: "r2",
        ok: false,
        error: "Error: Cannot load conversation",
      }),
    );
    expect(boot.openInput).not.toHaveBeenCalled();
  });

  it.each([false, true])("requests native focus only if still focused after loading (%s)", async (stillFocused) => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let finishOpening!: () => void;
    boot.openInput.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOpening = resolve;
        }),
    );

    stop = activateEditorWindow("main");
    await vi.waitFor(() => expect(boot.openInput).toHaveBeenCalled());
    expect(boot.focusWindow).not.toHaveBeenCalled();
    hasFocus.mockReturnValue(stillFocused);
    finishOpening();

    await vi.waitFor(() => expect(boot.focusEditor).toHaveBeenCalledOnce());
    expect(boot.focusWindow).toHaveBeenCalledTimes(stillFocused ? 1 : 0);
  });
});

describe("lightweight window close with unsaved edits", () => {
  const slotHost = (): SlotHost => ({
    onFocus: vi.fn(),
    onBlur: vi.fn(),
    onSelection: vi.fn(),
    onUserEdit: vi.fn(),
    onContextMenu: vi.fn(),
  });
  const setup = (backend: MemoryBackend) => {
    const manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() });
    manager.start();
    onTestFinished(() => {
      manager.stop();
      manager.releaseProjectDocuments(false);
    });
    boot.editorController.mockReturnValue({ manager });
    boot.docClose.mockImplementation(async (doc: number) => {
      await backend.close(doc);
      return { status: "ok", data: null };
    });
    return async (path = "/project/a.txt") => {
      const model = await manager.acquire(path);
      new EditorSlot(model, path, slotHost()).dispatchLocal({
        changes: { from: 0, to: 0, insert: "X" },
        userEvent: "input.type",
      });
      await model.sync.whenIdle();
      return model;
    };
  };
  const conflict = async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    const model = await setup(backend)();
    backend.files.set(model.path, "external\n");
    backend.autosave = vi.fn(async () => false);
    return { backend, model };
  };
  const state = (backend: MemoryBackend, model: DocModel, preventDefault: ReturnType<typeof vi.fn>) => ({
    closed: preventDefault.mock.calls.length === 0,
    buffer: backend.docs.get(model.doc)?.text ?? null,
    disk: backend.files.get(model.path),
  });
  const closeRequest = async () => {
    stop = activateEditorWindow("main");
    await vi.waitFor(() => expect(boot.onCloseRequested).toHaveBeenCalled());
    const preventDefault = vi.fn();
    await boot.onCloseRequested.mock.calls[0]![0]({ preventDefault });
    return preventDefault;
  };

  it("asks instead of dropping the edit when the close-time autosave was refused", async () => {
    const { backend, model } = await conflict();
    boot.ask.mockResolvedValue({ button: "cancel", checked: false });
    const preventDefault = await closeRequest();
    expect(state(backend, model, preventDefault)).toMatchObject({
      closed: false,
      buffer: "Xabc\n",
      disk: "external\n",
    });
  });

  it("saves over the external change when the close prompt answers Save", async () => {
    const { backend, model } = await conflict();
    boot.ask.mockResolvedValue({ button: "save", checked: false });
    const preventDefault = await closeRequest();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: true, buffer: null, disk: "Xabc\n" });
  });

  it("closes without saving when the close prompt answers Don't Save", async () => {
    const { backend, model } = await conflict();
    boot.ask.mockResolvedValue({ button: "discard", checked: false });
    const preventDefault = await closeRequest();
    expect(boot.ask).toHaveBeenCalled();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: true, buffer: null, disk: "external\n" });
  });

  it("closes without a prompt when the close-time autosave wrote the edit", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    const model = await setup(backend)();
    const preventDefault = await closeRequest();
    expect(boot.ask).not.toHaveBeenCalled();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: true, disk: "Xabc\n" });
  });

  it("keeps the window open when the answered Save could not clean the document", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    const model = await setup(backend)();
    model.setReadOnly(true);
    useProject.setState({ settings: { files: { autoSave: false } } as never });
    boot.ask.mockResolvedValue({ button: "save", checked: false });
    const preventDefault = await closeRequest();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: false, buffer: "Xabc\n", disk: "abc\n" });
  });

  it("still asks before closing when one autosave rejects while another stays dirty", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n", "/project/b.txt": "def\n" });
    const open = setup(backend);
    const a = await open();
    const b = await open("/project/b.txt");
    backend.autosave = async (doc) => {
      if (doc === a.doc) return false;
      throw new Error("disk unavailable");
    };
    boot.ask.mockResolvedValue({ button: "cancel", checked: false });
    const preventDefault = await closeRequest();
    expect(boot.ask).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalled();
    expect(backend.docs.get(a.doc)?.text).toBe("Xabc\n");
    expect(backend.docs.get(b.doc)?.text).toBe("Xdef\n");
    expect(backend.files.get("/project/a.txt")).toBe("abc\n");
    expect(backend.files.get("/project/b.txt")).toBe("def\n");
  });
});
