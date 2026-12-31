import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/dialog", () => ({ save: vi.fn(async () => null) }));
const ask = vi.fn(async () => ({ button: "cancel" }));
vi.mock("@/workbench/messages", () => ({
  ask: (...args: unknown[]) => ask(...(args as [])),
  confirm: vi.fn(async () => false),
}));

const { EditorController, isTextInput, tabTitle, untitledInput, useTabs } = await import("./controller");
const { createMemoryBackend } = await import("./backend");
type MemoryBackend = Awaited<ReturnType<typeof createMemoryBackend>>;
const { initialTabsState } = await import("./model/tabs");
const { serializeSession } = await import("./model/session");
const { useDocMeta } = await import("./model/document");
const { save } = await import("@/platform/dialog");
const editorKinds = await import("@/workbench/contributions");
const { openProject, useProject } = await import("@/platform/project");
const { commands } = await import("@/platform/ipc");
const { decideClose } = await import("@/features/app/closeGuard");

type BackendProject = NonNullable<Awaited<ReturnType<typeof commands.projectCurrent>>>;
const destination: BackendProject = {
  root: "/destination",
  name: "destination",
  displayName: "destination",
  trusted: true,
  isGit: false,
  settings: {} as BackendProject["settings"],
};

let ctrl: InstanceType<typeof EditorController> | null = null;
let backend: MemoryBackend;

beforeEach(() => {
  backend = createMemoryBackend({ "/p/main.rs": "fn main() {}\n" });
  ctrl = new EditorController(backend);
  ctrl.start();
});

afterEach(() => {
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
  vi.clearAllMocks();
});

const activeTab = () => {
  const s = useTabs.getState();
  const pane = s.panes[s.activePane]!;
  return pane.tabs.find((t) => t.id === pane.active)!;
};

const editActive = async (insert: string) => {
  const slot = ctrl!.slotFor(activeTab().id)!;
  slot.dispatchLocal({ changes: { from: 0, insert } });
  const model = slot.model;
  // The dirty flag arrives with the backend's acknowledgement.
  await vi.waitFor(() => expect(model.getMeta().dirty).toBe(true));
  return model;
};

describe("untitled editor input", () => {
  it("Save All passes the options of an automatic save through to the controller", async () => {
    const { editorController } = await import("./controller");
    const { registerEditorActions } = await import("./actions");
    const { executeAction } = await import("@/platform/actions");
    const saveAll = vi.spyOn(editorController(), "saveAll").mockResolvedValue();
    const dispose = registerEditorActions();
    try {
      await executeAction("file.save", { skipUntitled: true });
      await executeAction("file.save");
      expect(saveAll.mock.calls).toEqual([[{ skipUntitled: true, timed: true }], [undefined]]);
    } finally {
      dispose();
      saveAll.mockRestore();
    }
  });

  it("an automatic Save All keeps the indent of the blank lines at the caret, which Save All strips (#15664)", async () => {
    const { editorController } = await import("./controller");
    const { registerEditorActions } = await import("./actions");
    const { executeAction } = await import("@/platform/actions");
    const saveAll = vi.spyOn(editorController(), "saveAll").mockImplementation((opts) => ctrl!.saveAll(opts));
    const dispose = registerEditorActions();
    try {
      await ctrl!.openFile("/p/main.rs", { focus: false });
      ctrl!.slotFor(activeTab().id)!.mount(document.createElement("div"));
      await editActive("// a\n    \n");
      ctrl!.slotFor(activeTab().id)!.dispatchLocal({ selection: { anchor: 9 } });
      await executeAction("file.save", { skipUntitled: true });
      expect(backend.files.get("/p/main.rs")).toBe("// a\n    \nfn main() {}\n");
      ctrl!.slotFor(activeTab().id)!.dispatchLocal({ selection: { anchor: 0 } });
      await editActive("// b\n");
      await executeAction("file.save");
      expect(backend.files.get("/p/main.rs")).toBe("// b\n// a\n\nfn main() {}\n");
    } finally {
      dispose();
      saveAll.mockRestore();
    }
  });

  it("an automatic Save All leaves an untitled buffer alone and saves named files (#11305)", async () => {
    await ctrl!.openFile("/p/main.rs", { focus: false });
    await editActive("// named\n");
    await ctrl!.openUntitled({ focus: false });
    const draft = await editActive("draft");
    await ctrl!.saveAll({ skipUntitled: true });
    expect(save).not.toHaveBeenCalled();
    expect(backend.files.get("/p/main.rs")).toBe("// named\nfn main() {}\n");
    expect(draft.getMeta().dirty).toBe(true);
  });

  it("opens editable, pathless buffers with incrementing names", async () => {
    await ctrl!.openUntitled({ focus: false });
    const tab = activeTab();
    expect(tab.input).toEqual({ kind: "untitled", key: "untitled:Untitled-1", path: "untitled:Untitled-1" });
    expect(isTextInput(tab.input)).toBe(true);
    expect(tabTitle(tab.input, editorKinds.useContributions.getState().editorKinds)).toBe("Untitled-1");
    const slot = ctrl!.slotFor(tab.id)!;
    expect(slot.model.virtual).toBe(false);
    expect(slot.model.ctx()).toMatchObject({ path: "untitled:Untitled-1", language: "plaintext" });
    expect(useDocMeta.getState()["untitled:Untitled-1"]).toMatchObject({ dirty: false, readOnly: false });

    await editActive("draft");
    expect(slot.model.getMeta().dirty).toBe(true);

    await ctrl!.openUntitled({ focus: false });
    expect(activeTab().input.path).toBe("untitled:Untitled-2");
    expect(untitledInput("untitled:Untitled-9").key).toBe("untitled:Untitled-9");
  });

  it("autosave never writes an untitled buffer; explicit save asks for a path and retargets tab and model", async () => {
    await ctrl!.openUntitled({ focus: false });
    const model = await editActive("draft");
    vi.mocked(save).mockResolvedValue("/p/new/dir/hello.rs");

    await model.save("auto");
    expect(save).not.toHaveBeenCalled();
    expect(model.getMeta().dirty).toBe(true);

    await model.save("explicit");
    // No content guessing: the bare name plus the type dropdown (filters).
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "Untitled-1", filters: expect.any(Array) }),
    );
    expect(activeTab().input).toMatchObject({ kind: "file", path: "/p/new/dir/hello.rs" });
    expect(model.path).toBe("/p/new/dir/hello.rs");
    expect(model.getMeta().dirty).toBe(false);
    expect(useDocMeta.getState()["/p/new/dir/hello.rs"]).toBeDefined();
    expect(useDocMeta.getState()["untitled:Untitled-1"]).toBeUndefined();
    // Save cleanup adds the final newline.
    expect(backend.files.get("/p/new/dir/hello.rs")).toBe("draft");
    // Saved as .rs: the buffer is a regular file document again.
    expect(model.virtual).toBe(false);
    expect((await backend.snapshot(model.doc)).uri).toBeUndefined();

    // The session keeps the saved file but never an unsaved untitled buffer.
    await ctrl!.openUntitled({ focus: false });
    await editActive("second");
    const session = serializeSession(useTabs.getState(), {});
    expect(JSON.stringify(session)).toContain("/p/new/dir/hello.rs");
    expect(JSON.stringify(session)).not.toContain("untitled:");
  });

  it("keeps edits made after a Save As write dirty when retargeting the tab", async () => {
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    const model = await editActive("draft");
    const path = "/p/saved.txt";
    vi.mocked(save).mockResolvedValue(path);
    let release!: () => void;
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalSaveAs = backend.saveAs.bind(backend);
    const saveAs = vi.spyOn(backend, "saveAs").mockImplementationOnce(async (...args) => {
      const info = await originalSaveAs(...args);
      await response;
      return info;
    });
    const pending = model.save("explicit");
    try {
      await vi.waitFor(() => expect(backend.files.get(path)).toBe("draft"));
      slot.dispatchLocal({ changes: { from: 5, insert: " newer" } });
      await model.sync.whenIdle();
      release();
      await pending;
      expect(activeTab().input.path).toBe(path);
      expect(slot.currentState().doc.toString()).toBe("draft newer");
      expect(backend.files.get(path)).toBe("draft");
      expect(await backend.snapshot(model.doc)).toMatchObject({ text: "draft newer", dirty: true });
      expect(useDocMeta.getState()[path]?.dirty).toBe(true);
    } finally {
      release();
      await pending.finally(() => saveAs.mockRestore());
    }
  });

  it.each([false, true])("checks edits entered while Save As is open (rejected=%s)", async (rejected) => {
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    const model = await editActive("draft");
    const path = "/p/saved.txt";
    let choose!: (path: string) => void;
    vi.mocked(save).mockReturnValueOnce(new Promise((resolve) => (choose = resolve)));
    const notify = vi.fn();
    const notifications = vi.spyOn(editorKinds, "notifications").mockReturnValue({ notify });
    const write = vi.spyOn(backend, "saveAs");
    const saving = model.save("explicit");
    try {
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
      if (rejected) vi.spyOn(backend, "edit").mockRejectedValue(new Error("edit failed"));
      slot.dispatchLocal({ changes: { from: 5, insert: " newer" } });
      choose(path);
      await saving;
      expect(slot.currentState().doc.toString()).toBe("draft newer");
      if (rejected) {
        expect(write).not.toHaveBeenCalled();
        expect(backend.files.has(path)).toBe(false);
        expect(activeTab().input.kind).toBe("untitled");
        expect(model.path).toBe("untitled:Untitled-1");
        expect(model.sync.idle).toBe(false);
        expect(notify).toHaveBeenCalledWith({
          level: "error",
          title: "Cannot save file",
          body: "Untitled files were not saved",
        });
      } else {
        expect(backend.files.get(path)).toBe("draft newer");
        expect(activeTab().input.path).toBe(path);
      }
    } finally {
      choose(path);
      await saving;
      notifications.mockRestore();
    }
  });

  it("offers the registered languages as save-as types", async () => {
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    slot.dispatchLocal({ changes: { from: 0, insert: "{}" } });
    vi.mocked(save).mockResolvedValue("/p/anywhere/x.md");
    await slot.model.save("explicit");
    const call = vi.mocked(save).mock.calls.at(-1)![0]!;
    const types = (call.filters ?? []).map((f: { name: string }) => f.name);
    // Plain text first (the default), registered languages in between, all-files last.
    expect(types[0]).toBe("Text files (*.txt)");
    expect(types.at(-1)).toBe("All files (*.*)");
    // The name carries no extension: the picked type decides it.
    expect(call.defaultPath).toBe("Untitled-1");
    // The name carries no extension: the picked type decides it.
    expect(call.defaultPath).toBe("Untitled-1");
  });

  it("keeps the buffer open and dirty when the save dialog is cancelled", async () => {
    await ctrl!.openUntitled({ focus: false });
    const model = await editActive("draft");
    vi.mocked(save).mockResolvedValue(null);

    await model.save("explicit");
    expect(activeTab().input.kind).toBe("untitled");
    expect(model.getMeta().dirty).toBe(true);
    expect([...backend.files.keys()]).toEqual(["/p/main.rs"]);
  });

  it("asks about a dirty untitled buffer when its last tab closes", async () => {
    await ctrl!.openUntitled({ focus: false });
    const tab = activeTab();
    await editActive("draft");
    const paneId = useTabs.getState().activePane;

    // Cancel keeps the tab.
    ask.mockResolvedValue({ button: "cancel" });
    expect(await ctrl!.closeTab(paneId, tab.id)).toBe(false);
    expect(activeTab().id).toBe(tab.id);

    // Save closes it through the Save As dialog.
    ask.mockResolvedValue({ button: "save" });
    vi.mocked(save).mockResolvedValue("/p/kept.txt");
    expect(await ctrl!.closeTab(paneId, tab.id)).toBe(true);
    expect(Object.values(useTabs.getState().panes).flatMap((p) => p.tabs)).toHaveLength(0);
    expect(backend.files.get("/p/kept.txt")).toBe("draft");
  });

  it("closes an untitled buffer without saving when the user declines", async () => {
    await ctrl!.openUntitled({ focus: false });
    const tab = activeTab();
    await editActive("draft");
    const paneId = useTabs.getState().activePane;
    ask.mockResolvedValue({ button: "discard" });
    expect(await ctrl!.closeTab(paneId, tab.id)).toBe(true);
    expect(Object.values(useTabs.getState().panes).flatMap((p) => p.tabs)).toHaveLength(0);
    expect([...backend.files.keys()]).toEqual(["/p/main.rs"]);
  });

  it("follows the window into another project but not to the Welcome screen", async () => {
    const project = (root: string) => ({ root, name: root, trusted: true, isGit: false, settings: {} }) as never;
    try {
      await ctrl!.openUntitled({ focus: false });
      useProject.setState({ project: project("/a") });
      expect(activeTab().input.kind).toBe("untitled");
      useProject.setState({ project: null });
      expect(Object.values(useTabs.getState().panes).flatMap((p) => p.tabs)).toEqual([]);
    } finally {
      useProject.setState({ project: null });
    }
  });

  it("sends a pending draft edit before the window leaves its project", async () => {
    ctrl!.stop();
    // Keep scheduled edit batches pending until the switch flushes them.
    ctrl = new EditorController(backend, () => {});
    ctrl.start();
    useProject.setState({ lightEdit: true });
    await ctrl.openUntitled({ focus: false });
    const slot = ctrl.slotFor(activeTab().id)!;
    slot.dispatchLocal({ changes: { from: 0, insert: "new draft" } });
    expect((await backend.snapshot(slot.model.doc)).text).toBe("");
    const open = vi.spyOn(commands, "openProject").mockImplementation(async () => {
      expect((await backend.snapshot(slot.model.doc)).text).toBe("new draft");
      return { status: "ok", data: destination };
    });
    try {
      await openProject(destination.root);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      open.mockRestore();
      useProject.setState({ project: null, lightEdit: false });
    }
  });

  it("opens a tab for a draft transferred from another view of the previous project", async () => {
    const draft = await backend.openUntitled(null);
    await backend.edit(draft.id, draft.version, [{ from: 0, to: 0, insert: "shared draft" }]);
    try {
      useProject.setState({
        project: {
          root: "/destination",
          name: "destination",
          displayName: "destination",
          trusted: true,
          isGit: false,
          settings: {},
          carriedUntitled: { [draft.path]: draft.path },
        },
      });
      expect(activeTab().input.path).toBe(draft.path);
      const slot = await ctrl!.ensureSlot(activeTab().id);
      expect(slot?.currentState().doc.toString()).toBe("shared draft");
      expect(slot?.model.getMeta().dirty).toBe(true);
    } finally {
      useProject.setState({ project: null });
    }
  });

  it("binds the carried tab to the destination when its source open is still pending", async () => {
    const source = await backend.openUntitled(null);
    const destination = { ...source, id: source.id + 1, text: "carried draft", dirty: true };
    const project = {
      root: "/source",
      name: "source",
      displayName: "source",
      trusted: true,
      isGit: false,
      settings: {},
    };
    useProject.setState({ project, lightEdit: false });
    let releaseSource!: () => void;
    const sourceReply = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    const open = vi
      .spyOn(backend, "openUntitled")
      .mockImplementationOnce(async () => {
        await sourceReply;
        return source;
      })
      .mockResolvedValueOnce(destination);
    const openingSource = ctrl!.openInput(untitledInput(source.path), { focus: false });
    try {
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      useProject.setState({
        project: { ...project, root: "/destination", carriedUntitled: { [source.path]: source.path } },
      });
      const openingDestination = ctrl!.ensureSlot(activeTab().id);
      releaseSource();
      await openingSource;
      const slot = await openingDestination;
      expect(slot?.model.doc).toBe(destination.id);
      expect(slot?.currentState().doc.toString()).toBe("carried draft");
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      releaseSource();
      await openingSource;
      useProject.setState({ project: null });
    }
  });

  it.each(["untitled:Untitled-1", "untitled:Untitled-2", null])(
    "binds a carried draft to the destination registry at %s",
    async (destination) => {
      const original = "untitled:Untitled-1";
      const next = "draft from the previous window";
      const other = "draft in the destination project";
      const project = {
        root: "/destination",
        name: "destination",
        displayName: "destination",
        trusted: true,
        isGit: false,
        settings: {},
      };
      const intoLightEdit = destination === original;
      useProject.setState({ project: intoLightEdit ? project : null, lightEdit: !intoLightEdit });
      await ctrl!.openUntitled({ focus: false });
      const old = await editActive(next);
      const paths: Record<string, string> = destination ? { [original]: destination } : {};
      const open = vi.spyOn(backend, "openUntitled").mockImplementation(async (name) => ({
        ...(await backend.snapshot(old.doc)),
        id: old.doc + 10,
        path: name!,
        uri: name!,
        text: name === destination ? next : other,
      }));
      try {
        useProject.setState(
          intoLightEdit
            ? { project: null, lightEdit: true, lightEditCarriedUntitled: paths }
            : { project: { ...project, carriedUntitled: paths }, lightEdit: false },
        );
        if (destination) {
          expect(activeTab().input.path).toBe(destination);
          const slot = await ctrl!.ensureSlot(activeTab().id);
          expect(slot?.model.doc).toBe(old.doc + 10);
          expect(slot?.currentState().doc.toString()).toBe(next);
          expect(open).toHaveBeenCalledWith(destination);
        } else {
          expect(Object.values(useTabs.getState().panes).flatMap((p) => p.tabs)).toEqual([]);
          expect(open).not.toHaveBeenCalled();
        }
      } finally {
        useProject.setState({ project: null, lightEdit: false, lightEditCarriedUntitled: undefined });
      }
    },
  );

  it("keeps the draft open when a project switch cannot flush its edits", async () => {
    useProject.setState({ lightEdit: true });
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    vi.spyOn(backend, "edit").mockRejectedValue(new Error("edit failed"));
    vi.spyOn(backend, "snapshot").mockRejectedValue(new Error("snapshot failed"));
    slot.dispatchLocal({ changes: { from: 0, insert: "pending draft" } });
    const open = vi.spyOn(commands, "openProject").mockResolvedValue({ status: "ok", data: destination });
    try {
      await expect(openProject(destination.root)).rejects.toThrow("Untitled files were not saved");
      expect(open).not.toHaveBeenCalled();
      expect(useProject.getState().lightEdit).toBe(true);
      expect(slot.currentState().doc.toString()).toBe("pending draft");
      expect(slot.model.sync.idle).toBe(false);
    } finally {
      open.mockRestore();
      useProject.setState({ project: null, lightEdit: false });
    }
  });

  it("retains rejected untitled edits when a recovery snapshot succeeds", async () => {
    useProject.setState({ lightEdit: true });
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    vi.spyOn(backend, "edit").mockRejectedValueOnce(new Error("edit failed"));
    slot.dispatchLocal({ changes: { from: 0, insert: "unsent draft" } });
    const open = vi.spyOn(commands, "openProject").mockResolvedValue({ status: "ok", data: destination });
    try {
      await expect(openProject(destination.root)).rejects.toThrow("Untitled files were not saved");
      expect(open).not.toHaveBeenCalled();
      expect(slot.currentState().doc.toString()).toBe("unsent draft");
      expect(slot.model.sync.idle).toBe(false);
      await openProject(destination.root);
      expect(open).toHaveBeenCalledOnce();
      expect((await backend.snapshot(slot.model.doc)).text).toBe("unsent draft");
    } finally {
      open.mockRestore();
      useProject.setState({ project: null, lightEdit: false });
    }
  });

  it("blocks Save As while draft edits remain unconfirmed", async () => {
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    vi.spyOn(backend, "edit").mockRejectedValue(new Error("edit failed"));
    slot.dispatchLocal({ changes: { from: 0, insert: "pending draft" } });
    await expect(slot.model.save("explicit")).rejects.toThrow("Untitled files were not saved");
    expect(save).not.toHaveBeenCalled();
    expect(slot.currentState().doc.toString()).toBe("pending draft");
  });

  it.each(["discard", "cancel", "save"] as const)("offers %s even if a draft edit was rejected", async (button) => {
    await ctrl!.openUntitled({ focus: false });
    const slot = ctrl!.slotFor(activeTab().id)!;
    vi.spyOn(backend, "edit").mockRejectedValue(new Error("edit failed"));
    slot.dispatchLocal({ changes: { from: 0, insert: "pending draft" } });
    await slot.model.sync.whenIdle();
    const prompt = vi.fn(async () => ({ button, checked: false }));
    const onSaveFailed = vi.fn();
    try {
      const close = await decideClose(
        {
          quitting: false,
          windows: 1,
          confirmExit: false,
          confirmTerminate: false,
          processes: [],
          dirty: Number(slot.model.getMeta().dirty),
          project: "project",
        },
        {
          ask: prompt,
          prepareClose: () => ctrl!.prepareClose(),
          saveAll: () => ctrl!.saveAll(),
          disableConfirmExit: async () => {},
          disableConfirmTerminate: async () => {},
          runningProcesses: async () => [],
          onSaveFailed,
        },
      );
      expect(prompt).toHaveBeenCalledOnce();
      expect(close).toBe(button === "discard");
      expect(onSaveFailed).toHaveBeenCalledTimes(button === "save" ? 1 : 0);
      expect(slot.currentState().doc.toString()).toContain("pending draft");
      expect(slot.model.sync.idle).toBe(false);
    } finally {
      ctrl!.cancelClose();
    }
  });

  it("reuses the buffer for a re-opened untitled name and shares it across tabs", async () => {
    const info = await backend.openUntitled(null);
    const twice = await backend.openUntitled("untitled:Untitled-1");
    expect(twice.id).toBe(info.id);
    await ctrl!.openInput(untitledInput(info.path), { focus: false });
    await ctrl!.openInput(untitledInput(info.path), { focus: false, side: true });
    const tabs = Object.values(useTabs.getState().panes).flatMap((p) => p.tabs);
    expect(tabs).toHaveLength(2);
    expect(ctrl!.slotFor(tabs[0]!.id)!.model).toBe(ctrl!.slotFor(tabs[1]!.id)!.model);
  });
});
