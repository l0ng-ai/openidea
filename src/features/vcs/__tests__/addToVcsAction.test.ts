import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";

const stage = vi.hoisted(() => vi.fn(async () => ({ status: "ok", data: null })));
const stageForced = vi.hoisted(() => vi.fn(async () => ({ status: "ok", data: null })));
const ignoredFiles = vi.hoisted(() =>
  vi.fn(async (): Promise<{ status: "ok"; data: FileStatus[] }> => ({ status: "ok", data: [] })),
);
const confirmDialog = vi.hoisted(() => vi.fn(async () => true));
const ignore = vi.hoisted(() => vi.fn(async () => ({ status: "ok", data: [] })));
const notify = vi.hoisted(() => vi.fn());
const project = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsStage: stage,
      vcsStageForced: stageForced,
      vcsIgnoredFiles: ignoredFiles,
      vcsAddToIgnore: ignore,
      vcsStatus: async () => ({ status: "ok", data: [] }),
      vcsBranchInfo: async () => ({ status: "ok", data: null }),
      vcsRoots: async () => ({ status: "ok", data: [{ root: "/repo", operation: null }] }),
    },
  };
});
vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  confirmDialog,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  projectViewSelection: () => project.paths,
  notifications: () => ({ notify }),
}));
vi.mock("../comparePaths", () => ({ showDirectoryWorkingDiff: async () => false }));
vi.mock("../diffDialog", () => ({ openDiffDialog: vi.fn() }));
vi.mock("../DiffWindow", () => ({ showDiffWindow: vi.fn() }));

import { getAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { installFocusTracking } from "@/workbench/focus";
import { registerVcsActions } from "../actions";
import { setCommitDialogSelection } from "../commitDialogSelection";
import { useCommit } from "../commitStore";
import { ChangesTree } from "../CommitView";
import { useVcs } from "../store";

const fs = (relPath: string, unstaged: FileStatus["unstaged"]): FileStatus => ({
  path: `/repo/${relPath}`,
  relPath,
  staged: null,
  unstaged,
  renamedFrom: null,
});

const ignored = (rel: string): FileStatus => ({ ...fs(rel, "ignored"), dir: rel.endsWith("/") });

let unregister: () => void;

beforeEach(() => {
  stage.mockClear();
  stageForced.mockClear();
  ignoredFiles.mockReset();
  ignoredFiles.mockResolvedValue({ status: "ok", data: [] });
  confirmDialog.mockReset();
  confirmDialog.mockResolvedValue(true);
  ignore.mockClear();
  notify.mockClear();
  project.paths = [];
  const files = [fs("dir/new.ts", "untracked"), fs("dir/sub/n2.ts", "untracked"), fs("dir/tracked.ts", "modified")];
  useVcs.setState({
    root: "/repo",
    roots: ["/repo"],
    status: files,
    byPath: new Map(files.map((f) => [f.path, f])),
    statusLoaded: true,
  });
  unregister = registerVcsActions();
});

afterEach(() => unregister());

const addToVcs = () => getAction("vcs.addToVcs")!;

it("adds the Commit tree's selected group when its context menu has keyboard focus", async () => {
  const previousKeymap = useKeymap.getState();
  const previousCommit = useCommit.getState();
  useKeymap.setState({ preset: "intellij-windows", overrides: {} });
  useCommit.setState({ showUnversionedSeparately: true });
  setContext("vcsAvailable", true);
  const stopFocus = installFocusTracking((id) => setContext("activeToolWindow", id ?? ""));
  const stopKeys = installKeyboardDispatcher();
  try {
    render(createElement("section", { "data-toolwindow": "commit" }, createElement(ChangesTree, { mode: "commit" })));
    render(createElement(ContextMenuHost));
    const tree = screen.getByRole("tree", { name: "Changes" });
    const group = screen.getByRole("treeitem", { name: /Unversioned Files/ });
    act(() => tree.focus());
    fireEvent.mouseDown(group, { button: 2 });
    fireEvent.contextMenu(group);
    expect(document.activeElement?.closest('[role="menu"]')).toBe(screen.getByRole("menu", { name: "Context menu" }));

    fireEvent.keyDown(document.activeElement!, { key: "a", code: "KeyA", ctrlKey: true, altKey: true });
    await waitFor(() => expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts", "/repo/dir/sub/n2.ts"]));
  } finally {
    act(() => hideContextMenu());
    stopKeys();
    stopFocus();
    clearContext("activeToolWindow");
    clearContext("editorAreaFocus");
    clearContext("vcsAvailable");
    useKeymap.setState(previousKeymap);
    useCommit.setState(previousCommit);
  }
});

describe("Add to VCS", () => {
  it("adds the unversioned files below the Project view's selected directory", async () => {
    project.paths = ["/repo/dir"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts", "/repo/dir/sub/n2.ts"]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("leaves the Project view's selection alone while another view has focus", async () => {
    project.paths = ["/repo/dir"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true } });
    expect(stage).not.toHaveBeenCalled();
  });

  it("names SVN, not Git, when the addition fails in a working copy", async () => {
    useVcs.setState({ kinds: { "/repo": "subversion" } });
    stage.mockResolvedValueOnce({ status: "error", error: { kind: "other", message: "locked" } } as never);
    await addToVcs().run({ arg: ["/repo/dir"], ctx: { vcsAvailable: true } });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Add 2 files to SVN failed" }));
    useVcs.setState({ kinds: {} });
  });

  it("only adds the unversioned files under an explicit selection", async () => {
    await addToVcs().run({ arg: ["/repo/dir/tracked.ts"], ctx: { vcsAvailable: true } });
    expect(stage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Nothing to add: the files are already under version control" }),
    );
  });
});

describe("Add to VCS of git-ignored paths", () => {
  it("force-adds a file inside an ignored directory once the user confirms", async () => {
    ignoredFiles.mockResolvedValueOnce({ status: "ok", data: [ignored("build/")] });
    project.paths = ["/repo/build/sub/app.js"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: "Add Ignored Files to Git" }));
    expect(stageForced).toHaveBeenCalledWith(["/repo/build/sub/app.js"]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("adds the unversioned files and skips the ignored ones when the confirmation is declined", async () => {
    confirmDialog.mockResolvedValueOnce(false);
    ignoredFiles.mockResolvedValueOnce({ status: "ok", data: [ignored("server.log")] });
    project.paths = ["/repo/dir", "/repo/server.log"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: "Add Ignored Files to Git" }));
    expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts", "/repo/dir/sub/n2.ts"]);
    expect(stageForced).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps a folder's ignored children out of an Add of the folder", async () => {
    ignoredFiles.mockResolvedValueOnce({ status: "ok", data: [ignored("dir/cache/")] });
    project.paths = ["/repo/dir"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(ignoredFiles).not.toHaveBeenCalled();
    expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts", "/repo/dir/sub/n2.ts"]);
    expect(stageForced).not.toHaveBeenCalled();
  });

  it("adds normally when the host cannot report ignored paths", async () => {
    ignoredFiles.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "vcs_ignored_files is not supported" },
    } as never);
    project.paths = ["/repo/dir", "/repo/server.log"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(confirmDialog).not.toHaveBeenCalled();
    expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts", "/repo/dir/sub/n2.ts"]);
    expect(stageForced).not.toHaveBeenCalled();
  });
});

describe("Add to VCS from the modal Commit dialog", () => {
  beforeEach(() => {
    setContext("activeToolWindow", "project");
    useCommit.setState({ selection: [], selectionKeys: [] });
    document.body.innerHTML = '<div data-changes-tree="dialog" tabindex="0"></div>';
    (document.querySelector('[data-changes-tree="dialog"]') as HTMLElement).focus();
    setCommitDialogSelection({ paths: ["/repo/dir/new.ts"], keys: ["unversioned:dir:dir"], unstagedPaths: [] });
  });

  afterEach(() => {
    setCommitDialogSelection(null);
    document.body.innerHTML = "";
    clearContext("activeToolWindow");
  });

  it("stages the dialog tree's own selection while that tree has focus", async () => {
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: false } });
    expect(stage).toHaveBeenCalledWith(["/repo/dir/new.ts"]);
  });

  it("does not fall back to the shared store or the Project view on an empty dialog selection", async () => {
    setCommitDialogSelection({ paths: [], keys: [], unstagedPaths: [] });
    useCommit.setState({ selection: ["/repo/dir/new.ts"], selectionKeys: ["leftover"] });
    project.paths = ["/repo/dir/new.ts"];
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(stage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Nothing to add: the files are already under version control" }),
    );
  });

  it("ignores the dialog selection once focus leaves its changes tree", async () => {
    const message = document.createElement("textarea");
    document.body.append(message);
    message.focus();
    await addToVcs().run({ arg: undefined, ctx: { vcsAvailable: true } });
    expect(stage).not.toHaveBeenCalled();
  });
});

describe("Add to .gitignore", () => {
  it("ignores the Project view's selection while it has focus, and not otherwise", async () => {
    project.paths = ["/repo/dir/new.ts"];
    await getAction("vcs.ignoreShared")!.run({ arg: undefined, ctx: { vcsAvailable: true, projectViewFocus: true } });
    expect(ignore).toHaveBeenCalledWith(["/repo/dir/new.ts"], "gitignore");
    ignore.mockClear();
    await getAction("vcs.ignoreShared")!.run({ arg: undefined, ctx: { vcsAvailable: true } });
    expect(ignore).not.toHaveBeenCalledWith(["/repo/dir/new.ts"], "gitignore");
  });
});
