import { afterEach, expect, it } from "vitest";
import { contextEditor } from "@/editor/api";
import { onIdeEvent } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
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

it("keeps the selection the agent sees when its file is renamed under an agent tab", async () => {
  const { controller, backend } = setup({ "/p/a.ts": "abc\ndef" });
  await controller.openFile("/p/a.ts", { selection: { line: 0, col: 1, endLine: 1, endCol: 2 } });
  await controller.openInput({ kind: "agent-session", key: "first" });
  expect(contextEditor()?.path).toBe("/p/a.ts");
  backend.files.set("/p/b.ts", backend.files.get("/p/a.ts")!);
  backend.files.delete("/p/a.ts");
  await editorsFollowAppliedMoves([{ from: "/p/a.ts", to: "/p/b.ts" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(contextEditor()?.path).toBe("/p/b.ts");
  expect(contextEditor()?.state.selection.main).toMatchObject({ from: 1, to: 6 });
});

it("opens without a selection when the refactoring changed the moved file", async () => {
  const { controller, backend } = setup({ "/p/a.ts": "abc\ndef" });
  await controller.openFile("/p/a.ts", { selection: { line: 0, col: 1, endLine: 1, endCol: 2 } });
  await controller.openInput({ kind: "agent-session", key: "first" });
  backend.files.set("/p/b.ts", "class Renamed {}\nabc\ndef");
  backend.files.delete("/p/a.ts");
  await editorsFollowAppliedMoves([{ from: "/p/a.ts", to: "/p/b.ts" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(contextEditor()?.path).toBe("/p/b.ts");
  expect(contextEditor()?.state.selection.main.empty).toBe(true);
});

it("keeps the agent's file as the context when a folder with several open files is renamed", async () => {
  const { controller, backend } = setup({ "/p/dir/a.ts": "a", "/p/dir/b.ts": "b" });
  await controller.openFile("/p/dir/a.ts", { focus: false, preview: false });
  await controller.openFile("/p/dir/b.ts", { focus: false, preview: false });
  await controller.openFile("/p/dir/a.ts", { focus: false, preview: false });
  await controller.openInput({ kind: "agent-session", key: "first" });
  expect(contextEditor()?.path).toBe("/p/dir/a.ts");
  for (const n of ["a", "b"]) {
    backend.files.set(`/p/new/${n}.ts`, backend.files.get(`/p/dir/${n}.ts`)!);
    backend.files.delete(`/p/dir/${n}.ts`);
  }
  await editorsFollowAppliedMoves([{ from: "/p/dir", to: "/p/new" }]);
  await controller.openInput({ kind: "agent-session", key: "second" });
  expect(contextEditor()?.path).toBe("/p/new/a.ts");
});
