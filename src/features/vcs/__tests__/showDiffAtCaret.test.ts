import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import type * as ContributionsModule from "@/workbench/contributions";
import type * as EditorApiModule from "@/editor/api";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { gitMenuItems } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { useVcs } from "../store";
import { useCommit } from "../commitStore";

const opened = vi.hoisted(() => vi.fn());
const project = vi.hoisted(() => ({ paths: [] as string[] }));
const active = vi.hoisted(() => ({
  path: null as string | null,
  editor: null as null | { ctx: { path: string }; view: unknown },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof ContributionsModule>()),
  notifications: () => ({ notify: vi.fn() }),
  editorService: () => ({ openInput: opened }),
  maybeEditorService: () => (active.path ? { activePath: () => active.path } : undefined),
  projectViewSelection: () => project.paths,
}));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof EditorApiModule>()),
  activeEditor: () => active.editor,
  editorsFor: () => [],
}));
vi.mock("../comparePaths", () => ({ showDirectoryWorkingDiff: async () => false }));

/** An active editor handle whose caret sits on 0-based `line`. */
function handleAt(path: string, line: number) {
  return {
    ctx: { path },
    view: { state: { doc: { lineAt: () => ({ number: line + 1 }) }, selection: { main: { head: 0 } } } },
  };
}

const file: FileStatus = {
  path: "/repo/a.ts",
  relPath: "a.ts",
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
};
const vcs = useVcs.getState();
const commit = useCommit.getState();
let unregister: () => void;

beforeEach(() => {
  opened.mockClear();
  project.paths = [];
  active.path = null;
  active.editor = null;
  setContext("activeToolWindow", "");
  useVcs.setState({ root: "/repo", roots: ["/repo"], status: [file], byPath: new Map([[file.path, file]]) });
  useCommit.setState({ groupByDir: false, selection: [] });
  unregister = registerVcsActions();
});

afterEach(() => {
  unregister();
  setContext("activeToolWindow", "");
  useVcs.setState(vcs);
  useCommit.setState(commit);
});

describe("Show Diff at the editor caret", () => {
  it("starts at the caret line when run from the toolbar or a shortcut", async () => {
    active.path = "/repo/a.ts";
    active.editor = handleAt("/repo/a.ts", 23);
    setContext("activeToolWindow", "");
    await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true, activeToolWindow: "" } });
    expect(opened.mock.calls[0]![0].data.line).toBe(23);
  });

  it("keeps the first difference from the Project view and other views", async () => {
    active.path = "/repo/a.ts";
    active.editor = handleAt("/repo/a.ts", 23);
    project.paths = ["/repo/a.ts"];
    await getAction("vcs.showDiff")!.run({
      arg: undefined,
      ctx: { vcsAvailable: true, activeToolWindow: "project", projectViewFocus: true },
    });
    expect(opened.mock.calls[0]![0].data.line).toBeUndefined();
  });

  it("ignores the editor caret for a plain path argument from a tree menu", async () => {
    active.path = "/repo/a.ts";
    active.editor = handleAt("/repo/a.ts", 23);
    await getAction("vcs.showDiff")!.run({ arg: "/repo/a.ts", ctx: { vcsAvailable: true, activeToolWindow: "" } });
    expect(opened.mock.calls[0]![0].data.line).toBeUndefined();
  });

  it("passes the caret line from the editor Git menu, not from other menus", () => {
    const editorItem = gitMenuItems({ paths: ["/repo/a.ts"], file: true, editorSelection: true, caretLine: 7 }).find(
      (item) => item.kind === "action" && item.action === "vcs.showDiff",
    );
    expect(editorItem).toMatchObject({ kind: "action", action: "vcs.showDiff", arg: { path: "/repo/a.ts", line: 7 } });
    const treeItem = gitMenuItems({ paths: ["/repo/a.ts"], file: true }).find(
      (item) => item.kind === "action" && item.action === "vcs.showDiff",
    );
    expect(treeItem).toMatchObject({ kind: "action", action: "vcs.showDiff", arg: "/repo/a.ts" });
  });
});
