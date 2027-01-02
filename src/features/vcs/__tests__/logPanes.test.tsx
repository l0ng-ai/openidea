import type { Branch, Commit } from "@/bindings";
import { getAction } from "@/platform/actions";
import {
  maybeEditorService,
  provideEditorService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vcsCommitFiles = vi.fn();
const vcsDiffNumstat = vi.fn();
const vcsTags = vi.fn();
const fsEntryKind = vi.fn();
const { deleteBranches, openRevisionFile } = vi.hoisted(() => ({ deleteBranches: vi.fn(), openRevisionFile: vi.fn() }));
vi.mock("../branchOps", async (original) => ({
  ...(await original<typeof import("../branchOps")>()),
  deleteBranches,
}));
vi.mock("../revisionInput", async (original) => ({
  ...(await original<typeof import("../revisionInput")>()),
  openRevisionFile,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      fsEntryKind: (path: string) => fsEntryKind(path),
      vcsCommitFiles: (repo: unknown, id: string) => vcsCommitFiles(repo, id),
      vcsDiffNumstat: (repo: unknown, from: string, to: string, paths: string[]) =>
        vcsDiffNumstat(repo, from, to, paths),
      vcsTags: (repo: unknown) => vcsTags(repo),
      vcsLog: () => Promise.resolve({ status: "ok", data: [] }),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import { LogSettingsPage } from "../LogSettingsPage";
import { canDeleteBranch } from "../branchOps";
import { buildBranchTree, filterBranchTree } from "../branches";
import { buildFileTree } from "../fileTree";
import { BranchesPanel } from "../log/BranchesPanel";
import { CommitDetails, changesMenu } from "../log/CommitDetails";
import { graphOptionsMenu } from "../log/FilterBar";
import {
  EMPTY_TREE,
  assignLineStats,
  canCreatePatchFromLogChanges,
  filesUnder,
  filterPatch,
  flatFileNodes,
  lineStatRanges,
  logPatchRanges,
  openChangeSource,
  toLogChanges,
  useLogChanges,
  type LogChange,
} from "../logChanges";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { canUpdateBranch, registerLogPaneActions, useBranchesPane } from "../logPaneActions";
import { closeLogTab, emptyFilters, useGitLog } from "../logStore";
import { renameFrom } from "../model";
import { useVcs } from "../store";

const b = (name: string, opts: Partial<Branch> = {}): Branch => ({
  name,
  remote: false,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  commit: "",
  ...opts,
});

const commit: Commit = {
  id: "c".repeat(40),
  shortId: "c".repeat(8),
  parents: ["p".repeat(40)],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: "Change",
  message: "Change",
  refs: [],
};

beforeEach(() => {
  vcsTags.mockResolvedValue({ status: "ok", data: [] });
});

afterEach(() => {
  useGitLog.setState({ commits: [], selection: [], selected: null, filters: emptyFilters() });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
  vcsCommitFiles.mockReset();
  vcsDiffNumstat.mockReset();
  vcsTags.mockReset();
  fsEntryKind.mockReset();
  deleteBranches.mockReset();
  openRevisionFile.mockReset();
  useLogChanges.setState({ commits: [], all: [], selected: [] });
});

describe("changed files model", () => {
  it("carries a symbolic link's target kind from both change shapes", () => {
    const [one] = toLogChanges([{ path: "link1", kind: "added", oldPath: null, link: "dir" }], commit);
    const [many] = toLogChanges(
      [{ path: "link1", kind: "added", oldPath: null, before: null, after: commit.id, link: "unresolved" }],
      null,
    );
    expect([one!.link, many!.link]).toEqual(["dir", "unresolved"]);
  });

  it("keeps the revisions before and after each file's change", () => {
    const [mod, add, del] = toLogChanges(
      [
        { path: "a.ts", kind: "modified", oldPath: null },
        { path: "b.ts", kind: "added", oldPath: null },
        { path: "c.ts", kind: "deleted", oldPath: null },
      ],
      commit,
    );
    expect([mod!.before, mod!.after]).toEqual([commit.parents[0], commit.id]);
    expect([add!.before, add!.after]).toEqual([null, commit.id]);
    expect([del!.before, del!.after]).toEqual([commit.parents[0], null]);
    // Added and deleted files still count against the parent diff, not the empty tree.
    expect([add!.statsFrom, add!.statsTo, del!.statsTo]).toEqual([commit.parents[0], commit.id, commit.id]);
    const [rootFile] = toLogChanges([{ path: "a.ts", kind: "added", oldPath: null }], { ...commit, parents: [] });
    expect(rootFile!.statsFrom).toBe(EMPTY_TREE);
  });

  it("builds path-filtered historical patch ranges, including empty trees and both rename paths", () => {
    const previous = useVcs.getState();
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
    try {
      const older: Commit = { ...commit, id: "a".repeat(40), parents: ["9".repeat(40)], timeMs: 1 };
      const newer: Commit = { ...commit, id: "b".repeat(40), parents: [older.id], timeMs: 2 };
      const changes = [
        ...toLogChanges([{ path: "added.ts", kind: "added", oldPath: null }], older, "/repo"),
        ...toLogChanges([{ path: "edited.ts", kind: "modified", oldPath: null }], newer, "/repo"),
        ...toLogChanges([{ path: "new.ts", kind: "renamed", oldPath: "old.ts" }], newer, "/repo"),
        ...toLogChanges([{ path: "deleted.ts", kind: "deleted", oldPath: null }], newer, "/repo"),
      ];
      const paths = ["edited.ts", "new.ts", "old.ts"];
      expect(canCreatePatchFromLogChanges(changes)).toBe(true);
      expect(logPatchRanges(changes)).toEqual([
        { repo: "/repo", before: EMPTY_TREE, after: older.id, paths: ["added.ts"] },
        { repo: "/repo", before: older.id, after: newer.id, paths },
        { repo: "/repo", before: older.id, after: EMPTY_TREE, paths: ["deleted.ts"] },
      ]);
      expect(logPatchRanges(changes, true)).toEqual([
        { repo: "/repo", before: older.id, after: EMPTY_TREE, paths: ["added.ts"] },
        { repo: "/repo", before: newer.id, after: older.id, paths },
        { repo: "/repo", before: EMPTY_TREE, after: older.id, paths: ["deleted.ts"] },
      ]);

      const other = { ...changes[1]!, repo: "/other" };
      useVcs.setState({ roots: ["/repo", "/other"] });
      expect(canCreatePatchFromLogChanges([changes[0]!, other])).toBe(false);
      expect(logPatchRanges([changes[0]!, other])).toEqual([]);
      const ambiguous = { ...changes[0]!, repo: null };
      expect(canCreatePatchFromLogChanges([ambiguous])).toBe(false);
      expect(canCreatePatchFromLogChanges([{ ...changes[0]!, readOnly: true }])).toBe(true);
      expect(canCreatePatchFromLogChanges([{ ...changes[0]!, repo: "/external", readOnly: true }])).toBe(false);
      expect(canCreatePatchFromLogChanges([{ ...changes[0]!, oldPath: 42 as unknown as string }])).toBe(false);
      expect(canCreatePatchFromLogChanges([{ ...changes[0]!, before: newer.id, after: newer.id }])).toBe(false);
      expect(canCreatePatchFromLogChanges([])).toBe(false);
    } finally {
      useVcs.setState(previous);
    }
  });

  it("enables changed-file patch actions and menu rows only for an applicable selection", () => {
    const previous = useVcs.getState();
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo", "/other"] });
    const files = toLogChanges(
      [
        { path: "a.ts", kind: "modified", oldPath: null },
        { path: "b.ts", kind: "modified", oldPath: null },
      ],
      commit,
      "/repo",
    );
    const dispose = registerLogPaneActions();
    try {
      for (const id of ["vcs.log.changes.createPatch", "vcs.log.changes.copyPatch"]) {
        const action = getAction(id)!;
        expect(action.enabled!({ ctx: {}, arg: [] })).toBe(false);
        expect(action.enabled!({ ctx: {}, arg: files })).toBe(true);
        expect(action.enabled!({ ctx: {}, arg: [{ ...files[0]!, repo: "/other" }] })).toBe(true);
        expect(action.enabled!({ ctx: {}, arg: [{ ...files[0]!, repo: "/external" }] })).toBe(false);
        const item = (changes: ReturnType<typeof toLogChanges>) =>
          changesMenu(changes).find((entry) => "action" in entry && entry.action === id);
        expect(item(files)).toMatchObject({ arg: files, disabled: false });
        expect(item([])).toMatchObject({ disabled: true });
        expect(item([{ ...files[0]!, repo: "/external" }])).toMatchObject({ disabled: true });
      }
    } finally {
      dispose();
      useVcs.setState(previous);
    }
  });

  it("asks for one numstat per revision pair and matches a rename by either name", () => {
    const files = toLogChanges(
      [
        { path: "a.ts", kind: "modified", oldPath: null },
        { path: "b.ts", kind: "added", oldPath: null },
        { path: "new.ts", kind: "renamed", oldPath: "old.ts" },
      ],
      commit,
    );
    expect(lineStatRanges(files).map(({ from, to, paths }) => ({ from, to, paths }))).toEqual([
      { from: commit.parents[0], to: commit.id, paths: ["a.ts", "b.ts", "new.ts", "old.ts"] },
    ]);
    const [renamed] = assignLineStats(files, [
      { ...lineStatRanges(files)[0]!, stats: [{ path: "new.ts", oldPath: "old.ts", added: 1, removed: 2 }] },
    ]).filter((f) => f.path === "new.ts");
    expect([renamed!.added, renamed!.removed]).toEqual([1, 2]);
  });

  it("lists files without directories by name, and the files under selected directories", () => {
    const files = ["src/b.ts", "lib/a.ts", "src/x/a.ts"];
    expect(flatFileNodes(files, (f) => f).map((n) => n.key)).toEqual(["f:lib/a.ts", "f:src/x/a.ts", "f:src/b.ts"]);
    const tree = buildFileTree(files, (f) => f);
    expect(filesUnder(tree)).toEqual(["lib/a.ts", "src/x/a.ts", "src/b.ts"]);
    expect(filesUnder(tree, new Set(["d:src"]))).toEqual(["src/x/a.ts", "src/b.ts"]);
    expect(filesUnder(tree, new Set(["d:src", "f:src/b.ts"]))).toEqual(["src/x/a.ts", "src/b.ts"]);
  });

  it("keeps only the patch sections of the given files, renames by either name", () => {
    const section = (a: string, bb: string) =>
      `diff --git a/${a} b/${bb}\nindex 1..2\n--- a/${a}\n+++ b/${bb}\n@@ -1 +1 @@\n-x\n+y\n`;
    const patch = section("a.ts", "a.ts") + section("old.ts", "new.ts") + section("c.ts", "c.ts");
    expect(filterPatch(patch, new Set(["a.ts"]))).toBe(section("a.ts", "a.ts"));
    expect(filterPatch(patch, new Set(["new.ts", "c.ts"]))).toBe(section("old.ts", "new.ts") + section("c.ts", "c.ts"));
    expect(filterPatch(patch, new Set(["zzz"]))).toBe("");
  });

  it("offers Compare with Local only for a file that still exists after the change", () => {
    const [del] = toLogChanges([{ path: "c.ts", kind: "deleted", oldPath: null }], commit);
    const item = changesMenu([del!]).find((i) => "action" in i && i.action === "vcs.log.changes.compareWithLocal");
    expect(item).toMatchObject({ disabled: true });
  });

  it("jumps only to existing working files from the Git Log", async () => {
    const paths = ["docs/old-guide.md", "docs/guide.md", "replaced-by-directory.md"];
    const changes = toLogChanges(
      paths.map((path) => ({ path, kind: "added", oldPath: null })),
      commit,
      "/repo",
    );
    fsEntryKind
      .mockResolvedValueOnce({ status: "error", error: { kind: "notFound", message: "File does not exist" } })
      .mockResolvedValueOnce({ status: "ok", data: "file" })
      .mockResolvedValueOnce({ status: "ok", data: "dir" });
    const previousService = maybeEditorService();
    const openFile = vi.fn(async () => {});
    provideEditorService({ ...previousService!, openFile });
    try {
      await Promise.all(changes.map(openChangeSource));
    } finally {
      provideEditorService(previousService);
    }
    expect(fsEntryKind.mock.calls).toEqual(paths.map((path) => [`/repo/${path}`]));
    expect(openFile.mock.calls).toEqual([[`/repo/${paths[1]}`, { focus: true }]]);
  });

  it("enables Open Repository Version for any file with an after revision, including read-only files", () => {
    const [deleted, directory, readOnly] = toLogChanges(
      [
        { path: "deleted.ts", kind: "deleted", oldPath: null },
        { path: "directory-link", kind: "added", oldPath: null, link: "dir" },
        { path: "read-only.ts", kind: "modified", oldPath: null },
      ],
      commit,
      "/repo",
      true,
    );
    const id = "vcs.log.changes.openRepositoryVersion";
    const item = (changes: ReturnType<typeof toLogChanges>) =>
      changesMenu(changes).find((entry) => "action" in entry && entry.action === id);
    expect(item([])).toMatchObject({ disabled: true });
    expect(item([deleted!])).toMatchObject({ disabled: true });
    expect(item([directory!])).toMatchObject({ disabled: true });
    expect(item([readOnly!])).toMatchObject({ arg: [readOnly], disabled: false });
    expect(item([deleted!, readOnly!])).toMatchObject({ disabled: false });

    const dispose = registerLogPaneActions();
    try {
      const action = getAction(id)!;
      expect(action).toMatchObject({
        title: "Open Repository Version",
        hidden: true,
        when: "vcsAvailable || projectOpen || vcsLogFocus",
        keyWhen: "vcsLogChangesFocus",
      });
      expect(action.enabled!({ ctx: {}, arg: [] })).toBe(false);
      expect(action.enabled!({ ctx: {}, arg: [deleted!] })).toBe(false);
      expect(action.enabled!({ ctx: {}, arg: [directory!] })).toBe(false);
      expect(action.enabled!({ ctx: {}, arg: [readOnly!] })).toBe(true);
    } finally {
      dispose();
    }
  });

  it("shows a file's history up to the commit whose files are listed", async () => {
    const id = "vcs.log.changes.showHistoryUpToHere";
    const previous = useVcs.getState();
    useVcs.setState({
      root: "/repo",
      repo: "/repo",
      roots: ["/repo", "/repo/lib", "/svn"],
      kinds: { "/svn": "subversion" },
    });
    const show = vi.fn();
    provideToolWindowService({ show } as unknown as ToolWindowService);
    const files = toLogChanges(
      [
        { path: "src/a.ts", kind: "modified", oldPath: null },
        { path: "gone.ts", kind: "deleted", oldPath: null },
        { path: "lib", kind: "modified", oldPath: null },
      ],
      commit,
      "/repo",
    );
    const [modified, deleted, submodule] = files;
    // Several commits selected: their combined changes carry their own revisions.
    const combined = (before: string | null, after: string | null) =>
      toLogChanges([{ path: "b.ts", oldPath: null, kind: "modified", before, after }], null, "/repo")[0]!;
    const offered = (changes: LogChange[]) => {
      const item = changesMenu(changes).find((entry) => "action" in entry && entry.action === id);
      return !!item && "disabled" in item && !item.disabled && getAction(id)!.enabled!({ ctx: {}, arg: changes });
    };
    const dispose = registerLogPaneActions();
    try {
      const target = async (change: LogChange) => {
        expect(offered([change])).toBe(true);
        await getAction(id)!.run({ ctx: {}, arg: [change] });
        const { filters, shownLog, logTabs } = useGitLog.getState();
        return [logTabs.find((tab) => tab.id === shownLog)?.kind, filters.path, filters.branches];
      };
      expect(await target(modified!)).toEqual(["history", "/repo/src/a.ts", [commit.id]]);
      expect(show).toHaveBeenCalledWith("git", true);
      expect(await target(deleted!)).toEqual(["history", "/repo/gone.ts", [commit.id]]);
      expect(await target(combined("c1", "c2"))).toEqual(["history", "/repo/b.ts", ["c2"]]);

      expect(offered([combined("c1", null)])).toBe(false);
      expect(offered([])).toBe(false);
      expect(offered([modified!, deleted!])).toBe(false);
      expect(offered([submodule!])).toBe(false);
      expect(offered([{ ...modified!, repo: "/svn" }])).toBe(false);
    } finally {
      dispose();
      for (const tab of useGitLog.getState().logTabs) closeLogTab(tab.id);
      provideToolWindowService(undefined as unknown as ToolWindowService);
      useVcs.setState(previous);
    }
  });

  it("opens every valid after revision under selected directories and skips missing revisions", async () => {
    const before = "1".repeat(40);
    const firstAfter = "a".repeat(40);
    const files = toLogChanges(
      [
        { path: "src/a.ts", kind: "modified", oldPath: null, before, after: firstAfter },
        { path: "src/deleted.ts", kind: "deleted", oldPath: null, before, after: null },
        { path: "src/dir-link", kind: "added", oldPath: null, before: null, after: "b".repeat(40), link: "dir" },
        { path: "src/invalid.ts", kind: "modified", oldPath: null, before, after: null },
      ],
      null,
      "/repo",
      true,
    );
    // A grouped directory contributes its files, never a directory entry of its own.
    const selected = filesUnder(
      buildFileTree(files, (change) => change.path),
      new Set(["d:src"]),
    );
    const dispose = registerLogPaneActions();
    try {
      await getAction("vcs.log.changes.openRepositoryVersion")!.run({ ctx: {}, arg: selected });
    } finally {
      dispose();
    }
    expect(openRevisionFile.mock.calls).toEqual([["/repo", firstAfter, "src/a.ts"]]);
  });

  it("offers file history edits only for part of one editable commit", () => {
    const files = toLogChanges(
      [
        { path: "a.ts", kind: "modified", oldPath: null },
        { path: "b.ts", kind: "modified", oldPath: null },
      ],
      commit,
    );
    const action = (menu: ReturnType<typeof changesMenu>, id: string) =>
      menu.find((item) => "action" in item && item.action === id);
    const source = { commit, total: files.length };
    for (const id of ["vcs.log.changes.extract", "vcs.log.changes.drop"]) {
      expect(action(changesMenu([files[0]!], source), id)).toMatchObject({ arg: { commit, changes: [files[0]] } });
      expect(action(changesMenu(files, source), id)).toMatchObject({ disabled: true });
      expect(action(changesMenu(files), id)).toBeUndefined();
    }
  });
});

describe("rename label", () => {
  it("names the original directory of a move, relative to the file's new directory (#3529)", () => {
    // The issue's scenario: `git mv old/original.txt new/moved.txt`.
    expect(renameFrom("new/moved.txt", "old/original.txt")).toBe("- moved from ../old/original.txt");
    // A rename within one directory stays as written.
    expect(renameFrom("old/renamed.txt", "old/original.txt")).toBe("- renamed from original.txt");
    expect(renameFrom("b.ts", "a.ts")).toBe("- renamed from a.ts");
    // Moves across the repository root climb with `..` or stay below it.
    expect(renameFrom("moved.txt", "old/original.txt")).toBe("- moved from old/original.txt");
    expect(renameFrom("new/moved.txt", "original.txt")).toBe("- moved from ../original.txt");
  });

  it("follows IDEA's RelativePathCalculator (#8832)", () => {
    // A file that keeps its name shows only the old directory.
    expect(renameFrom("src/b/Foo.java", "src/a/Foo.java")).toBe("- moved from ../a/");
    expect(renameFrom("a/b/c.txt", "a/c.txt")).toBe("- moved from ../");
    // A new name too: the old path.
    expect(renameFrom("src/b/Bar.java", "src/a/Foo.java")).toBe("- moved from ../a/Foo.java");
    // Three or more levels up collapse to `…/`.
    expect(renameFrom("p/q/r/Foo.java", "s/Foo.java")).toBe("- moved from …/s/");
    // More than four levels down: the whole old path.
    expect(renameFrom("Qux.java", "src/c/d/e/f/Qux.java")).toBe("- moved from src/c/d/e/f/Qux.java");
    expect(renameFrom("Qux.java", "src/c/d/e/Qux.java")).toBe("- moved from src/c/d/e/");
  });
});

describe("changed files pane", () => {
  it("shows the files flat or by directory and shares the selection with its actions", async () => {
    const previous = useVcs.getState();
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
    vcsCommitFiles.mockResolvedValue({
      status: "ok",
      data: [
        { path: "src/a.ts", kind: "modified", oldPath: null },
        { path: "src/b.ts", kind: "added", oldPath: null },
      ],
    });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id] });
    const { unmount } = render(<CommitDetails commits={[commit]} />);
    expect(await screen.findByText("src")).toBeInTheDocument();
    const createPatch = screen.getByRole("button", { name: "Create Patch…" });
    const copyPatch = screen.getByRole("button", { name: "Copy as Patch to Clipboard" });
    expect(createPatch).toBeDisabled();
    expect(copyPatch).toBeDisabled();
    fireEvent.mouseDown(screen.getByText("a.ts"));
    expect(useLogChanges.getState().selected.map((c) => c.path)).toEqual(["src/a.ts"]);
    expect(useLogChanges.getState().commits).toEqual([commit]);
    expect(screen.getByRole("button", { name: "Show Diff" })).toBeEnabled();
    expect(createPatch).toBeEnabled();
    expect(copyPatch).toBeEnabled();

    useLogOptions.setState({ groupByDirectory: false });
    expect(await screen.findByText("b.ts")).toBeInTheDocument();
    // Flat: each file shows its directory instead of sitting under it.
    expect(screen.getAllByText("src")).toHaveLength(2);
    unmount();
    expect(useLogChanges.getState().selected).toEqual([]);
    useVcs.setState(previous);
  });

  it("copies the selected rows' names as IntelliJ's changes tree does (#7433)", async () => {
    const previous = useVcs.getState();
    useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
    vcsCommitFiles.mockResolvedValue({
      status: "ok",
      data: [
        { path: "src/app/a.ts", kind: "modified", oldPath: null },
        { path: "src/app/b.ts", kind: "added", oldPath: null },
        { path: "README.md", kind: "modified", oldPath: null },
      ],
    });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id] });
    const { unmount } = render(<CommitDetails commits={[commit]} />);
    const tree = await screen.findByRole("tree", { name: "Changed files" });
    const copy = () => {
      const data = new Map<string, string>();
      const event = createEvent.copy(tree, {
        clipboardData: { setData: (type: string, text: string) => data.set(type, text), getData: () => "" },
      });
      fireEvent(tree, event);
      return { text: data.get("text/plain"), prevented: event.defaultPrevented };
    };
    // A file: its name, not its path.
    fireEvent.mouseDown(screen.getByText("b.ts"));
    expect(copy()).toEqual({ text: "b.ts", prevented: true });
    // Several rows: one per line, in the tree's order; a folder is its label.
    fireEvent.mouseDown(screen.getByText("README.md"));
    fireEvent.mouseDown(screen.getByText("src/app"), { shiftKey: true });
    expect(copy().text).toBe("src/app\na.ts\nb.ts\nREADME.md");
    unmount();
    useVcs.setState(previous);
  });

  it("shows added and deleted lines when the log option is on", async () => {
    vcsCommitFiles.mockResolvedValue({
      status: "ok",
      data: [
        { path: "src/a.ts", kind: "modified", oldPath: null },
        { path: "src/b.ts", kind: "added", oldPath: null },
      ],
    });
    vcsDiffNumstat.mockResolvedValue({
      status: "ok",
      data: [
        { path: "src/a.ts", oldPath: null, added: 2, removed: 1 },
        { path: "src/b.ts", oldPath: null, added: 4, removed: 0 },
      ],
    });
    useLogOptions.setState({ showLineStats: true });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id] });
    render(<CommitDetails commits={[commit]} />);
    expect(await screen.findByLabelText("2 lines added")).toBeInTheDocument();
    // The file, its directory, the changes root and the toolbar each report the deleted line.
    expect(screen.getAllByLabelText("1 line deleted")).toHaveLength(4);
    // The directory, the changes root and the toolbar each aggregate the files' added lines.
    expect(screen.getAllByLabelText("6 lines added")).toHaveLength(3);
    expect(vcsDiffNumstat.mock.calls[0]!.slice(1)).toEqual([commit.parents[0], commit.id, ["src/a.ts", "src/b.ts"]]);
    useLogOptions.setState({ showLineStats: false });
    await waitFor(() => expect(screen.queryByLabelText("2 lines added")).not.toBeInTheDocument());
  });

  it("shows a moved file's original directory in its rename label", async () => {
    vcsCommitFiles.mockResolvedValue({
      status: "ok",
      data: [
        // The issue's scenario: `git mv old/original.txt new/moved.txt`.
        { path: "new/moved.txt", kind: "renamed", oldPath: "old/original.txt" },
        { path: "old/renamed.txt", kind: "renamed", oldPath: "old/original.txt" },
      ],
    });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id] });
    render(<CommitDetails commits={[commit]} />);
    expect(await screen.findByText("- moved from ../old/original.txt")).toBeInTheDocument();
    // A rename within one directory keeps naming just the file.
    expect(screen.getByText("- renamed from original.txt")).toBeInTheDocument();
  });

  it("marks symbolic links with the target's folder or file icon and the link arrow (#3777)", async () => {
    vcsCommitFiles.mockResolvedValue({
      status: "ok",
      data: [
        { path: "dir1/example.txt", kind: "added", oldPath: null },
        { path: "link1", kind: "added", oldPath: null, link: "dir" },
        { path: "note-link.txt", kind: "added", oldPath: null, link: "file" },
        { path: "link3", kind: "added", oldPath: null, link: "unresolved" },
      ],
    });
    useGitLog.setState({ commits: [commit], selected: commit.id, selection: [commit.id] });
    render(<CommitDetails commits={[commit]} />);
    const row = (name: string) => screen.getByText(name).closest('[role="treeitem"]') as HTMLElement;
    await screen.findByText("link1");
    const linkOf = (name: string) => row(name).querySelector("[data-link]")?.getAttribute("data-link") ?? null;
    expect(["link1", "note-link.txt", "link3", "example.txt"].map(linkOf)).toEqual(["dir", "file", "unresolved", null]);
    expect(within(row("link1")).getByLabelText("Symbolic link")).toBeInTheDocument();
    expect(within(row("note-link.txt")).getByLabelText("Symbolic link")).toBeInTheDocument();
    expect(within(row("link3")).getByLabelText("Symbolic link, target not found in this revision")).toBeInTheDocument();
    expect(within(row("example.txt")).queryByLabelText(/Symbolic link/)).toBeNull();
  });
});

describe("Branches pane", () => {
  it("lists tags in their own group, newest version first, and finds them by name", () => {
    const roots = buildBranchTree([b("main", { current: true })], null, ["v1.2", "v1.10", "v1.9"]);
    const tags = roots.find((n) => n.key === "g:tags");
    expect(tags?.children?.map((n) => n.label)).toEqual(["v1.10", "v1.9", "v1.2"]);
    expect(filterBranchTree(roots, "1.9").map((n) => n.key)).toEqual(["g:tags"]);
    expect(buildBranchTree([b("main")], null).some((n) => n.key === "g:tags")).toBe(false);
  });

  it("enables Update and Delete for the branches they apply to", () => {
    const current = b("main", { current: true });
    const tracked = b("feature", { upstream: "origin/feature" });
    expect(canDeleteBranch({ ref: "main", branch: current })).toBe(false);
    expect(canDeleteBranch({ ref: "feature", branch: tracked })).toBe(true);
    expect(canDeleteBranch({ ref: "v1" })).toBe(false);
    expect(canUpdateBranch({ ref: "feature", branch: tracked })).toBe(true);
    expect(canUpdateBranch({ ref: "x", branch: b("x") })).toBe(false);
    expect(canUpdateBranch({ ref: "origin/x", branch: b("origin/x", { remote: true }) })).toBe(false);
  });

  it.each([true, false])("context Delete respects membership in the selection (%s)", async (inside) => {
    vcsTags.mockResolvedValue({ status: "ok", data: ["v1"] });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      branchesLoaded: true,
      branches: [b("main", { current: true }), b("one"), b("two"), b("outside")],
    });
    render(<BranchesPanel />);
    fireEvent.doubleClick(await screen.findByText("Tags"));
    fireEvent.mouseDown(screen.getByText("one"));
    fireEvent.mouseDown(screen.getByText("two"), { metaKey: true });
    fireEvent.mouseDown(await screen.findByText("v1"), { metaKey: true });
    fireEvent.mouseDown(screen.getByText("Local"), { metaKey: true });
    fireEvent.contextMenu(screen.getByText(inside ? "two" : "outside"));
    const { useContextMenuStore, hideContextMenu } = await import("@/ui/Menu");
    const item = useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === "Delete");
    expect(item).toBeDefined();
    if (item && "run" in item) item.run?.();
    await waitFor(() => expect(deleteBranches).toHaveBeenCalledTimes(1));
    expect(deleteBranches.mock.calls[0]![0].map((t: { ref: string }) => t.ref)).toEqual(
      inside ? ["one", "two", "v1"] : ["outside"],
    );
    hideContextMenu();
  });

  it("has a vertical toolbar acting on the selected branch, and shows tags", async () => {
    vcsTags.mockResolvedValue({ status: "ok", data: ["v1"] });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      branchesLoaded: true,
      branches: [b("main", { current: true }), b("feature")],
      branch: { head: "main", headCommit: "1", upstream: null, ahead: 0, behind: 0, operation: null },
    });
    render(<BranchesPanel />);
    expect(screen.getByRole("toolbar", { name: "Branches" })).toHaveAttribute("aria-orientation", "vertical");
    expect(screen.getByPlaceholderText("Branch or tag")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete Branch" })).toBeDisabled();
    fireEvent.mouseDown(screen.getByText("main"));
    expect(screen.getByRole("button", { name: "Delete Branch" })).toBeDisabled();
    fireEvent.contextMenu(screen.getByText("main"));
    const { useContextMenuStore, hideContextMenu } = await import("@/ui/Menu");
    expect(useContextMenuStore.getState().menu!.items.some((i) => "label" in i && i.label === "Delete")).toBe(false);
    hideContextMenu();
    fireEvent.mouseDown(screen.getByText("feature"));
    expect(useBranchesPane.getState().selected.map((t) => t.ref)).toEqual(["feature"]);
    expect(screen.getByRole("button", { name: "Delete Branch" })).toBeEnabled();
    expect(await screen.findByText("Tags")).toBeInTheDocument();
  });
});

describe("Graph Options", () => {
  it("offers Collapse and Expand Linear Branches as two actions", () => {
    for (const collapseLinear of [false, true]) {
      const items = graphOptionsMenu({ ...DEFAULT_LOG_OPTIONS, collapseLinear });
      const actions = items.filter((i) => "action" in i).map((i) => ("action" in i ? [i.action, i.disabled] : []));
      expect(actions).toEqual([
        ["vcs.log.collapseLinear", undefined],
        ["vcs.log.expandLinear", undefined],
      ]);
    }
  });
});

describe("Settings › Version Control › Log", () => {
  it("edits the log's display options", () => {
    render(<LogSettingsPage />);
    fireEvent.click(screen.getByLabelText("Show tag names"));
    expect(useLogOptions.getState().tagNames).toBe(!DEFAULT_LOG_OPTIONS.tagNames);
    fireEvent.click(screen.getByLabelText("Hash"));
    expect(useLogOptions.getState().showHash).toBe(!DEFAULT_LOG_OPTIONS.showHash);
    fireEvent.click(screen.getByLabelText("Update branch filter on single click"));
    expect(useLogOptions.getState().branchClickFilters).toBe(!DEFAULT_LOG_OPTIONS.branchClickFilters);
  });
});
