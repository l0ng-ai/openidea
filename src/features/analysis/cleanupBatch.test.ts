import { undo } from "@codemirror/commands";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _provideDocumentAttacher, editorsFor, registerSaveParticipant } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { EditorController, useTabs } from "@/editor/core/controller";
import { storeSession } from "@/editor/core/model/session";
import { initialTabsState } from "@/editor/core/model/tabs";
import type { CodeAction, FileEntry } from "@/platform/ipc";
import * as workbench from "@/workbench/contributions";
import { runReformat } from "./cleanup";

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
