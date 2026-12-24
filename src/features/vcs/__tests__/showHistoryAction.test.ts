import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openLog = vi.hoisted(() => vi.fn());

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ activePath: () => "/repo/active.ts" }),
  toolWindowService: () => ({ show: () => undefined }),
}));
vi.mock("../logStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logStore")>()),
  openLogTab: openLog,
}));

import type { FileStatus } from "@/bindings";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { clearProjectViewLead, provideProjectViewSelection, setProjectViewLead } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import type { ChangeNode } from "../changes";
import { closeLogTab, useGitLog } from "../logStore";
import { useVcs } from "../store";

const { nodeMenu } = await import("../CommitView");

let unregister: () => void;
let disposeSelection: () => void;
let paths: string[];
let folders: string[];

function selectRoot() {
  paths = ["/repo"];
  setProjectViewLead({ path: "/repo", dir: true });
}

beforeEach(() => {
  openLog.mockClear();
  paths = [];
  folders = [];
  disposeSelection = provideProjectViewSelection(
    () => paths,
    () => folders,
  );
  setContext("vcsAvailable", true);
  setContext("projectViewFocus", false);
  setContext("editorFocus", false);
  unregister = registerVcsActions();
});

afterEach(() => {
  for (const tab of useGitLog.getState().logTabs) closeLogTab(tab.id);
  unregister();
  disposeSelection();
  clearProjectViewLead();
  useVcs.setState({ roots: [], kinds: {} });
  for (const key of ["vcsAvailable", "projectViewFocus", "editorFocus"]) clearContext(key);
});

describe("Show History", () => {
  it("uses the selected project root when the tree has the lead without keyboard focus", async () => {
    selectRoot();
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo");
  });

  it("uses the focused editor even if the tree still has a lead", async () => {
    selectRoot();
    setContext("editorFocus", true);
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo/active.ts");
  });

  it("uses the active file after a tab switch clears the lead while the tree keeps its selection", async () => {
    selectRoot();
    clearProjectViewLead();
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo/active.ts");
  });

  it("uses the selected project root while the tree has keyboard focus without a lead", async () => {
    paths = ["/repo"];
    setContext("projectViewFocus", true);
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo");
  });

  it("keeps an explicit path ahead of the Project view's selection", async () => {
    selectRoot();
    await executeAction("vcs.showHistory", ["/repo/file.ts"]);
    expect(openLog).toHaveBeenCalledWith("history", "/repo/file.ts");
  });

  it("lists the commits of every selected folder", async () => {
    useVcs.setState({ roots: ["/repo"] });
    folders = paths = ["/repo/src", "/repo/docs"];
    setContext("projectViewFocus", true);
    await executeAction("vcs.showHistory");
    expect(openLog).not.toHaveBeenCalled();
    expect(useGitLog.getState().filters).toMatchObject({ path: null, paths });
  });

  it("shows the file's history for several of its members", async () => {
    useVcs.setState({ roots: ["/repo"] });
    paths = ["/repo/a.ts", "/repo/a.ts"];
    setContext("projectViewFocus", true);
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo/a.ts");
  });

  it.each([
    ["files", ["/repo/a.ts", "/repo/b.ts"], []],
    ["a folder and a file", ["/repo/src", "/repo/a.ts"], ["/repo/src"]],
    ["a repository and a folder in it", ["/repo", "/repo/src"], ["/repo", "/repo/src"]],
    ["Subversion folders", ["/wc/a", "/wc/b"], ["/wc/a", "/wc/b"]],
    ["a folder outside the repositories", ["/repo/src", "/other"], ["/repo/src", "/other"]],
  ])("is disabled for %s, from the shortcut and the menu", async (_name, selected, dirs) => {
    useVcs.setState({ roots: ["/repo", "/wc"], kinds: { "/wc": "subversion" } });
    paths = selected;
    folders = dirs;
    setContext("projectViewFocus", true);
    await executeAction("vcs.showHistory");
    await executeAction("vcs.showHistory", selected);
    expect(openLog).not.toHaveBeenCalled();
    expect(useGitLog.getState().logTabs).toEqual([]);
    expect(isActionEnabled(getAction("vcs.showHistory")!, undefined, selected)).toBe(false);
  });

  it("lists whole repositories together", async () => {
    useVcs.setState({ roots: ["/repo", "/repo/lib"] });
    folders = paths = ["/repo", "/repo/lib"];
    setContext("projectViewFocus", true);
    await executeAction("vcs.showHistory");
    expect(useGitLog.getState().filters.repositories).toEqual(paths);
  });

  it("is enabled for changed submodules, which the Project view does not have selected", () => {
    useVcs.setState({ roots: ["/repo", "/repo/a", "/repo/b"] });
    expect(isActionEnabled(getAction("vcs.showHistory")!, undefined, ["/repo/a", "/repo/b"])).toBe(true);
  });

  it("follows the same rule in the Commit window's menu", () => {
    const node = (path: string): ChangeNode => {
      const file: FileStatus = { path, relPath: path.slice(6), staged: null, unstaged: "modified", renamedFrom: null };
      return { key: path, type: "file", label: path, group: "changes", files: [file], path };
    };
    const enabled = (nodes: ChangeNode[]) => {
      const item = nodeMenu(nodes, ["/repo"]).find((i) =>
        i.kind === "action" ? i.action === "vcs.showHistory" : "label" in i && i.label === "Show History",
      );
      if (!item || !("disabled" in item) || item.disabled) return false;
      return item.kind !== "action" || isActionEnabled(getAction("vcs.showHistory")!, undefined, item.arg);
    };
    expect(enabled([node("/repo/a.ts")])).toBe(true);
    expect(enabled([node("/repo/a.ts"), node("/repo/b.ts")])).toBe(false);
  });

  it("falls back to the active file without a Project view selection", async () => {
    await executeAction("vcs.showHistory");
    expect(openLog).toHaveBeenCalledWith("history", "/repo/active.ts");
  });
});
