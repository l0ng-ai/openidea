import { undo } from "@codemirror/commands";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _provideDocumentAttacher, editorsFor, registerSaveParticipant } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { storeSession } from "@/editor/core/model/session";
import { initialTabsState } from "@/editor/core/model/tabs";
import type { CodeAction, FileEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import * as workbench from "@/workbench/contributions";
import { cancelTask, useTasks } from "@/workbench/tasks";
import { runCodeCleanup, runReformat } from "./cleanup";

const ipc = vi.hoisted(() => ({
  isTauri: vi.fn(),
  languages: vi.fn(),
  fsReadDir: vi.fn(),
  lspFormat: vi.fn(),
  lspCodeActions: vi.fn(),
  lspApplyCodeAction: vi.fn(),
  vcsStatus: vi.fn(),
  vcsLineHunks: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: ipc.isTauri, commands: { ...actual.commands, ...ipc } };
});

const root = "/batch-reformat";
const entry = (path: string, kind: FileEntry["kind"] = "file"): FileEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind,
  size: 0,
  mtimeMs: null,
  ignored: false,
  excluded: false,
  hidden: false,
});
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const range = (line: number, end: number) => ({ start: { line, col: 0 }, end: { line, col: end } });
const notify = vi.fn();
let editor: EditorController | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  ipc.isTauri.mockReturnValue(false);
  ipc.languages.mockResolvedValue([{ extensions: ["java"] }]);
  vi.spyOn(workbench, "notifications").mockReturnValue({ notify });
});

afterEach(() => {
  editor?.stop();
  editor = undefined;
  _provideDocumentAttacher(null);
  workbench.provideEditorService(undefined);
  useTabs.setState(initialTabsState(), true);
  useTasks.setState({ tasks: [], indexing: null });
  useProject.setState({ project: null });
  storeSession(root, null);
  vi.restoreAllMocks();
});

function setup(files: Record<string, string>) {
  const backend = createMemoryBackend(files);
  const controller = (editor = new EditorController(backend));
  controller.start();
  _provideDocumentAttacher((path, options) => controller.attachDocument(path, options));
  const openFile = vi.fn(controller.openFile.bind(controller));
  const closePath = vi.fn(controller.closePath.bind(controller));
  workbench.provideEditorService({
    openFile,
    closePath,
    openInput: controller.openInput.bind(controller),
    activePath: controller.activePath.bind(controller),
    activeCursor: controller.activeCursor.bind(controller),
    openPaths: controller.openPaths.bind(controller),
    saveAll: controller.saveAll.bind(controller),
  });
  return { backend, controller, openFile, closePath };
}

it("reformats a directory and optimizes imports without opening, closing, or selecting tabs", async () => {
  const active = `${root}/Active.java`;
  const inactive = `${root}/Inactive.java`;
  const unopened = `${root}/src/Unopened.java`;
  const masked = `${root}/src/Skipped.java`;
  const input = "import z.Z;\nclass C{}\n";
  const organized = "import a.A;\n";
  const formatted = `${organized}class C {}\n`;
  const { backend, controller, openFile, closePath } = setup({
    [active]: input,
    [inactive]: input,
    [unopened]: input,
    [masked]: input,
  });
  storeSession(root, {
    version: 1,
    layout: { kind: "pane", tabs: [{ path: inactive }, { path: active }], active: 1 },
    activePane: 0,
    files: {},
  });
  await controller.restoreSession(root);
  const tabs = useTabs.getState().panes[useTabs.getState().activePane]!.tabs;
  const activeSlot = await controller.ensureSlot(tabs[1]!.id);
  expect(controller.slotFor(tabs[0]!.id)).toBeNull();
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = activeSlot!.mount(parent);
  controller.onMounted(activeSlot!);
  view.focus();
  const focused = document.activeElement;
  const tabsChanged = vi.fn();
  const unsubscribe = useTabs.subscribe(tabsChanged);
  try {
    ipc.isTauri.mockReturnValue(true);
    ipc.fsReadDir.mockImplementation(async (path) =>
      ok(
        path === root
          ? [entry(active), entry(inactive), entry(`${root}/src`, "dir")]
          : [entry(unopened), entry(masked)],
      ),
    );
    const organize: CodeAction = {
      kind: "source.organizeImports",
      title: "Organize Imports",
      isPreferred: true,
      disabledReason: null,
      edit: null,
      command: { title: "Organize Imports", command: "organizeImports", arguments: [] },
      data: null,
      server: 1,
    };
    const pluginOrganize: CodeAction = {
      ...organize,
      server: 0,
      edit: { files: [], preconditions: [] },
      command: null,
      data: JSON.stringify({ plugin: "test", open: unopened }),
    };
    ipc.lspCodeActions.mockImplementation(async (doc) =>
      ok([backend.docs.get(doc)?.path === inactive ? pluginOrganize : organize]),
    );
    ipc.lspApplyCodeAction.mockImplementation(async (doc) => {
      backend.patch(doc, [{ from: 0, to: organized.length, insert: organized }]);
      return ok(null);
    });
    ipc.lspFormat.mockImplementation(async (doc, target) => {
      expect(target).toBeNull();
      expect((await backend.snapshot(doc)).text).toBe(`${organized}class C{}\n`);
      return ok([{ range: range(1, 9), new_text: "class C {}" }]);
    });

    await runReformat([{ path: root, dir: true }], {
      recursive: true,
      optimizeImports: true,
      mask: "*.java, !Skipped.java",
      changedTextOnly: false,
    });

    expect(openFile).not.toHaveBeenCalled();
    expect(closePath).not.toHaveBeenCalled();
    expect(tabsChanged).not.toHaveBeenCalled();
    expect(controller.activeInput()?.path).toBe(active);
    expect(document.activeElement).toBe(focused);
    expect(view.state.doc.toString()).toBe(formatted);
    expect(controller.slotFor(tabs[0]!.id)?.state.doc.toString()).toBe(formatted);
    expect(editorsFor(unopened)).toEqual([]);
    expect(backend.files.get(active)).toBe(formatted);
    expect(backend.files.get(inactive)).toBe(formatted);
    expect(backend.files.get(unopened)).toBe(formatted);
    expect(backend.files.get(masked)).toBe(input);
    await vi.waitFor(() => expect(controller.manager.get(unopened)).toBeUndefined());
    expect(ipc.lspApplyCodeAction).toHaveBeenCalledTimes(3);
    expect(ipc.lspApplyCodeAction).toHaveBeenCalledWith(controller.slotFor(tabs[0]!.id)?.model.doc, {
      ...pluginOrganize,
      data: null,
    });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Reformatted 3 of 3 files" }));

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(`${organized}class C{}\n`);
    const inactiveSlot = controller.slotFor(tabs[0]!.id)!;
    expect(undo({ state: inactiveSlot.state, dispatch: (tr) => inactiveSlot.dispatchLocal(tr) })).toBe(true);
    expect(inactiveSlot.state.doc.toString()).toBe(`${organized}class C{}\n`);
    await Promise.all([activeSlot!.model.sync.whenIdle(), inactiveSlot.model.sync.whenIdle()]);
  } finally {
    unsubscribe();
    activeSlot!.unmount(false);
    parent.remove();
  }
});

it("formats only changed lines of an unopened file and saves without running save actions", async () => {
  const changed = `${root}/Changed.java`;
  const clean = `${root}/Clean.java`;
  const nested = `${root}/src/Nested.java`;
  const input = "class C{\nint n;\n}\n";
  const { backend, openFile } = setup({ [changed]: input, [clean]: input, [nested]: input });
  ipc.isTauri.mockReturnValue(true);
  ipc.fsReadDir.mockResolvedValue(ok([entry(changed), entry(clean), entry(`${root}/src`, "dir")]));
  ipc.vcsStatus.mockResolvedValue(ok([{ path: changed }, { path: nested }]));
  ipc.vcsLineHunks.mockResolvedValue(ok([{ start: 1, lines: 1 }]));
  ipc.lspFormat.mockResolvedValue(
    ok([
      { range: range(0, 8), new_text: "class C {" },
      { range: range(1, 6), new_text: "    int n;" },
    ]),
  );
  const beforeSave = vi.fn();
  const dispose = registerSaveParticipant({ id: "test.formatOnSave", order: 50, beforeSave });
  try {
    await runReformat([{ path: root, dir: true }], {
      recursive: false,
      optimizeImports: false,
      mask: "",
      changedTextOnly: true,
    });

    expect(openFile).not.toHaveBeenCalled();
    expect(ipc.fsReadDir).toHaveBeenCalledExactlyOnceWith(root);
    expect(ipc.vcsLineHunks).toHaveBeenCalledExactlyOnceWith(changed);
    expect(ipc.lspFormat).toHaveBeenCalledExactlyOnceWith(expect.any(Number), range(1, 6), expect.any(Object));
    expect(ipc.lspCodeActions).not.toHaveBeenCalled();
    expect(beforeSave).not.toHaveBeenCalled();
    expect(backend.files.get(changed)).toBe("class C{\n    int n;\n}\n");
    expect(backend.files.get(clean)).toBe(input);
    expect(backend.files.get(nested)).toBe(input);
  } finally {
    dispose();
  }
});

it("cancels Code Cleanup mid-file without applying late edits, saving the cancelled file, or sticking state", async () => {
  const first = `${root}/A.java`;
  const second = `${root}/B.java`;
  const input = "class C{}\n";
  const fixed = "class C { }\n";
  const formatted = "class C {}\n";
  const { backend, controller } = setup({ [first]: input, [second]: input });
  useProject.setState({ project: { root } as never });
  ipc.isTauri.mockReturnValue(true);
  ipc.languages.mockResolvedValue([{ extensions: ["java"], languageServers: ["jdtls"] }]);
  ipc.fsReadDir.mockResolvedValue(ok([entry(first), entry(second)]));

  const fixAction: CodeAction = {
    kind: "source.fixAll",
    title: "Fix All",
    isPreferred: true,
    disabledReason: null,
    edit: null,
    command: { title: "Fix All", command: "fixAll", arguments: [] },
    data: null,
    server: 1,
  };
  const pendingSecondFix = deferred<{ status: "ok"; data: CodeAction[] }>();
  let secondDoc: number | null = null;
  ipc.lspCodeActions.mockImplementation(async (doc, _range, kinds) => {
    const path = backend.docs.get(doc)?.path;
    if (kinds?.[0] === "source.fixAll" && path === second) {
      secondDoc = doc;
      return pendingSecondFix.promise;
    }
    return ok(kinds?.[0] === "source.fixAll" ? [fixAction] : []);
  });
  ipc.lspApplyCodeAction.mockImplementation(async (doc) => {
    backend.patch(doc, [{ from: 0, to: input.length, insert: fixed }]);
    return ok(null);
  });
  ipc.lspFormat.mockResolvedValue(ok([{ range: range(0, 11), new_text: "class C {}" }]));

  const run = runCodeCleanup(
    { kind: "project", directory: "" },
    { fixAll: true, optimizeImports: true, reformat: true },
  );

  // Wait until file 1 finished and file 2 is awaiting source.fixAll.
  await vi.waitFor(() => expect(secondDoc).not.toBeNull());
  expect(backend.files.get(first)).toBe(formatted);
  expect(useTasks.getState().tasks.some((t) => t.id === "code.cleanup" && !t.done)).toBe(true);

  // Cancel from Background Tasks while file 2's LSP request is still pending.
  cancelTask("code.cleanup");
  pendingSecondFix.resolve(ok([fixAction]));
  await run;

  // File 2 was never mutated, formatted, or saved; file 1 stayed clean; task was removed.
  expect(backend.files.get(first)).toBe(formatted);
  expect(backend.files.get(second)).toBe(input);
  expect(ipc.lspApplyCodeAction).toHaveBeenCalledTimes(1);
  expect(ipc.lspFormat).toHaveBeenCalledTimes(1);
  expect(useTasks.getState().tasks.find((t) => t.id === "code.cleanup")).toBeUndefined();
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Code Cleanup cancelled after 1 of 2 files" }));
  await vi.waitFor(() => expect(controller.manager.get(second)).toBeUndefined());

  // State is not stuck: a subsequent run executes cleanly.
  ipc.lspCodeActions.mockResolvedValue(ok([]));
  ipc.lspFormat.mockResolvedValue(ok([{ range: range(0, 10), new_text: "class C {}" }]));
  notify.mockClear();
  await runCodeCleanup({ kind: "project", directory: "" }, { fixAll: false, optimizeImports: false, reformat: true });
  expect(backend.files.get(second)).toBe(formatted);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Code Cleanup processed 2 files" }));
});

it("drops late formatting edits if cancelled after an earlier step edited the file, without leaking a dirty buffer", async () => {
  const only = `${root}/A.java`;
  const input = "class C{}\n";
  const fixed = "class C { }\n";
  const { backend, controller } = setup({ [only]: input });
  useProject.setState({ project: { root } as never });
  ipc.isTauri.mockReturnValue(true);
  ipc.languages.mockResolvedValue([{ extensions: ["java"], languageServers: ["jdtls"] }]);
  ipc.fsReadDir.mockResolvedValue(ok([entry(only)]));

  const fixAction: CodeAction = {
    kind: "source.fixAll",
    title: "Fix All",
    isPreferred: true,
    disabledReason: null,
    edit: null,
    command: { title: "Fix All", command: "fixAll", arguments: [] },
    data: null,
    server: 1,
  };
  const pendingFormat = deferred<{
    status: "ok";
    data: Array<{ range: ReturnType<typeof range>; new_text: string }>;
  }>();
  ipc.lspCodeActions.mockImplementation(async (_doc, _range, kinds) =>
    ok(kinds?.[0] === "source.fixAll" ? [fixAction] : []),
  );
  ipc.lspApplyCodeAction.mockImplementation(async (doc) => {
    backend.patch(doc, [{ from: 0, to: input.length, insert: fixed }]);
    return ok(null);
  });
  ipc.lspFormat.mockReturnValue(pendingFormat.promise);

  const run = runCodeCleanup(
    { kind: "project", directory: "" },
    { fixAll: true, optimizeImports: false, reformat: true },
  );

  await vi.waitFor(() => expect(ipc.lspFormat).toHaveBeenCalledTimes(1));
  cancelTask("code.cleanup");
  pendingFormat.resolve(ok([{ range: range(0, 11), new_text: "class C {}" }]));
  await run;

  // Late formatting edit was skipped; the earlier completed fixAll step was saved and the model released.
  expect(backend.files.get(only)).toBe(fixed);
  await vi.waitFor(() => expect(controller.manager.get(only)).toBeUndefined());
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Code Cleanup cancelled after 0 of 1 files" }));
});

it("continues cleaning remaining files when saving one file fails and avoids saving untouched open tabs", async () => {
  const broken = `${root}/A.java`;
  const untouched = `${root}/B.java`;
  const good = `${root}/C.java`;
  const input = "class C{}\n";
  const formatted = "class C {}\n";
  const { backend, controller } = setup({ [broken]: input, [untouched]: input, [good]: input });
  useProject.setState({ project: { root } as never });

  // Open B.java with an unsaved edit that cleanup will not touch.
  await controller.openFile(untouched);
  const tab = useTabs.getState().panes[useTabs.getState().activePane]!.tabs[0]!;
  const slot = (await controller.ensureSlot(tab.id))!;
  slot.dispatchLocal({ changes: { from: 0, to: 0, insert: "// draft\n" } });
  await slot.model.sync.whenIdle();

  const origSave = backend.save.bind(backend);
  backend.save = async (doc) => {
    if (backend.docs.get(doc)?.path === broken) throw new Error("read-only file");
    return origSave(doc);
  };

  ipc.isTauri.mockReturnValue(true);
  ipc.languages.mockResolvedValue([{ extensions: ["java"], languageServers: ["jdtls"] }]);
  ipc.fsReadDir.mockResolvedValue(ok([entry(broken), entry(untouched), entry(good)]));
  ipc.lspCodeActions.mockResolvedValue(ok([]));
  ipc.lspFormat.mockImplementation(async (doc) => {
    const path = backend.docs.get(doc)?.path;
    return ok(path === untouched ? [] : [{ range: range(0, 9), new_text: "class C {}" }]);
  });

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runCodeCleanup({ kind: "project", directory: "" }, { fixAll: false, optimizeImports: false, reformat: true });
  } finally {
    warn.mockRestore();
  }

  // C.java succeeded despite A.java failing on save; B.java kept its unsaved user draft without writing disk.
  expect(backend.files.get(good)).toBe(formatted);
  expect(backend.files.get(untouched)).toBe(input);
  expect(slot.model.getMeta().dirty).toBe(true);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Code Cleanup processed 2 files" }));
});

it("blocks overlapping runs during directory walk and aborts cleanly if the project closes mid-run", async () => {
  const only = `${root}/A.java`;
  const input = "class C{}\n";
  const { backend } = setup({ [only]: input });
  useProject.setState({ project: { root } as never });
  ipc.isTauri.mockReturnValue(true);
  ipc.languages.mockResolvedValue([{ extensions: ["java"], languageServers: ["jdtls"] }]);

  const walk = deferred<{ status: "ok"; data: FileEntry[] }>();
  ipc.fsReadDir.mockReturnValue(walk.promise);
  ipc.lspFormat.mockResolvedValue(ok([{ range: range(0, 9), new_text: "class C {}" }]));

  const firstRun = runCodeCleanup(
    { kind: "project", directory: "" },
    { fixAll: false, optimizeImports: false, reformat: true },
  );
  await vi.waitFor(() => expect(ipc.fsReadDir).toHaveBeenCalledTimes(1));

  // Second overlapping call during walk is ignored.
  await runCodeCleanup({ kind: "project", directory: "" }, { fixAll: false, optimizeImports: false, reformat: true });
  expect(ipc.fsReadDir).toHaveBeenCalledTimes(1);

  // Closing the project aborts before any file is touched or notified.
  useProject.setState({ project: null });
  walk.resolve(ok([entry(only)]));
  await firstRun;

  expect(ipc.lspFormat).not.toHaveBeenCalled();
  expect(backend.files.get(only)).toBe(input);
  expect(notify).not.toHaveBeenCalled();
});
