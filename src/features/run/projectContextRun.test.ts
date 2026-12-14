import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { executeActionFrom, registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { setProjectViewLead } from "@/workbench/contributions";
import { runContextAction } from "./contextRun";
import * as executors from "./executors";
import { activate } from "./index";
import * as store from "./store";

const root = "/app";
const tests = root + "/src/test/java";
const selected = { path: tests + "/com/selected", dir: true };
const editor = tests + "/other/EditorTest.java";
const gradle: RunConfig = {
  id: "gradle:test",
  name: "test",
  kind: "gradle",
  command: "./gradlew",
  args: ["test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
};

describe("Run Context Configuration in the Project view", () => {
  let dispose: () => void;
  beforeEach(() => {
    useProject.setState({ project: { name: "app", root, trusted: true } as ProjectInfo });
    store.useRun.setState({ configs: [gradle], loaded: true });
    const doc =
      "package other;\nimport org.junit.jupiter.api.Test;\nclass EditorTest {\n  @Test\n  void checks() {}\n}";
    const state = EditorState.create({ doc, selection: { anchor: doc.indexOf("checks") } });
    _setActiveEditor({ ctx: { path: editor }, view: { state } } as unknown as TextEditorHandle);
    setProjectViewLead(selected);
    setContext("projectOpen", true);
    setContext("projectViewFocus", true);
    vi.spyOn(store, "adoptTemporary").mockImplementation((c) => c);
    vi.spyOn(store, "startRun").mockResolvedValue(null);
    vi.spyOn(store, "loadConfigs").mockResolvedValue(undefined);
    dispose = activate();
  });
  afterEach(() => {
    dispose();
    vi.restoreAllMocks();
    clearContext("projectViewFocus");
    clearContext("projectOpen");
    setProjectViewLead(null);
    _setActiveEditor(null);
    store.resetRuns();
    useProject.setState({ project: null });
  });

  it("uses the selected package at shortcut dispatch even if focus moves while loading", async () => {
    store.useRun.setState({ loaded: false });
    const pending = executeActionFrom("keyboard", "run.runContext");
    setContext("projectViewFocus", false);
    setProjectViewLead(null);
    await pending;
    expect(store.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["test", "--tests", "com.selected.*"] }),
    );
  });

  it("uses the same package for debug, coverage and modify", async () => {
    const debug = vi.fn();
    const unregister = registerAction({ id: "run.debugConfig", title: "Debug", run: ({ arg }) => debug(arg) });
    const coverage = vi.spyOn(executors, "runWithExecutor").mockResolvedValue(undefined);
    const modify = vi.spyOn(store, "modifyTemporary").mockImplementation(() => {});
    const expected = expect.objectContaining({ args: ["test", "--tests", "com.selected.*"] });
    try {
      await executeActionFrom("keyboard", "run.debugContext");
      await executeActionFrom("keyboard", "run.withExecutor", { executor: "coverage", context: true });
      await executeActionFrom("keyboard", "run.modifyContext");
      expect(debug).toHaveBeenCalledWith(expected);
      expect(coverage).toHaveBeenCalledWith(expected, "coverage");
      expect(modify).toHaveBeenCalledWith(expected);
    } finally {
      unregister();
    }
  });

  it("takes a selected file as a whole class and gives explicit targets priority", async () => {
    setProjectViewLead({ path: editor, dir: false });
    await runContextAction(false);
    await runContextAction(false, { path: tests + "/explicit", dir: true });
    expect(store.startRun).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ args: ["test", "--tests", "*EditorTest"] }),
    );
    expect(store.startRun).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ args: ["test", "--tests", "explicit.*"] }),
    );
  });

  it("never runs the editor for a group or a non-runnable directory", async () => {
    setProjectViewLead(null);
    expect(await runContextAction(false)).toBe(false);
    setProjectViewLead({ path: root + "/docs", dir: true });
    expect(await runContextAction(false)).toBe(false);
    expect(store.startRun).not.toHaveBeenCalled();
  });

  it("keeps Current File and unfocused tree selections on the editor", async () => {
    await runContextAction(false, store.CURRENT_FILE);
    setContext("projectViewFocus", false);
    await runContextAction(false);
    expect(store.startRun).toHaveBeenCalledTimes(2);
    for (const [config] of vi.mocked(store.startRun).mock.calls)
      expect(config.args).toEqual(["test", "--tests", "other.EditorTest.checks"]);
  });
});
