import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus, Settings } from "@/bindings";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { resolveMenuItems } from "@/ui/Menu";
import { registerVcsActions } from "../actions";
import { nodeMenu } from "../CommitView";
import { buildChangeTree } from "../changes";
import { useVcs } from "../store";
import { useCommit } from "../commitStore";
import { initialChangelists, useChangelists } from "../changelists";
import { useGitLog } from "../logStore";
import { compareChangesWithLocal, type LogChange } from "../logChanges";
import { chainNeighbour, openVcsDiff, type DiffData } from "../diffInput";

const opened = vi.hoisted(() => vi.fn());
const diffWindow = vi.hoisted(() => vi.fn());
const separateWindow = vi.hoisted(() => vi.fn());
const closeOpenDiffDialog = vi.hoisted(() => vi.fn());
const project = vi.hoisted(() => ({ paths: [] as string[] }));
const active = vi.hoisted(() => ({ path: null as string | null }));
const notify = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
  editorService: () => ({ openInput: opened }),
  maybeEditorService: () => (active.path ? { activePath: () => active.path } : undefined),
  projectViewSelection: () => project.paths,
}));
vi.mock("../comparePaths", () => ({ showDirectoryWorkingDiff: async () => false }));
vi.mock("../diffDialog", () => ({ openDiffDialog: diffWindow }));
vi.mock("../diffFront", async (original) => ({
  ...(await original<typeof import("../diffFront")>()),
  closeOpenDiffDialog,
}));
vi.mock("../DiffWindow", () => ({ showDiffWindow: separateWindow }));

const status = (name: string): FileStatus => ({
  path: `/repo/${name}`,
  relPath: name,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});
const vcs = useVcs.getState();
const commit = useCommit.getState();
const lists = useChangelists.getState();
const gitTab = useGitLog.getState().tab;
const settings = useProject.getState().settings;
const modal = () => useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
let unregister: () => void;

beforeEach(() => {
  opened.mockClear();
  diffWindow.mockClear();
  separateWindow.mockReset();
  closeOpenDiffDialog.mockClear();
  notify.mockClear();
  project.paths = [];
  active.path = null;
  setContext("activeToolWindow", "");
  const files = [status("z.ts"), status("b.ts"), status("a.ts"), status("other.ts")];
  useVcs.setState({ root: "/repo", roots: ["/repo"], status: files, byPath: new Map(files.map((f) => [f.path, f])) });
  useCommit.setState({ groupByDir: false, selection: [] });
  const state = initialChangelists();
  state.lists.push({ id: "other", name: "Other", comment: "" });
  state.files = { "other.ts": "other" };
  useChangelists.setState({ state });
  unregister = registerVcsActions();
});

afterEach(() => {
  unregister();
  setContext("activeToolWindow", "");
  useVcs.setState(vcs);
  useCommit.setState(commit);
  useChangelists.setState(lists);
  useGitLog.setState({ tab: gitTab });
  useProject.setState({ settings });
});

it("keeps sibling files in tree order when Show Diff opens a changed file", async () => {
  await getAction("vcs.showDiff")!.run({ arg: "/repo/b.ts", ctx: { vcsAvailable: true } });
  const data = opened.mock.calls[0]![0].data;
  expect(data.path).toBe("/repo/b.ts");
  expect(data.chain.map((d: { path: string }) => d.path)).toEqual(["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"]);
  expect(chainNeighbour(data, 1)).toMatchObject({ path: "/repo/z.ts", reveal: "first" });
  expect(chainNeighbour(data, -1)).toMatchObject({ path: "/repo/a.ts", reveal: "last" });
});

it("keeps an explicit line on the opened file without carrying it into neighbouring requests", async () => {
  await getAction("vcs.showDiff")!.run({ arg: { path: "/repo/b.ts", line: 12 }, ctx: { vcsAvailable: true } });
  const data = opened.mock.calls[0]![0].data;
  expect(data.line).toBe(12);
  expect(chainNeighbour(chainNeighbour(data, 1)!, -1)!.line).toBeUndefined();
});

it("opens a file outside the changes list without unrelated siblings", async () => {
  await getAction("vcs.showDiff")!.run({ arg: "/repo/clean.ts", ctx: { vcsAvailable: true } });
  expect(opened.mock.calls[0]![0].data.path).toBe("/repo/clean.ts");
  expect(opened.mock.calls[0]![0].data.chain).toBeUndefined();
});

it("follows directory order rather than global filename order", async () => {
  const files = [status("a.ts"), status("src/z.ts"), status("src/nested/b.ts"), status("other.ts")];
  useVcs.setState({ status: files, byPath: new Map(files.map((f) => [f.path, f])) });
  useCommit.setState({ groupByDir: true });
  await getAction("vcs.showDiff")!.run({ arg: "/repo/src/z.ts", ctx: { vcsAvailable: true } });
  expect(opened.mock.calls[0]![0].data.chain.map((d: { path: string }) => d.path)).toEqual([
    "/repo/src/nested/b.ts",
    "/repo/src/z.ts",
    "/repo/a.ts",
  ]);
});

it("keeps repository grouping in a changelist's chain", async () => {
  const files = [status("z.ts"), status("module/b.ts"), status("module/a.ts")];
  useVcs.setState({ status: files, roots: ["/repo", "/repo/module"] });
  await getAction("vcs.showDiff")!.run({ arg: "/repo/module/b.ts", ctx: { vcsAvailable: true } });
  expect(opened.mock.calls[0]![0].data.chain.map((d: { path: string }) => d.path)).toEqual([
    "/repo/z.ts",
    "/repo/module/a.ts",
    "/repo/module/b.ts",
  ]);
});

it("shows the selected change rather than a Project view selection kept from earlier", async () => {
  // The Project view keeps its selection while the Commit window has focus: ⌘D must open
  // the file selected in the changes tree, not the one still selected there.
  project.paths = ["/repo/z.ts"];
  setContext("activeToolWindow", "commit");
  useCommit.setState({ selection: ["/repo/b.ts"] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(opened.mock.calls[0]![0].data.path).toBe("/repo/b.ts");
});

it("shows a Project view selection outside the changes tree", async () => {
  project.paths = ["/repo/z.ts"];
  setContext("activeToolWindow", "project");
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
  expect(opened.mock.calls[0]![0].data.path).toBe("/repo/z.ts");
});

it("shows the active editor file, not a Project view selection kept from earlier", async () => {
  // ⌃V opens the VCS Operations popup over the editor: the editor keeps no focus, but the
  // Project view still lists the file the user selected before. Show Diff must target the
  // editor's file.
  project.paths = ["/repo/z.ts"];
  active.path = "/repo/b.ts";
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(opened.mock.calls[0]![0].data.path).toBe("/repo/b.ts");
});

it("opens the active editor file, not a Project view selection kept from earlier, in a new window", async () => {
  project.paths = ["/repo/z.ts"];
  active.path = "/repo/b.ts";
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(separateWindow.mock.calls[0]![0]).toMatchObject({ path: "/repo/b.ts" });
});

it("opens the new window with the files of the change set it was opened from (issue #7433)", async () => {
  // From the editor: the file's changelist, as Show Diff.
  active.path = "/repo/b.ts";
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  const fromEditor = separateWindow.mock.calls[0]![0] as DiffData;
  expect(fromEditor.path).toBe("/repo/b.ts");
  expect(fromEditor.chain?.map((d) => d.path)).toEqual(["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"]);

  // From the Commit window's selection of several files: those files.
  active.path = null;
  setContext("activeToolWindow", "commit");
  useCommit.setState({ selection: ["/repo/z.ts", "/repo/other.ts"] });
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  const fromSelection = separateWindow.mock.calls[1]![0] as DiffData;
  expect(fromSelection.chain?.map((d) => d.path)).toEqual(["/repo/z.ts", "/repo/other.ts"]);
});

it("closes the front diff dialog once the diff moved to a window", async () => {
  modal();
  active.path = "/repo/b.ts";
  separateWindow.mockResolvedValue(true);
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(separateWindow).toHaveBeenCalledTimes(1);
  expect(closeOpenDiffDialog).toHaveBeenCalledTimes(1);
});

it("keeps the front diff dialog when the diff window cannot open", async () => {
  modal();
  active.path = "/repo/b.ts";
  separateWindow.mockResolvedValue(false);
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(closeOpenDiffDialog).not.toHaveBeenCalled();
});

it("opens a changelist-node selection of several changed files as one diff chain", async () => {
  setContext("activeToolWindow", "commit");
  useCommit.setState({ selection: ["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(opened).toHaveBeenCalledTimes(1);
  const data = opened.mock.calls[0]![0].data;
  expect(data.path).toBe("/repo/a.ts");
  expect(data.chain.map((d: { path: string }) => d.path)).toEqual(["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"]);
});

it("opens the changelist chain in the preview tab so Next File reuses it (#11358)", async () => {
  setContext("activeToolWindow", "commit");
  useCommit.setState({ selection: ["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  // Next File steps through the chain in a preview tab (DiffEditor's openDiff with
  // { preview: true }): the first diff must start in that same slot, like a single
  // file's Show Diff, or it stays open behind the preview.
  expect(opened).toHaveBeenCalledTimes(1);
  expect(opened.mock.calls[0]![1]).toEqual({ preview: true, focus: true });
});

it("opens the front diff window from the modal Local Changes selection (⌘D)", async () => {
  modal();
  setContext("activeToolWindow", "git");
  useGitLog.setState({ tab: "changes" });
  useCommit.setState({ selection: ["/repo/b.ts"] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(diffWindow).toHaveBeenCalledTimes(1);
  const data = diffWindow.mock.calls[0]![0];
  expect(data.path).toBe("/repo/b.ts");
  expect(data.chain.map((d: { path: string }) => d.path)).toEqual(["/repo/a.ts", "/repo/b.ts", "/repo/z.ts"]);
  expect(opened).not.toHaveBeenCalled();
});

it("keeps the editor diff outside the modal interface with the Commit window focused", async () => {
  useProject.setState({ settings: null });
  setContext("activeToolWindow", "commit");
  useCommit.setState({ selection: ["/repo/b.ts"] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(diffWindow).not.toHaveBeenCalled();
  expect(opened).toHaveBeenCalled();
});

it("opens Show Diff in a separate window when Open diff as editor tab is off", async () => {
  useProject.setState({ settings: { vcs: { diffAsEditorTab: false } } as Settings });
  await getAction("vcs.showDiff")!.run({ arg: "/repo/b.ts", ctx: { vcsAvailable: true } });
  expect(separateWindow).toHaveBeenCalledTimes(1);
  expect(separateWindow.mock.calls[0]![0]).toMatchObject({ path: "/repo/b.ts" });
  expect(opened).not.toHaveBeenCalled();
});

it("openVcsDiff opens the front window under the modal interface", async () => {
  modal();
  await openVcsDiff({ path: "/repo/b.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });
  expect(diffWindow).toHaveBeenCalledTimes(1);
  expect(diffWindow.mock.calls[0]![0]).toMatchObject({ path: "/repo/b.ts" });
  expect(opened).not.toHaveBeenCalled();
});

it("openVcsDiff keeps editor tabs without the modal interface", async () => {
  useProject.setState({ settings: null });
  await openVcsDiff({ path: "/repo/b.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } });
  expect(diffWindow).not.toHaveBeenCalled();
  expect(opened).toHaveBeenCalled();
});

it("Compare with Local opens selected files as a chain in the front window under the modal interface", async () => {
  modal();
  const change: LogChange = {
    path: "b.ts",
    repo: "/repo",
    oldPath: null,
    kind: "modified",
    before: null,
    after: "abc123",
    statsFrom: "p",
    statsTo: "c",
    diff: { path: "/repo/b.ts", left: { type: "rev", rev: "p" }, right: { type: "rev", rev: "c" } },
  };
  await compareChangesWithLocal([change, { ...change, path: "z.ts", after: "def456" }]);
  expect(diffWindow).toHaveBeenCalledTimes(1);
  const data = diffWindow.mock.calls[0]![0];
  expect(data).toMatchObject({ path: "/repo/b.ts", left: { rev: "abc123" }, right: { type: "worktree" } });
  expect(chainNeighbour(data, 1)).toMatchObject({
    path: "/repo/z.ts",
    left: { rev: "def456" },
    right: { type: "worktree" },
  });
});

it("Compare with Local opens the chain in the preview tab without the modal interface (#11358)", async () => {
  useProject.setState({ settings: null });
  const change: LogChange = {
    path: "b.ts",
    repo: "/repo",
    oldPath: null,
    kind: "modified",
    before: null,
    after: "abc123",
    statsFrom: "p",
    statsTo: "c",
    diff: { path: "/repo/b.ts", left: { type: "rev", rev: "p" }, right: { type: "rev", rev: "c" } },
  };
  await compareChangesWithLocal([change, { ...change, path: "z.ts", after: "def456" }]);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(opened.mock.calls[0]![1]).toEqual({ preview: true, focus: true });
});

it("keeps the hunk's line when Show Diff opens the front window (gutter popup)", async () => {
  modal();
  await getAction("vcs.showDiff")!.run({ arg: { path: "/repo/b.ts", line: 42 }, ctx: { vcsAvailable: true } });
  expect(diffWindow).toHaveBeenCalledTimes(1);
  expect(diffWindow.mock.calls[0]![0]).toMatchObject({ path: "/repo/b.ts", line: 42 });
});

describe("a partially staged file under the staging groups", () => {
  const partial: FileStatus = { ...status("b.ts"), staged: "modified" };
  beforeEach(() => {
    modal();
    useVcs.setState({ status: [partial], byPath: new Map([[partial.path, partial]]) });
    useCommit.setState({ groupByStaging: true });
  });

  it("opens its whole working diff for a path, which does not tell the side", async () => {
    await getAction("vcs.showDiff")!.run({ arg: "/repo/b.ts", ctx: { vcsAvailable: true } });
    expect(diffWindow.mock.calls[0]![0]).toMatchObject({
      left: { type: "rev", rev: "HEAD" },
      right: { type: "worktree" },
    });
  });

  it("tags each side of a selection of both its rows, for the files popup's Staged / Unstaged groups", async () => {
    setContext("activeToolWindow", "git");
    useGitLog.setState({ tab: "changes" });
    useCommit.setState({ selection: ["/repo/b.ts"], selectionKeys: ["staged:/repo/b.ts", "unstaged:/repo/b.ts"] });
    await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
    const data = diffWindow.mock.calls[0]![0] as DiffData;
    expect(data.chain?.map((d) => d.tag)).toEqual([{ group: "staged" }, { group: "unstaged" }]);
  });

  it("opens the side selected in the changes tree", async () => {
    setContext("activeToolWindow", "git");
    useGitLog.setState({ tab: "changes" });
    useCommit.setState({ selection: ["/repo/b.ts"], selectionKeys: ["unstaged:/repo/b.ts"] });
    await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
    expect(diffWindow.mock.calls[0]![0]).toMatchObject({
      left: { type: "rev", rev: ":0" },
      right: { type: "worktree" },
    });
  });
});

it("chains the selected files in the front window", async () => {
  modal();
  setContext("activeToolWindow", "git");
  useGitLog.setState({ tab: "changes" });
  useCommit.setState({ selection: ["/repo/z.ts", "/repo/other.ts"], selectionKeys: [] });
  await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
  expect(diffWindow).toHaveBeenCalledTimes(1);
  const data = diffWindow.mock.calls[0]![0];
  expect(data.path).toBe("/repo/z.ts");
  expect(data.chain.map((d: { path: string }) => d.path)).toEqual(["/repo/z.ts", "/repo/other.ts"]);
});

it.each<DiffData>([
  { path: "/repo/b.ts", left: { type: "rev", rev: "HEAD" }, right: { type: "rev", rev: ":0" } },
  { path: "/repo/b.ts", left: { type: "rev", rev: ":0" }, right: { type: "worktree" } },
  { path: "/repo/b.ts", left: { type: "rev", rev: "parent" }, right: { type: "rev", rev: "commit" } },
])("keeps the requested diff sides when opening a separate window: %j", async (data) => {
  await getAction("vcs.showDiffInNewWindow")!.run({ arg: data, ctx: { vcsAvailable: true } });
  expect(separateWindow.mock.calls[0]![0]).toBe(data);
});

describe("a guessed file without local changes", () => {
  // The diff actions guess the Project view's or the editor's file when no view around the
  // focus has a diff of its own: an unchanged guess says so rather than open an empty diff.
  it("tells Show Diff and Show Diff in New Window instead of opening an identical diff", async () => {
    active.path = "/repo/clean.ts";
    await getAction("vcs.showDiff")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
    await getAction("vcs.showDiffInNewWindow")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
    expect(opened).not.toHaveBeenCalled();
    expect(separateWindow).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: "No local changes in /repo/clean.ts" }));
  });

  it("still opens a file the action is given, changed or not", async () => {
    await getAction("vcs.showDiffInNewWindow")!.run({ arg: "/repo/clean.ts", ctx: { vcsAvailable: true } });
    expect(separateWindow.mock.calls[0]![0]).toMatchObject({ path: "/repo/clean.ts" });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe.each(["Show Diff", "Show Diff in New Window"])("%s in the Commit window's menu", (label) => {
  const tree = () => {
    const files = [status("src/a.ts"), status("src/b.ts"), status("docs/a.md")];
    useVcs.setState({ status: files, byPath: new Map(files.map((f) => [f.path, f])) });
    setContext("vcsAvailable", true);
    // The open menu has the focus: the Commit window is not the active one.
    active.path = "/repo/open.ts";
    return buildChangeTree(files, "/repo", true);
  };
  const run = async (...folders: string[]) => {
    const roots = tree();
    const nodes = folders.map((path) => roots[0]!.children!.find((n) => n.path === path)!);
    const item = resolveMenuItems(nodeMenu(nodes, ["/repo"], { roots })).find(
      (i) => i.kind !== "separator" && "label" in i && i.label === label,
    ) as { disabled?: boolean; run: () => void };
    expect(item.disabled ?? false).toBe(false);
    item.run();
    await vi.waitFor(() => expect(opened.mock.calls.length + separateWindow.mock.calls.length).toBe(1));
    expect(opened).toHaveBeenCalledTimes(label === "Show Diff" ? 1 : 0);
    return (opened.mock.calls[0]?.[0].data ?? separateWindow.mock.calls[0]![0]) as DiffData;
  };

  it("opens every change of a folder", async () => {
    expect((await run("/repo/src")).chain?.map((d) => d.path)).toEqual(["/repo/src/a.ts", "/repo/src/b.ts"]);
  });

  it("opens the only change of a folder", async () => {
    expect((await run("/repo/docs")).path).toBe("/repo/docs/a.md");
  });

  it("follows the tree's order for several folders", async () => {
    const { chain } = await run("/repo/src", "/repo/docs");
    expect(chain?.map((d) => d.path)).toEqual(["/repo/docs/a.md", "/repo/src/a.ts", "/repo/src/b.ts"]);
  });
});
