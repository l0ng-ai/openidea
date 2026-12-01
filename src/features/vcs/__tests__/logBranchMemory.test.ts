import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "@/bindings";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: () => Promise.resolve({ status: "ok", data: [] }),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import {
  emptyFilters,
  initLogBranchFilter,
  logState,
  openLogTab,
  rememberedLogBranches,
  renameBranchInLogFilters,
  resolveLogBranches,
  selectGitTab,
  setLogBranches,
  setLogFilters,
  useGitLog,
} from "../logStore";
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

const remember = (repo: string, branches: string[]) =>
  localStorage.setItem(`openidea.vcs.logBranches:${repo}`, JSON.stringify(branches));

/** A project and its selected repository with the given branches. */
function project(root: string, repo = root, branches: readonly Branch[] = [b("main", { current: true })]) {
  useVcs.setState({ root, roots: [repo], repo, branches: [...branches], branchesLoaded: true });
  useGitLog.setState({ filters: emptyFilters(), branchScope: null, shownLog: "log", commits: [] });
}

beforeEach(() => localStorage.clear());

describe("resolveLogBranches", () => {
  it("defaults to HEAD (the current branch) when nothing was remembered", () => {
    expect(resolveLogBranches(undefined, ["main", "feature"])).toEqual(["HEAD"]);
  });

  it("keeps a remembered local or remote branch", () => {
    expect(resolveLogBranches(["feature"], ["main", "feature"])).toEqual(["feature"]);
    expect(resolveLogBranches(["origin/es"], ["main", "origin/es"])).toEqual(["origin/es"]);
  });

  it("falls back to HEAD when every remembered branch is gone", () => {
    expect(resolveLogBranches(["deleted"], ["main"])).toEqual(["HEAD"]);
  });

  it("keeps the remembered branches that still exist", () => {
    expect(resolveLogBranches(["deleted", "feature"], ["main", "feature"])).toEqual(["feature"]);
  });

  it("keeps an empty list as all branches, and HEAD", () => {
    expect(resolveLogBranches([], ["main"])).toEqual([]);
    expect(resolveLogBranches(["HEAD"], ["main"])).toEqual(["HEAD"]);
  });
});

describe("Git Log branch filter memory", () => {
  it("shows the current branch on first open", () => {
    project("/mem-first");
    expect(initLogBranchFilter()).toBe(true);
    expect(useGitLog.getState().filters.branches).toEqual(["HEAD"]);
    expect(initLogBranchFilter()).toBe(false);
  });

  it("restores the remembered branch, dropping a deleted one", () => {
    remember("/mem-restore", ["origin/es", "deleted"]);
    project("/mem-restore", "/mem-restore", [b("main", { current: true }), b("origin/es", { remote: true })]);
    initLogBranchFilter();
    expect(useGitLog.getState().filters.branches).toEqual(["origin/es"]);
  });

  it("remembers a choice in the main Log, including all branches", () => {
    project("/mem-save");
    initLogBranchFilter();
    setLogBranches(["feature"]);
    expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
    expect(rememberedLogBranches("/mem-save")).toEqual(["feature"]);
    setLogBranches([]);
    expect(rememberedLogBranches("/mem-save")).toEqual([]);
  });

  it("does not remember a choice in another log tab", () => {
    project("/mem-tab");
    useGitLog.setState({ shownLog: "tab-1" });
    setLogBranches(["feature"]);
    expect(rememberedLogBranches("/mem-tab")).toBeUndefined();
  });

  it("keeps a separate choice for every repository", () => {
    remember("/mem-multi", ["main"]);
    remember("/mem-multi/backend", ["dev"]);
    project("/mem-multi", "/mem-multi/backend", [b("dev", { current: true }), b("main")]);
    initLogBranchFilter();
    expect(useGitLog.getState().filters.branches).toEqual(["dev"]);
    expect(useGitLog.getState().branchScope).toBe("/mem-multi/backend");
  });
});

describe("renameBranchInLogFilters", () => {
  it("renames the branch in the shown filter and the repository's memory", async () => {
    project("/mem-rename");
    initLogBranchFilter();
    setLogBranches(["feature"]);
    await vi.waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    renameBranchInLogFilters("/mem-rename", "feature", "renamed");
    expect(useGitLog.getState().filters.branches).toEqual(["renamed"]);
    expect(rememberedLogBranches("/mem-rename")).toEqual(["renamed"]);
  });

  it("rewrites parked views and Log: branch tabs, leaving other branches alone", () => {
    project("/mem-rename-tabs");
    openLogTab("branch", "feature");
    openLogTab("branch", "other");
    selectGitTab("log");
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["feature", "main"] } });
    renameBranchInLogFilters("/mem-rename-tabs", "feature", "renamed");
    expect(useGitLog.getState().filters.branches).toEqual(["renamed", "main"]);
    expect(logState("branch:1").filters.branches).toEqual(["renamed"]);
    expect(logState("branch:2").filters.branches).toEqual(["other"]);
    expect(useGitLog.getState().logTabs.map((t) => t.target)).toEqual(["renamed", "other"]);
  });

  it("does not touch unrelated filters or tabs", () => {
    project("/mem-rename-keep");
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["main"] } });
    useGitLog.setState({ logTabs: [{ id: "branch:1", kind: "branch", target: "main" }] });
    renameBranchInLogFilters("/mem-rename-keep", "feature", "renamed");
    expect(useGitLog.getState().filters.branches).toEqual(["main"]);
    expect(useGitLog.getState().logTabs[0]!.target).toBe("main");
    expect(rememberedLogBranches("/mem-rename-keep")).toBeUndefined();
  });

  it("keeps another repository's tab of the same branch", () => {
    project("/B");
    useVcs.setState({ roots: ["/A", "/B"] });
    const tab = openLogTab("branch", "feature");
    selectGitTab("log");
    renameBranchInLogFilters("/A", "feature", "renamed");
    const record = useGitLog.getState().logTabs.find((t) => t.id === tab)!;
    expect([record.repo, record.target, logState(tab).filters.branches]).toEqual(["/B", "feature", ["feature"]]);
  });

  it("renames the tab of a linked worktree sharing the repository's branches", () => {
    project("/W", "/W-wt");
    useVcs.setState({ roots: ["/W", "/W-wt"], branchRoots: { "/W-wt": "/W" } });
    const tab = openLogTab("branch", "feature");
    selectGitTab("log");
    renameBranchInLogFilters("/W", "feature", "renamed");
    expect(useGitLog.getState().logTabs.find((t) => t.id === tab)!.target).toBe("renamed");
    expect(logState(tab).filters.branches).toEqual(["renamed"]);
    useVcs.setState({ branchRoots: {} });
  });

  it("queries the renamed branch of a target in that repository only", () => {
    project("/A");
    useVcs.setState({ roots: ["/A", "/B"] });
    const branchTargets = [
      { repo: "/A", ref: "feature" },
      { repo: "/B", ref: "feature" },
    ];
    setLogFilters({ branches: ["feature"], branchTargets: [branchTargets[0]!] });
    renameBranchInLogFilters("/A", "feature", "renamed");
    expect(useGitLog.getState().filters.branchTargets).toEqual([{ repo: "/A", ref: "renamed" }]);
    expect(useGitLog.getState().filters.branches).toEqual(["renamed"]);
    // With the Repository filter narrowed to B, A's target still follows; B's keeps its name.
    setLogFilters({ branches: ["feature"], branchTargets, repositories: ["/B"] });
    renameBranchInLogFilters("/A", "feature", "renamed");
    expect(useGitLog.getState().filters.branchTargets).toEqual([
      { repo: "/A", ref: "renamed" },
      { repo: "/B", ref: "feature" },
    ]);
    expect(useGitLog.getState().filters.branches).toEqual(["renamed", "feature"]);
  });

  it("keeps the targets when the repository has a tag of the same name", () => {
    project("/A");
    useVcs.setState({ roots: ["/A", "/B"] });
    setLogFilters({ branches: ["topic"], branchTargets: [{ repo: "/A", ref: "topic" }] });
    renameBranchInLogFilters("/A", "topic", "renamed", true);
    expect(useGitLog.getState().filters.branchTargets).toEqual([{ repo: "/A", ref: "topic" }]);
  });

  it("follows the rename in a log of a repository the project does not list", () => {
    project("/A");
    useVcs.setState({ roots: ["/A", "/B"] });
    // An external log of a linked worktree outside the project.
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["feature"], repositories: ["/elsewhere"] } });
    renameBranchInLogFilters("/A", "feature", "renamed");
    expect(useGitLog.getState().filters.branches).toEqual(["renamed"]);
  });

  it("keeps a branch filter that queries only other repositories", () => {
    project("/A");
    useVcs.setState({ roots: ["/A", "/B"] });
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["feature"], repositories: ["/B"] } });
    renameBranchInLogFilters("/A", "feature", "renamed");
    expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
  });
});
