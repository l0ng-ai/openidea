import { afterEach, expect, it } from "vitest";
import { onIdeEvent } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { openEditorPaths } from "./api";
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
  const controller = new EditorController(backend);
  controller.start();
  ctrl = controller;
  provideEditorService({
    openFile: (path, o) => controller.openFile(path, o),
    lastTextEditor: () => controller.lastTextEditor(),
    activePath: () => controller.activePath(),
    closePath: (path) => controller.closePath(path),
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
