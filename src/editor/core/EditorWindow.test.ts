import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocId } from "@/platform/ipc";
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

  it("reports failure without opening a broken conversation", async () => {
    boot.prepare.mockRejectedValueOnce(new Error("Cannot load conversation"));
    stop = activateEditorWindow("main");
    await vi.waitFor(() =>
      expect(boot.emit).toHaveBeenCalledWith("main", "openidea://editor/ready", {
        label: "editor-main-3",
        path: input.key,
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
  /** Opens a real document, types into it, and points the window's controller at the manager. */
  const open = async (backend: MemoryBackend): Promise<DocModel> => {
    const manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() });
    manager.start();
    const model = await manager.acquire("/project/a.txt");
    boot.docClose.mockImplementation(async (doc: number) => {
      await backend.close(doc);
      return { status: "ok", data: null };
    });
    new EditorSlot(model, "t1", slotHost()).dispatchLocal({
      changes: { from: 0, to: 0, insert: "X" },
      userEvent: "input.type",
    });
    await model.sync.whenIdle();
    boot.editorController.mockReturnValue({ manager });
    return model;
  };
  const state = (backend: MemoryBackend, model: DocModel | undefined, preventDefault: ReturnType<typeof vi.fn>) => ({
    closed: preventDefault.mock.calls.length === 0,
    buffer: model ? (backend.docs.get(model.doc)?.text ?? null) : null,
    disk: backend.files.get("/project/a.txt"),
  });
  const closeRequest = async () => {
    stop = activateEditorWindow("main");
    await vi.waitFor(() => expect(boot.onCloseRequested).toHaveBeenCalled());
    const preventDefault = vi.fn();
    await boot.onCloseRequested.mock.calls[0]![0]({ preventDefault });
    return preventDefault;
  };

  it("asks instead of dropping the edit when the close-time autosave was refused", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    // The file changed on disk after the edit: Documents::autosave refuses and the buffer stays dirty.
    backend.autosave = vi.fn(async () => false);
    const model = await open(backend);
    boot.ask.mockResolvedValue({ button: "cancel", checked: false });
    const preventDefault = await closeRequest();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: false, buffer: "Xabc\n", disk: "abc\n" });
  });

  it("saves over the external change when the close prompt answers Save", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    backend.autosave = vi.fn(async () => false);
    await open(backend);
    boot.ask.mockResolvedValue({ button: "save", checked: false });
    const preventDefault = await closeRequest();
    // The window closes and the explicit save writes the edit over the external change
    // (the released document is gone from the backend, so only `disk` can carry it).
    expect(state(backend, undefined, preventDefault)).toMatchObject({ closed: true, disk: "Xabc\n" });
  });

  it("closes without saving when the close prompt answers Don't Save", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    backend.autosave = vi.fn(async () => false);
    const model = await open(backend);
    boot.ask.mockResolvedValue({ button: "discard", checked: false });
    const preventDefault = await closeRequest();
    expect(boot.ask).toHaveBeenCalled();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: true, buffer: null, disk: "abc\n" });
  });

  it("closes without a prompt when the close-time autosave wrote the edit", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    const model = await open(backend);
    const preventDefault = await closeRequest();
    expect(boot.ask).not.toHaveBeenCalled();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: true, disk: "Xabc\n" });
  });

  it("keeps the window open when the answered Save could not clean the document", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n" });
    const model = await open(backend);
    model.setReadOnly(true);
    useProject.setState({ settings: { files: { autoSave: false } } as never });
    boot.ask.mockResolvedValue({ button: "save", checked: false });
    const preventDefault = await closeRequest();
    expect(state(backend, model, preventDefault)).toMatchObject({ closed: false, buffer: "Xabc\n", disk: "abc\n" });
  });

  it("still asks before closing when one autosave rejects while another stays dirty", async () => {
    const backend = createMemoryBackend({ "/project/a.txt": "abc\n", "/project/b.txt": "def\n" });
    const manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() });
    manager.start();
    const a = await manager.acquire("/project/a.txt");
    const b = await manager.acquire("/project/b.txt");
    boot.docClose.mockImplementation(async (doc: number) => {
      await backend.close(doc);
      return { status: "ok", data: null };
    });
    for (const model of [a, b])
      new EditorSlot(model, "t1", slotHost()).dispatchLocal({
        changes: { from: 0, to: 0, insert: "X" },
        userEvent: "input.type",
      });
    await Promise.all([a.sync.whenIdle(), b.sync.whenIdle()]);
    boot.editorController.mockReturnValue({ manager });
    // One file changed on disk (autosave refuses, the buffer stays dirty); the other's
    // write throws. The throw must not take the unsaved prompt down with it.
    const autosaves = new Map<DocId, () => Promise<boolean>>([
      [a.doc, async () => false],
      [
        b.doc,
        async () => {
          throw new Error("disk unavailable");
        },
      ],
    ]);
    backend.autosave = vi.fn((doc: DocId) => autosaves.get(doc)!());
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
