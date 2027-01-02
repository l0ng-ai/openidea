import { afterEach, describe, expect, it, vi } from "vitest";
import { trackFileMove } from "@/platform/fileOps";
import { emitLocalIdeEvent, onIdeEvent } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { getNavigationHistory, openEditorPaths } from "./api";
import { createMemoryBackend } from "./core/backend";
import { EditorController, useTabs } from "./core/controller";
import { initialTabsState } from "./core/model/tabs";
import { editorsFollowAppliedMoves } from "./fileMoves";

let ctrl: EditorController | null = null;

afterEach(() => {
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
});

function setup(files: Record<string, string>) {
  const backend = createMemoryBackend(files);
  backend.onFsChanged = (h) => onIdeEvent("fsChanged", h);
  backend.onExcludedDirsChanged = (h) => onIdeEvent("excludedDirsChanged", h);
  const controller = new EditorController(backend);
  controller.start();
  ctrl = controller;
  provideEditorService({
    openFile: (path, o) => controller.openFile(path, o),
    lastTextEditor: () => controller.lastTextEditor(),
    activePath: () => controller.activePath(),
    closePath: (path) => controller.closePath(path),
    withoutNavigationHistory: (run) => controller.withoutNavigationHistory(run),
    saveAll: async () => {},
  } as Partial<EditorService> as EditorService);
  return { controller, backend };
}

const tabPaths = () =>
  Object.values(useTabs.getState().panes).flatMap((pane) => pane.tabs.map((tab) => tab.input.path));

it("a renamed active file stays the active editor", async () => {
  const { controller, backend } = setup({ "/p/A.java": "class A {}", "/p/B.java": "class B {}" });
  await controller.openFile("/p/B.java", { focus: false });
  await controller.openFile("/p/A.java", { focus: false });
  backend.files.set("/p/Renamed.java", backend.files.get("/p/A.java")!);
  backend.files.delete("/p/A.java");

  await editorsFollowAppliedMoves([{ from: "/p/A.java", to: "/p/Renamed.java" }]);

  expect(tabPaths()).toEqual(["/p/B.java", "/p/Renamed.java"]);
  expect(controller.activePath()).toBe("/p/Renamed.java");
});

it("a renamed background file leaves the active editor in place", async () => {
  const { controller, backend } = setup({ "/p/A.java": "class A {}", "/p/B.java": "class B {}" });
  await controller.openFile("/p/A.java", { focus: false });
  await controller.openFile("/p/B.java", { focus: false });
  backend.files.set("/p/Renamed.java", backend.files.get("/p/A.java")!);
  backend.files.delete("/p/A.java");

  await editorsFollowAppliedMoves([{ from: "/p/A.java", to: "/p/Renamed.java" }]);

  expect(tabPaths().sort()).toEqual(["/p/B.java", "/p/Renamed.java"]);
  expect(controller.activePath()).toBe("/p/B.java");
});

it("keeps the previous text selection when a file is renamed from an agent tab", async () => {
  const { controller, backend } = setup({ "/p/a.ts": "abc\ndef" });
  await controller.openFile("/p/a.ts", { selection: { line: 0, col: 1, endLine: 1, endCol: 2 } });
  await controller.openInput({ kind: "agent-session", key: "first" });
  backend.files.set("/p/b.ts", backend.files.get("/p/a.ts")!);
  backend.files.delete("/p/a.ts");
  await editorsFollowAppliedMoves([{ from: "/p/a.ts", to: "/p/b.ts" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(controller.lastTextEditor()?.path).toBe("/p/b.ts");
  expect(controller.lastTextEditor()?.state.selection.main).toMatchObject({ from: 1, to: 6 });
});

it("drops a selection when a rename rewrites the document under an agent tab", async () => {
  const { controller, backend } = setup({ "/p/a.ts": "abc\ndef" });
  await controller.openFile("/p/a.ts", { selection: { line: 0, col: 1, endLine: 1, endCol: 2 } });
  await controller.openInput({ kind: "agent-session", key: "first" });
  backend.files.set("/p/b.ts", "import x;\n\nabc\ndef");
  backend.files.delete("/p/a.ts");
  await editorsFollowAppliedMoves([{ from: "/p/a.ts", to: "/p/b.ts" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(controller.lastTextEditor()?.path).toBe("/p/b.ts");
  expect(controller.lastTextEditor()?.state.selection.main.empty).toBe(true);
});

it("keeps the last text tab and its selection across a folder rename from an agent", async () => {
  const { controller, backend } = setup({ "/p/d/a.ts": "abc", "/p/d/b.ts": "b", "/p/d/c.ts": "c" });
  await controller.openFile("/p/d/a.ts");
  await controller.openFile("/p/d/b.ts");
  await controller.openFile("/p/d/c.ts");
  await controller.openFile("/p/d/a.ts", { selection: { line: 0, col: 1, endLine: 0, endCol: 3 } });
  await controller.openInput({ kind: "agent-session", key: "first" });
  for (const [path, text] of [...backend.files]) {
    backend.files.set(path.replace("/d/", "/e/"), text);
    backend.files.delete(path);
  }
  await editorsFollowAppliedMoves([{ from: "/p/d", to: "/p/e" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(controller.lastTextEditor()?.path).toBe("/p/e/a.ts");
  expect(controller.lastTextEditor()?.state.selection.main).toMatchObject({ from: 1, to: 3 });
});

it("reports the surviving tab's path when two paths share a document", async () => {
  const { controller, backend } = setup({ "/p/lib/a.ts": "abc" });
  const open = backend.open.bind(backend);
  backend.open = (path) => open(path === "/p/app/a.ts" ? "/p/lib/a.ts" : path);
  await controller.openFile("/p/lib/a.ts");
  await controller.openFile("/p/app/a.ts");
  await controller.openInput({ kind: "agent-session", key: "first" });
  await controller.closePath("/p/lib/a.ts");
  expect(openEditorPaths()).toEqual(["/p/app/a.ts"]);
  expect(controller.lastTextEditor()?.path).toBe("/p/app/a.ts");
});

const renameOnDisk = (files: Map<string, string>, from: string, to: string) => {
  for (const [path, text] of [...files])
    if (path === from || path.startsWith(`${from}/`)) {
      files.set(to + path.slice(from.length), text);
      files.delete(path);
    }
};

it("Back returns to a place in a renamed file", async () => {
  const { controller, backend } = setup({ "/p/A.java": "a\n", "/p/B.java": "0\n1\n2\n3\n", "/p/C.java": "c\n" });
  await controller.openFile("/p/A.java");
  await controller.openFile("/p/B.java", { selection: { line: 3, col: 1 } });
  await controller.openFile("/p/C.java");
  renameOnDisk(backend.files, "/p/B.java", "/p/R.java");

  await editorsFollowAppliedMoves([{ from: "/p/B.java", to: "/p/R.java" }]);

  expect(getNavigationHistory().entries.map((e) => e.path)).toEqual(["/p/A.java", "/p/R.java", "/p/C.java"]);
  await controller.back();
  expect(controller.activeCursor()).toMatchObject({ path: "/p/R.java", line: 3, col: 1 });
  await controller.back();
  expect(controller.activePath()).toBe("/p/A.java");
});

it("Back follows files of a renamed folder, including closed ones", async () => {
  const { controller, backend } = setup({ "/p/d/a.ts": "0\n1\n2\n", "/p/b.ts": "b\n" });
  await controller.openFile("/p/d/a.ts", { selection: { line: 2, col: 0 } });
  await controller.openFile("/p/b.ts");
  await controller.closePath("/p/d/a.ts");
  renameOnDisk(backend.files, "/p/d", "/p/e");

  await editorsFollowAppliedMoves([{ from: "/p/d", to: "/p/e" }]);
  await controller.back();

  expect(controller.activeCursor()).toMatchObject({ path: "/p/e/a.ts", line: 2 });
});

it("Last Edit Location goes to an edit in a renamed file", async () => {
  const { controller, backend } = setup({ "/p/A.java": "a\n", "/p/B.java": "0\n1\n2\n" });
  await controller.openFile("/p/B.java", { selection: { line: 2, col: 0 } });
  controller.onUserEdit(controller.activeSlot!);
  await controller.openFile("/p/A.java");
  renameOnDisk(backend.files, "/p/B.java", "/p/R.java");

  await editorsFollowAppliedMoves([{ from: "/p/B.java", to: "/p/R.java" }]);

  expect(await controller.lastEditLocation()).toBe(true);
  expect(controller.activeCursor()).toMatchObject({ path: "/p/R.java", line: 2 });
});

it("keeps the history of a renamed file when the watcher reports its old path first", async () => {
  const { controller, backend } = setup({ "/p/A.java": "a\n", "/p/B.java": "0\n1\n", "/p/C.java": "c\n" });
  await controller.openFile("/p/A.java");
  await controller.openFile("/p/B.java", { selection: { line: 1, col: 0 } });
  await controller.openFile("/p/C.java");

  await trackFileMove(null, async () => {
    renameOnDisk(backend.files, "/p/B.java", "/p/R.java");
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/R.java"], modified: [], removed: ["/p/B.java"] });
    await editorsFollowAppliedMoves([{ from: "/p/B.java", to: "/p/R.java" }]);
  });
  await Promise.resolve();

  expect(getNavigationHistory().entries.map((e) => e.path)).toEqual(["/p/A.java", "/p/R.java", "/p/C.java"]);
});

it("still forgets the places of a deleted file", async () => {
  const { controller, backend } = setup({ "/p/A.java": "a\n", "/p/B.java": "b\n", "/p/C.java": "c\n" });
  await controller.openFile("/p/A.java");
  await controller.openFile("/p/B.java");
  await controller.openFile("/p/C.java");
  backend.files.delete("/p/B.java");

  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/B.java"] });

  expect(getNavigationHistory().entries.map((e) => e.path)).toEqual(["/p/A.java", "/p/C.java"]);
});

describe("files deleted in an ignored folder", () => {
  const opened = async () => {
    const { controller, backend } = setup({ "/p/A.java": "a\n", "/p/notes/a.log": "log\n", "/p/notes/b.log": "log\n" });
    await controller.openFile("/p/notes/a.log");
    await controller.openFile("/p/notes/b.log");
    await controller.openFile("/p/A.java");
    const isMissing = vi.fn(async (path: string) => !backend.files.has(path));
    backend.isMissing = isMissing;
    return { controller, backend, isMissing };
  };

  it.each(["/p/notes", "/p"])("closes the clean tab when %s is reported", async (dir) => {
    const { backend, isMissing } = await opened();
    backend.files.delete("/p/notes/a.log");

    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: [dir] });

    await vi.waitFor(() => expect(tabPaths()).toEqual(["/p/notes/b.log", "/p/A.java"]));
    if (dir === "/p/notes") expect(isMissing).not.toHaveBeenCalledWith("/p/A.java");
  });

  it("keeps the tab and the history of a file with unsaved edits", async () => {
    const { controller, backend, isMissing } = await opened();
    await controller.openFile("/p/notes/a.log");
    const state = useTabs.getState();
    const slot = (await controller.ensureSlot(state.panes[state.activePane]!.active!))!;
    const end = slot.currentState().doc.length;
    slot.dispatchLocal({ changes: { from: end, to: end, insert: "dirty\n" }, userEvent: "input.type" });
    await vi.waitFor(() => expect(controller.manager.get("/p/notes/a.log")?.getMeta().dirty).toBe(true));
    backend.files.delete("/p/notes/a.log");
    const history = getNavigationHistory().entries.map((e) => e.path);

    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/notes"] });
    await vi.waitFor(() => expect(isMissing).toHaveBeenCalledWith("/p/notes/a.log"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(tabPaths()).toContain("/p/notes/a.log");
    expect(getNavigationHistory().entries.map((e) => e.path)).toEqual(history);
  });

  it("leaves the tab of an archive's entry open", async () => {
    const { isMissing } = await opened();
    const entry = { key: "jar", input: { kind: "text", key: "jar", path: "/p/notes/lib.jar!/A.class" } };
    useTabs.setState((state) => {
      const pane = state.panes[state.activePane]!;
      return {
        panes: { ...state.panes, [pane.id]: { ...pane, tabs: [...pane.tabs, { ...pane.tabs[0]!, ...entry }] } },
      };
    });

    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/notes"] });
    await vi.waitFor(() => expect(isMissing).toHaveBeenCalledWith("/p/notes/b.log"));

    expect(isMissing).not.toHaveBeenCalledWith("/p/notes/lib.jar!/A.class");
    expect(tabPaths()).toContain("/p/notes/lib.jar!/A.class");
  });
});
