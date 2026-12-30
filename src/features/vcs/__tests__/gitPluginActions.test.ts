import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import type { Branch, Commit } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { clearContext, getContext, setContext } from "@/platform/context";
import { resolveMenuItems } from "@/ui/Menu";
import {
  openRevisionComparison,
  provideRevisionComparisonService,
  registerGitBranchAction,
} from "@/workbench/gitActions";
import { branchMenu, inRepo, mergedBranchMenu } from "../branchMenu";
import { commitMenu } from "../log/commitMenu";
import type { RepoCommit } from "../multiRoot";
import { openGitRevisionComparison } from "../operations";
import { useCompareTool } from "../compareTool";
import { useVcs } from "../store";
import { installVcsArgContext } from "../vcsArgContext";

const initial = useVcs.getState();
const first = "/work/repo";
const second = "/work/another";
const svn = "/work/working-copy";
const remote: Branch = {
  name: "origin/topic/release",
  remote: true,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: null,
};
const title = "Compare Clicked Branch";
const id = "plugin.example.compare";

afterEach(() => {
  clearMocks();
  useVcs.setState(initial);
});

describe("Git plugin branch menus", () => {
  it("captures the clicked remote ref and repository independently of the selected repository", async () => {
    useVcs.setState({ roots: [first, second], repo: first });
    const run = vi.fn();
    const done = vi.fn();
    const offAction = registerAction({ id, title, run });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title });
    try {
      const items = inRepo(second, branchMenu(remote, "main", done, { repo: second }));
      const item = items.find((i) => "label" in i && i.label === title);
      expect(item).toMatchObject({ verbatim: true });
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            arg: {
              gitAction: {
                repositories: [second],
                branch: { name: remote.name, fullRef: "refs/remotes/origin/topic/release", remote: true },
              },
            },
          }),
        ),
      );
      expect(useVcs.getState().repo).toBe(first);
    } finally {
      offMenu();
      offAction();
    }
  });

  it("passes a common local branch and only its Git roots, respecting the menu when expression", async () => {
    useVcs.setState({ roots: [first, second, svn], repo: svn, kinds: { [svn]: "subversion" } });
    const previous = getContext().vcsKind;
    setContext("vcsKind", "subversion");
    const offContext = installVcsArgContext();
    const run = vi.fn();
    const offAction = registerAction({ id, title, when: "vcsKind == git", run });
    const offHiddenAction = registerAction({ id: "plugin.example.hidden", title: "Hidden", run: vi.fn() });
    const offMenu = registerGitBranchAction("git.branch.context", { id, title: "Delete", when: "vcsKind == git" });
    const hidden = registerGitBranchAction("git.branch.context", {
      id: "plugin.example.hidden",
      title: "Hidden",
      when: "false",
    });
    try {
      const branch = { name: "topic/release", remote: false, current: true, favorite: false, upstream: false };
      const local = { ...remote, name: branch.name, remote: false, current: true };
      const menu = mergedBranchMenu(local, branch, [first, second, svn], branch.name, [
        { repo: first, branch: local },
        { repo: second, branch: local },
      ]);
      const item = menu.find((i) => i.kind === "action" && i.action === id);
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            ctx: expect.objectContaining({ vcsKind: "git" }),
            arg: {
              gitAction: {
                repositories: [first, second],
                branch: { name: branch.name, fullRef: "refs/heads/topic/release", remote: false },
              },
            },
          }),
        ),
      );
      expect(menu.some((i) => "label" in i && i.label === "Hidden")).toBe(false);
      expect(
        branchMenu(remote, "main", undefined, { repo: svn }).some((i) => i.kind === "action" && i.action === id),
      ).toBe(false);
    } finally {
      hidden();
      offHiddenAction();
      offMenu();
      offAction();
      offContext();
      if (previous === undefined) clearContext("vcsKind");
      else setContext("vcsKind", previous);
    }
  });
});

function makeCommit(id: string, summary: string, extra: Partial<RepoCommit> = {}): RepoCommit {
  return {
    id,
    shortId: id.slice(0, 8),
    parents: [],
    refs: [],
    author: "Alice",
    email: "alice@example.com",
    timeMs: 0,
    summary,
    message: summary,
    ...extra,
  };
}

describe("Git plugin commit log menus (git.log.context)", () => {
  const hashA = "a".repeat(40);
  const hashB = "b".repeat(40);
  const hashC = "c".repeat(40);

  it("passes selected commits in display order across Git repositories, including File History", async () => {
    useVcs.setState({ roots: [first, second, svn], repo: svn, kinds: { [svn]: "subversion" } });
    const previous = getContext().vcsKind;
    setContext("vcsKind", "subversion");
    const offContext = installVcsArgContext();
    const run = vi.fn();
    const offAction = registerAction({ id, title: "Export Patch", when: "vcsKind == git", run });
    const offMenu = registerGitBranchAction("git.log.context", {
      id,
      pluginId: "acme.patcher",
      title: "Export Patch",
      when: "vcsKind == git",
    });
    try {
      const newest = makeCommit(hashA.toUpperCase(), "feat: newest", { repo: second });
      const older = makeCommit(hashB, "fix: older", { repo: first });
      const menu = commitMenu(newest, [newest, older], "/work/another/src/app.ts");
      const item = menu.find((i) => i.kind === "action" && i.action === id);
      expect(item).toMatchObject({ verbatim: true, label: "Export Patch" });
      resolveMenuItems(item ? [item] : [])[0]?.run?.();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            ctx: expect.objectContaining({ vcsKind: "git" }),
            arg: {
              gitAction: {
                repositories: [second, first],
                branch: null,
                commits: [
                  { repository: second, hash: hashA, subject: "feat: newest" },
                  { repository: first, hash: hashB, subject: "fix: older" },
                ],
              },
            },
          }),
        ),
      );

      // Right-clicking a commit outside the active multi-selection targets only that commit.
      run.mockClear();
      const clicked = makeCommit(hashC, "chore: single", { repo: first });
      const singleItem = commitMenu(clicked, [newest, older]).find((i) => i.kind === "action" && i.action === id);
      resolveMenuItems(singleItem ? [singleItem] : [])[0]?.run?.();
      await vi.waitFor(() =>
        expect(run).toHaveBeenCalledWith(
          expect.objectContaining({
            arg: {
              gitAction: {
                repositories: [first],
                branch: null,
                commits: [{ repository: first, hash: hashC, subject: "chore: single" }],
              },
            },
          }),
        ),
      );
    } finally {
      offMenu();
      offAction();
      offContext();
      if (previous === undefined) clearContext("vcsKind");
      else setContext("vcsKind", previous);
    }
  });

  it("groups entries of one plugin under submenu, flattens a single visible entry, and isolates plugins", () => {
    useVcs.setState({ roots: [first], repo: first });
    const disposers = [
      registerAction({ id: "plugin.a.one", title: "Export Zip", run: vi.fn() }),
      registerAction({ id: "plugin.a.two", title: "Preview Patch", run: vi.fn() }),
      registerAction({ id: "plugin.b.one", title: "Other Export", run: vi.fn() }),
      registerAction({ id: "plugin.b.hidden", title: "Hidden Export", run: vi.fn() }),
      registerGitBranchAction("git.log.context", {
        id: "plugin.a.one",
        pluginId: "a",
        title: "Export Zip",
        submenu: "PatchExport",
      }),
      registerGitBranchAction("git.log.context", {
        id: "plugin.a.two",
        pluginId: "a",
        title: "Preview Patch",
        submenu: "PatchExport",
      }),
      registerGitBranchAction("git.log.context", {
        id: "plugin.b.one",
        pluginId: "b",
        title: "Other Export",
        submenu: "PatchExport",
      }),
      registerGitBranchAction("git.log.context", {
        id: "plugin.b.hidden",
        pluginId: "b",
        title: "Hidden Export",
        submenu: "PatchExport",
        when: "false",
      }),
    ];
    try {
      const c: Commit = makeCommit(hashA, "feat: commit");
      const menu = commitMenu(c);
      const groupA = menu.find((i) => i.kind === "item" && i.label === "PatchExport");
      expect(
        groupA && "submenu" in groupA ? groupA.submenu?.map((s) => ("label" in s ? s.label : null)) : null,
      ).toEqual(["Export Zip", "Preview Patch"]);
      // Plugin B has only one visible entry in "PatchExport", so it flattens to a plain top-level item.
      expect(menu.some((i) => i.kind === "action" && i.action === "plugin.b.one" && i.label === "Other Export")).toBe(
        true,
      );
      expect(menu.some((i) => i.kind === "action" && i.action === "plugin.b.hidden")).toBe(false);
    } finally {
      disposers.forEach((off) => off());
    }
  });

  it("hides git.log.context entries for Subversion revisions, mixed Git+SVN selections, and read-only external logs", () => {
    useVcs.setState({ roots: [first, svn], repo: first, kinds: { [svn]: "subversion" } });
    const offAction = registerAction({ id, title: "Export Patch", run: vi.fn() });
    const offMenu = registerGitBranchAction("git.log.context", { id, pluginId: "acme.patcher", title: "Export Patch" });
    try {
      const gitCommit = makeCommit(hashA, "git commit", { repo: first });
      const svnCommit = makeCommit("r123", "svn revision", { repo: svn });
      const readOnlyCommit = makeCommit(hashB, "external commit", { repo: first, readOnly: true });
      expect(commitMenu(svnCommit).some((i) => i.kind === "action" && i.action === id)).toBe(false);
      expect(commitMenu(gitCommit, [gitCommit, svnCommit]).some((i) => i.kind === "action" && i.action === id)).toBe(
        false,
      );
      expect(commitMenu(readOnlyCommit).some((i) => i.kind === "action" && i.action === id)).toBe(false);
      expect(
        commitMenu(gitCommit, [gitCommit, readOnlyCommit]).some((i) => i.kind === "action" && i.action === id),
      ).toBe(false);
    } finally {
      offMenu();
      offAction();
    }
  });
});

it("opens a Compare tool window tab for the named Git repository", async () => {
  useVcs.setState({ roots: [first, second, svn], repo: first, kinds: { [svn]: "subversion" } });
  mockWindows("main");
  const off = provideRevisionComparisonService(openGitRevisionComparison);
  try {
    const left = "a".repeat(40);
    const right = "b".repeat(40);
    openRevisionComparison({ repository: second, left, right, leftLabel: "Merge base" });
    await vi.waitFor(() => expect(useCompareTool.getState().tabs).toHaveLength(1));
    const { tabs, activeId } = useCompareTool.getState();
    expect(tabs[0]).toMatchObject({
      id: activeId,
      repo: second,
      from: { rev: left, label: "Merge base" },
      to: { rev: right, label: "bbbbbbbb" },
    });
    expect(() => openRevisionComparison({ repository: svn, left, right })).toThrow();
    expect(() => openRevisionComparison({ repository: "/unmapped", left, right })).toThrow();
    expect(useCompareTool.getState().tabs).toHaveLength(1);
  } finally {
    off();
    useCompareTool.getState().close();
  }
});
