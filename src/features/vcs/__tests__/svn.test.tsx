import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ChangeKind,
  SvnBranchLayout,
  SvnEligibleRevision,
  SvnIncomingChange,
  SvnInfo,
  SvnPropertyDiff,
  SvnRemoteEntry,
} from "@/bindings";
import { getAction } from "@/platform/actions";
import { evaluateWhen } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { DEFAULT_WORKFLOW, hiddenMenuEntries, validateVcs } from "@/platform/workflowSettings";
import { vcsSubmenu } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { VcsDialogHost } from "../dialogs";
import { BranchesPopupHost, useBranchesPopup } from "../BranchWidget";
import { ensureCommitIdentity } from "../commitIdentity";
import { CommitOptionsBody } from "../CommitOptions";
import { useCommit } from "../commitStore";
import { CommitMessageField, listMenu, nodeMenu } from "../CommitView";
import { LogView } from "../GitLog";
import { gitTabs, shownTab, stashTabOf, stashTabs } from "../gitTabs";
import { FilterBar, graphOptionsMenu, viewOptionsMenu } from "../log/FilterBar";
import { DEFAULT_LOG_OPTIONS } from "../logOptions";
import { useGitLog } from "../logStore";
import { bulkStagePaths, stagingAreaOn } from "../staging";
import { gitRoots, hasGitRepos, hasSvnRepos, isSvnOnly, repoKind, repoKindOf, svnRoots, useVcs } from "../store";
import {
  SvnBranchesPane,
  SvnBranchPopup,
  SvnIncomingPanel,
  SvnMergeDialog,
  SvnPropertiesDialog,
  SvnRepositoryBrowserDialog,
  SvnWorkingCopiesPanel,
  openSvnCleanupDialog,
  openSvnCompareWithBranchDialog,
  openSvnConfigureBranchesDialog,
  openSvnExportDialog,
  openSvnLockDialog,
  openSvnRelocateDialog,
  openSvnSwitchDialog,
  openSvnUnlockDialog,
  registerSvnActions,
} from "../svn";
import { svnMenuItems } from "../svn";

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      vcsBranches: vi.fn(),
      vcsConfigGet: vi.fn(),
      vcsLog: vi.fn(),
      vcsLogRefs: vi.fn(),
      vcsTags: vi.fn(),
      vcsWorktrees: vi.fn(),
      vcsSvnIncoming: vi.fn(),
      vcsSvnListBranches: vi.fn(),
      vcsSvnInfo: vi.fn(),
      vcsSvnUpdate: vi.fn(),
      vcsSvnEligibleRevisions: vi.fn(),
      vcsSvnProplistDiff: vi.fn(),
      vcsSvnListUrl: vi.fn(),
      vcsSvnRemoteLog: vi.fn(),
      vcsSvnCatUrl: vi.fn(),
      vcsSvnCompareWithUrl: vi.fn(),
      vcsSvnSwitch: vi.fn(),
      vcsSvnRelocate: vi.fn(),
      vcsSvnCleanup: vi.fn(),
      vcsSvnExport: vi.fn(),
      vcsSvnLock: vi.fn(),
      vcsSvnUnlock: vi.fn(),
    },
  };
});

describe("Subversion settings and menu visibility", () => {
  it("provides Subversion defaults and validates partial raw objects", () => {
    expect(DEFAULT_WORKFLOW.vcs.svn).toEqual({
      enabled: true,
      executable: "",
      configDir: "",
      trustServerCert: false,
      httpTimeout: 60,
      ignoreExternals: false,
      annotateUseMergeHistory: false,
      annotateIgnoreWhitespace: true,
      branchConfigurations: {},
    });
    const parsed = validateVcs({
      svn: {
        enabled: false,
        executable: " /usr/local/bin/svn ",
        configDir: " /tmp/svn-cfg ",
        trustServerCert: true,
        httpTimeout: 30,
        ignoreExternals: true,
        annotateUseMergeHistory: true,
        branchConfigurations: {
          "https://svn.example.com/repo": {
            trunkUrl: "https://svn.example.com/repo/trunk",
            branchLocations: ["https://svn.example.com/repo/branches"],
          },
        },
      },
    });
    expect(parsed.svn).toEqual({
      enabled: false,
      executable: "/usr/local/bin/svn",
      configDir: "/tmp/svn-cfg",
      trustServerCert: true,
      httpTimeout: 30,
      ignoreExternals: true,
      annotateUseMergeHistory: true,
      annotateIgnoreWhitespace: true,
      branchConfigurations: {
        "https://svn.example.com/repo": {
          trunkUrl: "https://svn.example.com/repo/trunk",
          branchLocations: ["https://svn.example.com/repo/branches"],
        },
      },
    });
  });

  it("hides Git and Subversion menus according to enablement and open repository kinds", () => {
    expect(hiddenMenuEntries(DEFAULT_WORKFLOW)).toEqual(["subversion"]);
    expect(hiddenMenuEntries(DEFAULT_WORKFLOW, { hasGit: true, hasSvn: false })).toEqual(["subversion"]);
    expect(hiddenMenuEntries(DEFAULT_WORKFLOW, { hasGit: false, hasSvn: true })).toEqual(["git"]);
    expect(hiddenMenuEntries(DEFAULT_WORKFLOW, { hasGit: true, hasSvn: true })).toEqual([]);
    const bothOff = {
      ...DEFAULT_WORKFLOW,
      vcs: {
        ...DEFAULT_WORKFLOW.vcs,
        git: { ...DEFAULT_WORKFLOW.vcs.git, enabled: false },
        svn: { ...DEFAULT_WORKFLOW.vcs.svn, enabled: false },
      },
    };
    expect(hiddenMenuEntries(bothOff, { hasGit: false, hasSvn: true })).toEqual([
      "git",
      "subversion",
      "vcs.cloneProject",
    ]);
    const svnOnlyEnabled = {
      ...DEFAULT_WORKFLOW,
      vcs: {
        ...DEFAULT_WORKFLOW.vcs,
        git: { ...DEFAULT_WORKFLOW.vcs.git, enabled: false },
        svn: { ...DEFAULT_WORKFLOW.vcs.svn, enabled: true },
      },
    };
    expect(hiddenMenuEntries(svnOnlyEnabled)).toEqual(["git"]);
  });
});

describe("VCS store multi-backend helpers, tabs, staging & menus", () => {
  beforeEach(() => {
    useVcs.setState(useVcs.getInitialState(), true);
  });

  afterEach(() => {
    useVcs.setState(useVcs.getInitialState(), true);
  });

  it("tracks Git vs Subversion root kinds accurately", () => {
    useVcs.setState({
      available: true,
      root: "/proj",
      roots: ["/proj/svn-wc", "/proj/git-repo"],
      rootKinds: { "/proj/svn-wc": "svn", "/proj/git-repo": "git" },
      repo: "/proj/svn-wc",
    });
    expect(repoKind("/proj/svn-wc")).toBe("svn");
    expect(repoKind("/proj/git-repo")).toBe("git");
    expect(repoKindOf("/proj/svn-wc/src/a.txt")).toBe("svn");
    expect(repoKindOf("/proj/git-repo/src/b.txt")).toBe("git");
    expect(repoKindOf("/outside/c.txt")).toBeNull();
    expect(hasSvnRepos()).toBe(true);
    expect(hasGitRepos()).toBe(true);
    expect(isSvnOnly()).toBe(false);
    expect(svnRoots()).toEqual(["/proj/svn-wc"]);
    expect(gitRoots()).toEqual(["/proj/git-repo"]);

    useVcs.setState({
      roots: ["/proj/svn-wc"],
      rootKinds: { "/proj/svn-wc": "svn" },
    });
    expect(isSvnOnly()).toBe(true);
    expect(stagingAreaOn()).toBe(false);
  });

  it("builds IDEA-aligned Subversion tabs when SVN-only and in mixed repos", () => {
    const svnTabs = gitTabs({
      modal: true,
      combine: false,
      shelfCount: 0,
      stashCount: 0,
      tab: "log",
      logTabs: [],
      hasSvn: true,
      isSvnOnly: true,
    });
    expect(svnTabs.map((t) => t.id)).toEqual(["changes", "log", "incoming", "workingCopies", "console"]);
    expect(svnTabs.find((t) => t.id === "log")?.label).toBe("Repository");
    expect(svnTabs.find((t) => t.id === "workingCopies")?.label).toBe("Subversion Working Copies Information");

    const mixedTabs = gitTabs({
      modal: false,
      combine: false,
      shelfCount: 0,
      stashCount: 0,
      tab: "log",
      logTabs: [],
      hasSvn: true,
      isSvnOnly: false,
    });
    expect(mixedTabs.map((t) => t.id)).toEqual(["log", "incoming", "workingCopies", "console", "worktrees"]);
  });

  it("builds svnMenuItems with IDEA actions and ignore patterns", () => {
    const items = svnMenuItems({
      paths: ["/wc/src/Main.java"],
      dirs: [false],
      file: true,
      ignore: true,
      editorSelection: true,
    });
    const labels = items.map((i) => ("label" in i ? i.label : "")).filter(Boolean);
    expect(labels).toContain("Commit File…");
    expect(labels).toContain("Update File");
    expect(labels).toContain("Compare with the Same Repository Version");
    expect(labels).toContain("Compare with Branch…");
    expect(labels).toContain("Show Properties");
    expect(labels).toContain("Set Property…");
    expect(labels).toContain("Lock…");
    expect(labels).toContain("Unlock");
    expect(labels).toContain("Copy URL");
    expect(labels).toContain("Ignore");
    expect(labels).toContain("Show History for Selection");

    // Default vcsSubmenu without provider still returns Git cleanly.
    expect(vcsSubmenu({ paths: ["/proj/a.ts"], file: true }).label).toBe("Git");
  });
});

describe("Subversion UI components", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommit.setState(useCommit.getInitialState(), true);
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/wc",
      roots: ["/wc"],
      rootKinds: { "/wc": "svn" },
      svnInfos: { "/wc": { url: "https://svn.example.com/repo/trunk", revision: "42" } },
      repo: "/wc",
      branch: {
        head: "trunk",
        headCommit: "r42",
        upstream: "https://svn.example.com/repo/trunk",
        ahead: 0,
        behind: 0,
        operation: null,
      },
    });
  });

  afterEach(() => {
    useGitLog.setState(useGitLog.getInitialState(), true);
    useBranchesPopup.setState(useBranchesPopup.getInitialState(), true);
    useProject.setState(useProject.getInitialState(), true);
    useVcs.setState(useVcs.getInitialState(), true);
    useCommit.setState(useCommit.getInitialState(), true);
  });

  it("renders SvnIncomingPanel with remote changes and revision grouping", async () => {
    const incoming: SvnIncomingChange[] = [
      {
        path: "/wc/src/app.ts",
        relPath: "src/app.ts",
        kind: "modified",
        remoteRev: 43,
        author: "alice",
        timeMs: 1700000000000,
        localKind: "modified",
      },
    ];
    vi.mocked(commands.vcsSvnIncoming).mockResolvedValueOnce({ status: "ok", data: incoming });

    render(<SvnIncomingPanel />);
    await waitFor(() => expect(screen.getByText("src/app.ts")).toBeTruthy());
    expect(screen.getByText("r43")).toBeTruthy();
    expect(screen.getByText("alice")).toBeTruthy();
    expect(screen.getByText("Conflict Risk")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Group by Revision"));
    expect(screen.getAllByText("r43").length).toBeGreaterThanOrEqual(2);

    vi.mocked(commands.vcsSvnUpdate).mockResolvedValueOnce({
      status: "ok",
      data: { revision: 43, updated: 1, added: 0, deleted: 0, merged: 0, conflicted: 0, output: [] },
    });
    vi.mocked(commands.vcsSvnIncoming).mockResolvedValueOnce({ status: "ok", data: [] });
    fireEvent.click(screen.getByText("src/app.ts"));
    fireEvent.click(screen.getByText("Update Selected"));
    await waitFor(() =>
      expect(commands.vcsSvnUpdate).toHaveBeenCalledWith(
        "/wc",
        expect.anything(),
        expect.objectContaining({ paths: ["/wc/src/app.ts"] }),
        expect.anything(),
      ),
    );
  });

  it("renders SvnWorkingCopiesPanel with full metadata from vcsSvnInfo", async () => {
    const info: SvnInfo = {
      root: "/wc",
      url: "https://svn.example.com/repo/trunk",
      repoRootUrl: "https://svn.example.com/repo",
      relativeUrl: "^/trunk",
      branch: "trunk",
      uuid: "1234-5678",
      kind: "dir",
      depth: "infinity",
      schedule: "normal",
      wcFormat: "1.8+",
      revision: 42,
      lastChangedRev: 42,
      lastChangedAuthor: "alice",
      lastChangedTimeMs: 1700000000000,
      lockOwner: null,
      lockComment: null,
    };
    vi.mocked(commands.vcsSvnInfo).mockResolvedValue({ status: "ok", data: info });

    render(<SvnWorkingCopiesPanel />);
    await waitFor(() => expect(screen.getByText("1.8+")).toBeTruthy());
    expect(screen.getByText("1234-5678")).toBeTruthy();
    expect(screen.getByText("https://svn.example.com/repo")).toBeTruthy();
  });

  it("renders SvnBranchesPane with trunk, branches, and tags and supports filtering", async () => {
    const layout: SvnBranchLayout = {
      repoRootUrl: "https://svn.example.com/repo",
      trunkUrl: "https://svn.example.com/repo/trunk",
      branches: [
        {
          name: "rel-1",
          url: "https://svn.example.com/repo/branches/rel-1",
          revision: 40,
          author: "bob",
          timeMs: null,
        },
      ],
      tags: [
        { name: "v1.0", url: "https://svn.example.com/repo/tags/v1.0", revision: 39, author: "bob", timeMs: null },
      ],
    };
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValueOnce({ status: "ok", data: layout });

    render(<SvnBranchesPane />);
    await waitFor(() => expect(screen.getByText("rel-1")).toBeTruthy());
    expect(screen.getByText("v1.0")).toBeTruthy();

    const search = screen.getByPlaceholderText("Filter branches & tags…");
    fireEvent.change(search, { target: { value: "rel-1" } });
    expect(screen.getByText("rel-1")).toBeTruthy();
    expect(screen.queryByText("v1.0")).toBeNull();
  });

  it("renders SvnBranchPopup with trunk, branches and tags", async () => {
    const layout: SvnBranchLayout = {
      repoRootUrl: "https://svn.example.com/repo",
      trunkUrl: "https://svn.example.com/repo/trunk",
      branches: [
        {
          name: "rel-1",
          url: "https://svn.example.com/repo/branches/rel-1",
          revision: 40,
          author: "bob",
          timeMs: null,
        },
      ],
      tags: [
        { name: "v1.0", url: "https://svn.example.com/repo/tags/v1.0", revision: 39, author: "bob", timeMs: null },
      ],
    };
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValueOnce({ status: "ok", data: layout });

    render(<SvnBranchPopup anchor={{ x: 100, y: 100 }} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("branches/rel-1")).toBeTruthy());
    expect(screen.getByText("tags/v1.0")).toBeTruthy();
    expect(screen.getByText("r42")).toBeTruthy();
    expect(screen.getByText("Browse Subversion Repository…")).toBeTruthy();
  });

  it("renders SvnMergeDialog and loads eligible revisions in Select Revisions mode", async () => {
    const layout: SvnBranchLayout = {
      repoRootUrl: "https://svn.example.com/repo",
      trunkUrl: "https://svn.example.com/repo/trunk",
      branches: [],
      tags: [],
    };
    const eligible: SvnEligibleRevision[] = [
      { revision: 51, author: "bob", timeMs: 1700000000000, message: "Fix login flow" },
    ];
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValueOnce({ status: "ok", data: layout });
    vi.mocked(commands.vcsSvnEligibleRevisions).mockResolvedValueOnce({ status: "ok", data: eligible });

    render(<SvnMergeDialog repo="/wc" onClose={vi.fn()} />);
    fireEvent.click(screen.getByText("Select Revisions"));
    await waitFor(() => expect(screen.getByText("r51")).toBeTruthy());
    expect(screen.getByText("Fix login flow")).toBeTruthy();
  });

  it("renders SvnPropertiesDialog using vcsSvnProplistDiff", async () => {
    const diffs: SvnPropertyDiff[] = [{ name: "svn:eol-style", value: "LF", baseValue: "native" }];
    vi.mocked(commands.vcsSvnProplistDiff).mockResolvedValueOnce({ status: "ok", data: diffs });

    render(<SvnPropertiesDialog path="/wc/src/app.ts" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("svn:eol-style")).toBeTruthy());
    expect(screen.getByText("Modified")).toBeTruthy();
  });

  it("renders SvnRepositoryBrowserDialog entries from vcsSvnListUrl", async () => {
    const entries: SvnRemoteEntry[] = [
      {
        name: "trunk",
        url: "https://svn.example.com/repo/trunk",
        kind: "dir",
        size: null,
        revision: 42,
        author: "alice",
        timeMs: null,
      },
      {
        name: "README.md",
        url: "https://svn.example.com/repo/README.md",
        kind: "file",
        size: 512,
        revision: 12,
        author: "bob",
        timeMs: null,
      },
    ];
    vi.mocked(commands.vcsSvnListUrl).mockResolvedValue({ status: "ok", data: entries });
    vi.mocked(commands.vcsSvnRemoteLog).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsSvnCatUrl).mockResolvedValue({ status: "ok", data: "# Readme" });

    render(<SvnRepositoryBrowserDialog initialUrl="https://svn.example.com/repo" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("trunk")).toBeTruthy());
    expect(screen.getByText("README.md")).toBeTruthy();
  });

  it("shows Keep locks and hides Git-only commit options when SVN-only", () => {
    render(<CommitOptionsBody />);
    expect(screen.getByLabelText("Keep locks")).toBeTruthy();
    expect(screen.queryByLabelText("Sign-off commit")).toBeNull();
    expect(screen.queryByLabelText("Run Git hooks")).toBeNull();

    fireEvent.click(screen.getByLabelText("Keep locks"));
    expect(useCommit.getState().keepLocks).toBe(true);
  });

  it("registers extended Subversion actions", () => {
    const dispose = registerSvnActions();
    try {
      const checkout = getAction("vcs.svn.checkout");
      expect(checkout?.title).toBe("Checkout from Subversion…");
      expect(evaluateWhen(checkout?.when, { svnDisabled: false })).toBe(true);
      expect(evaluateWhen(checkout?.when, { svnDisabled: true })).toBe(false);
    } finally {
      dispose();
    }
  });

  it("keeps Shelf tab when combineStashAndShelf is enabled in SVN-only mode", () => {
    const tabs = stashTabs({
      combine: true,
      shelfCount: 2,
      stashCount: 0,
      tab: "shelf",
      isSvnOnly: true,
    });
    expect(tabs.map((t) => t.id)).toEqual(["shelf"]);
    expect(stashTabOf("shelf", true, true)).toBe("shelf");
    expect(shownTab("shelf", [{ id: "shelf", label: "Shelf" }], true, true)).toBe("shelf");

    const gitCombinedTabs = stashTabs({
      combine: true,
      shelfCount: 1,
      stashCount: 1,
      tab: "shelf",
      isSvnOnly: false,
    });
    expect(gitCombinedTabs.map((t) => t.id)).toEqual(["stashes"]);
    expect(stashTabOf("shelf", true, false)).toBe("stashes");
    expect(shownTab("shelf", [{ id: "stashes", label: "Stashes and Shelves" }], true, false)).toBe("stashes");
  });

  it("skips SVN files in bulkStagePaths in mixed Git+SVN repositories", () => {
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/git",
      roots: ["/git", "/wc"],
      rootKinds: { "/git": "git", "/wc": "svn" },
    });
    const status = [
      {
        path: "/git/a.ts",
        relPath: "a.ts",
        staged: null as ChangeKind | null,
        unstaged: "modified" as ChangeKind | null,
        renamedFrom: null,
      },
      {
        path: "/git/b.ts",
        relPath: "b.ts",
        staged: null as ChangeKind | null,
        unstaged: "untracked" as ChangeKind | null,
        renamedFrom: null,
      },
      {
        path: "/wc/svn-mod.ts",
        relPath: "svn-mod.ts",
        staged: null as ChangeKind | null,
        unstaged: "modified" as ChangeKind | null,
        renamedFrom: null,
      },
      {
        path: "/wc/svn-new.ts",
        relPath: "svn-new.ts",
        staged: null as ChangeKind | null,
        unstaged: "untracked" as ChangeKind | null,
        renamedFrom: null,
      },
    ];

    expect(bulkStagePaths(status, false)).toEqual(["/git/a.ts"]);
    expect(bulkStagePaths(status, true)).toEqual(["/git/a.ts", "/git/b.ts"]);
  });

  it("hides Stage/Unstage/Stash in listMenu and nodeMenu for SVN paths while keeping Git intact", () => {
    useProject.setState({
      settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } },
    });
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/git",
      roots: ["/git", "/wc"],
      rootKinds: { "/git": "git", "/wc": "svn" },
    });

    const svnFile = {
      path: "/wc/foo.ts",
      relPath: "foo.ts",
      staged: null as ChangeKind | null,
      unstaged: "modified" as ChangeKind | null,
      renamedFrom: null,
    };
    const gitFile = {
      path: "/git/bar.ts",
      relPath: "bar.ts",
      staged: null as ChangeKind | null,
      unstaged: "modified" as ChangeKind | null,
      renamedFrom: null,
    };
    const svnNode = {
      type: "file" as const,
      key: "f:/wc/foo.ts",
      label: "foo.ts",
      path: "/wc/foo.ts",
      group: "unstaged" as const,
      files: [svnFile],
      file: svnFile,
    };
    const gitNode = {
      type: "file" as const,
      key: "f:/git/bar.ts",
      label: "bar.ts",
      path: "/git/bar.ts",
      group: "unstaged" as const,
      files: [gitFile],
      file: gitFile,
    };

    const svnMenu = nodeMenu([svnNode], ["/git", "/wc"]);
    const svnNodeLabels = svnMenu.map((i) => ("label" in i ? i.label : "")).filter(Boolean);
    const svnNodeActions = svnMenu.map((i) => ("action" in i ? i.action : "")).filter(Boolean);
    expect(svnNodeLabels).not.toContain("Stage");
    expect(svnNodeLabels).not.toContain("Unstage");
    expect(svnNodeActions).not.toContain("vcs.stashSelected");

    const gitMenu = nodeMenu([gitNode], ["/git", "/wc"]);
    const gitNodeLabels = gitMenu.map((i) => ("label" in i ? i.label : "")).filter(Boolean);
    const gitNodeActions = gitMenu.map((i) => ("action" in i ? i.action : "")).filter(Boolean);
    expect(gitNodeLabels).toContain("Stage");
    expect(gitNodeActions).toContain("vcs.stashSelected");

    const svnListLabels = listMenu("Changes", true, [svnFile])
      .map((i) => ("label" in i ? i.label : ""))
      .filter(Boolean);
    expect(svnListLabels).not.toContain("Stage");
    expect(svnListLabels).not.toContain("Unstage");

    const gitListLabels = listMenu("Changes", true, [gitFile])
      .map((i) => ("label" in i ? i.label : ""))
      .filter(Boolean);
    expect(gitListLabels).toContain("Stage");
  });

  it("filters graphOptionsMenu and viewOptionsMenu for SVN-only repositories", () => {
    const svnGraphLabels = graphOptionsMenu(DEFAULT_LOG_OPTIONS, true)
      .map((i) => ("label" in i ? i.label : ""))
      .filter(Boolean);
    expect(svnGraphLabels).toContain("By Commit Date");
    expect(svnGraphLabels).toContain("Topologically");
    expect(svnGraphLabels).not.toContain("First Parent");
    expect(svnGraphLabels).not.toContain("No Merges");
    expect(svnGraphLabels).not.toContain("Linearize Merges");

    const gitGraphLabels = graphOptionsMenu(DEFAULT_LOG_OPTIONS, false)
      .map((i) => ("label" in i ? i.label : ""))
      .filter(Boolean);
    expect(gitGraphLabels).toContain("First Parent");
    expect(gitGraphLabels).toContain("Linearize Merges");

    const svnView = viewOptionsMenu(DEFAULT_LOG_OPTIONS, true);
    const svnViewLabels = svnView.map((i) => ("label" in i ? i.label : "")).filter(Boolean);
    expect(svnViewLabels).not.toContain("Merge Commits");
    expect(svnViewLabels).not.toContain("Current Branch");
    const svnCols = svnView.find((i) => "label" in i && i.label === "Columns");
    const svnColLabels =
      svnCols && "submenu" in svnCols && svnCols.submenu
        ? svnCols.submenu.map((i) => ("label" in i ? i.label : "")).filter(Boolean)
        : [];
    expect(svnColLabels).toContain("Revision");
    expect(svnColLabels).not.toContain("Hash");
    expect(svnColLabels).not.toContain("Signature");
    expect(svnColLabels).not.toContain("GitHub Commit Checks");

    const gitView = viewOptionsMenu(DEFAULT_LOG_OPTIONS, false);
    const gitViewLabels = gitView.map((i) => ("label" in i ? i.label : "")).filter(Boolean);
    expect(gitViewLabels).toContain("Merge Commits");
    const gitCols = gitView.find((i) => "label" in i && i.label === "Columns");
    const gitColLabels =
      gitCols && "submenu" in gitCols && gitCols.submenu
        ? gitCols.submenu.map((i) => ("label" in i ? i.label : "")).filter(Boolean)
        : [];
    expect(gitColLabels).toContain("Hash");
    expect(gitColLabels).toContain("Signature");
  });

  it("gates Git-only actions in SVN-only contexts while keeping shared actions visible", () => {
    const disposeVcs = registerVcsActions();
    const disposeSvn = registerSvnActions();
    try {
      const svnCtx = { vcsAvailable: true, vcsIsSvnOnly: true, gitDisabled: true, svnDisabled: false };
      const gitCtx = { vcsAvailable: true, vcsIsSvnOnly: false, gitDisabled: false, svnDisabled: false };

      expect(evaluateWhen(getAction("vcs.compareWithBranch")?.when, svnCtx)).toBe(true);
      expect(evaluateWhen(getAction("vcs.branches")?.when, svnCtx)).toBe(true);
      expect(evaluateWhen(getAction("vcs.ignoreSvn")?.when, svnCtx)).toBe(true);

      for (const gitId of [
        "vcs.pull",
        "vcs.merge",
        "vcs.rebase",
        "vcs.commitAndPush",
        "vcs.stageAll",
        "vcs.ignoreShared",
      ]) {
        const act = getAction(gitId);
        expect(act, gitId).toBeTruthy();
        expect(evaluateWhen(act?.when, svnCtx), `${gitId} in svnCtx`).toBe(false);
        expect(evaluateWhen(act?.when, gitCtx), `${gitId} in gitCtx`).toBe(true);
      }
    } finally {
      disposeSvn();
      disposeVcs();
    }
  });

  it("switches BranchesPopupHost cleanly between SVN and Git in mixed repositories", async () => {
    const layout: SvnBranchLayout = {
      repoRootUrl: "https://svn.example.com/repo",
      trunkUrl: "https://svn.example.com/repo/trunk",
      branches: [],
      tags: [],
    };
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValue({ status: "ok", data: layout });
    vi.mocked(commands.vcsBranches).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsTags).mockResolvedValue({ status: "ok", data: [] });

    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/git",
      roots: ["/git", "/wc"],
      rootKinds: { "/git": "git", "/wc": "svn" },
      svnInfos: { "/wc": { url: "https://svn.example.com/repo/trunk", revision: "42" } },
      repo: "/wc",
      heads: {
        "/git": { head: "main", headCommit: "12345678" },
        "/wc": { head: "trunk", headCommit: "r42" },
      },
      branch: {
        head: "trunk",
        headCommit: "r42",
        upstream: "https://svn.example.com/repo/trunk",
        ahead: 0,
        behind: 0,
        operation: null,
      },
    });
    useBranchesPopup.setState({ open: true, from: "toolbar" });

    render(<BranchesPopupHost />);
    await waitFor(() => expect(screen.getByLabelText("Subversion Branches")).toBeTruthy());
    expect(screen.getByText("git (Git)")).toBeTruthy();

    fireEvent.click(screen.getByText("git (Git)"));
    await waitFor(() => expect(screen.getByLabelText("Git Branches")).toBeTruthy());
  });

  it("skips Git identity check for SVN roots while checking Git roots", async () => {
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/wc",
      roots: ["/git", "/wc"],
      rootKinds: { "/git": "git", "/wc": "svn" },
    });

    await expect(ensureCommitIdentity(["/wc"], false)).resolves.toBe(true);
    expect(commands.vcsConfigGet).not.toHaveBeenCalled();

    vi.mocked(commands.vcsConfigGet).mockResolvedValue({ status: "ok", data: "Alice" });
    await expect(ensureCommitIdentity(["/git", "/wc"], false)).resolves.toBe(true);
    expect(commands.vcsConfigGet).toHaveBeenCalledWith("/git", "user.name");
    expect(commands.vcsConfigGet).not.toHaveBeenCalledWith("/wc", expect.anything());
  });

  it("hides Amend reactively in CommitMessageField when switching from Git to SVN-only", async () => {
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/git",
      roots: ["/git"],
      rootKinds: { "/git": "git" },
    });
    const runner = { canCommit: true, emptyError: false, clearEmptyError: vi.fn(), run: vi.fn() };
    render(<CommitMessageField runner={runner} chooseAmendTarget />);
    expect(screen.getByLabelText("Amend")).toBeTruthy();

    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/wc",
      roots: ["/wc"],
      rootKinds: { "/wc": "svn" },
    });
    await waitFor(() => expect(screen.queryByLabelText("Amend")).toBeNull());
  });

  it("supports mixed Git+SVN branch pane switching in LogView and hides Branch filter in SVN-only FilterBar", async () => {
    vi.mocked(commands.vcsBranches).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsTags).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsLogRefs).mockResolvedValue({ status: "ok", data: {} });
    vi.mocked(commands.vcsLog).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsWorktrees).mockResolvedValue({ status: "ok", data: [] });
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValue({
      status: "ok",
      data: { repoRootUrl: "https://svn.example.com/repo", trunkUrl: null, branches: [], tags: [] },
    });

    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/git",
      roots: ["/git", "/wc"],
      rootKinds: { "/git": "git", "/wc": "svn" },
      svnInfos: { "/wc": { url: "https://svn.example.com/repo/trunk", revision: "42" } },
      heads: {
        "/git": { head: "main", headCommit: "12345678" },
        "/wc": { head: "trunk", headCommit: "r42" },
      },
      branchesLoaded: true,
    });

    const { rerender } = render(<LogView />);
    const tabs = await screen.findByRole("tablist", { name: "VCS branches" });
    expect(tabs).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Subversion" }));
    await waitFor(() => expect(commands.vcsSvnListBranches).toHaveBeenCalledWith("/wc", expect.any(Number)));

    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/wc",
      roots: ["/wc"],
      rootKinds: { "/wc": "svn" },
    });
    rerender(<FilterBar />);
    expect(screen.queryByText("Branch")).toBeNull();
    expect(screen.getByPlaceholderText("Text or revision")).toBeTruthy();
  });

  it("compares directories against a branch in SvnCompareWithBranchDialog", async () => {
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValue({
      status: "ok",
      data: {
        repoRootUrl: "https://svn.example.com/repo",
        trunkUrl: "https://svn.example.com/repo/trunk",
        branches: [
          { name: "feat", url: "https://svn.example.com/repo/branches/feat", revision: 9, author: null, timeMs: null },
        ],
        tags: [],
      },
    });
    vi.mocked(commands.vcsSvnInfo).mockResolvedValue({
      status: "ok",
      data: {
        root: "/wc",
        url: "https://svn.example.com/repo/trunk",
        repoRootUrl: "https://svn.example.com/repo",
        relativeUrl: "^/trunk",
        branch: "trunk",
        uuid: null,
        kind: "dir",
        depth: "infinity",
        schedule: null,
        wcFormat: null,
        revision: 42,
        lastChangedRev: null,
        lastChangedAuthor: null,
        lastChangedTimeMs: null,
        lockOwner: null,
        lockComment: null,
      },
    });
    vi.mocked(commands.vcsSvnCompareWithUrl).mockResolvedValue({
      status: "ok",
      data: [{ path: "src/changed.ts", kind: "modified", oldPath: null }],
    });

    render(<VcsDialogHost />);
    openSvnCompareWithBranchDialog("/wc", "/wc", "https://svn.example.com/repo/branches/feat");

    fireEvent.click(await screen.findByText("Compare"));
    await waitFor(() =>
      expect(commands.vcsSvnCompareWithUrl).toHaveBeenCalledWith(
        "/wc",
        "/wc",
        "https://svn.example.com/repo/branches/feat",
        expect.any(Number),
      ),
    );
    expect(await screen.findByText("src/changed.ts")).toBeTruthy();
    fireEvent.click(screen.getByText("Close"));
  });

  it("reactively updates SvnBranchesPane when switching SVN roots and handles keyboard Enter", async () => {
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValue({
      status: "ok",
      data: {
        repoRootUrl: "https://svn.example.com/repo",
        trunkUrl: "https://svn.example.com/repo/trunk",
        branches: [],
        tags: [],
      },
    });
    useVcs.setState({
      ...useVcs.getInitialState(),
      available: true,
      root: "/wc1",
      roots: ["/wc1", "/wc2"],
      rootKinds: { "/wc1": "svn", "/wc2": "svn" },
      repo: "/wc1",
      svnInfos: {
        "/wc1": { url: "https://svn.example.com/repo/trunk", revision: "10" },
        "/wc2": { url: "https://svn.example.com/repo/branches/v2", revision: "20" },
      },
    });

    render(
      <>
        <VcsDialogHost />
        <SvnBranchesPane />
      </>,
    );
    await waitFor(() => expect(screen.getByText("https://svn.example.com/repo/trunk")).toBeTruthy());

    useVcs.setState({ repo: "/wc2" });
    await waitFor(() => expect(screen.getByText("https://svn.example.com/repo/branches/v2")).toBeTruthy());

    const trunkRows = await screen.findAllByText("trunk");
    const trunkBtn = trunkRows.map((el) => el.closest('[role="button"]')).find(Boolean)!;
    fireEvent.keyDown(trunkBtn, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/Switch Working Copy/)).toBeTruthy());
    fireEvent.click(screen.getByText("Cancel"));
  });

  it("passes revision and shows errors + supports Enter expand in SvnRepositoryBrowserDialog", async () => {
    vi.mocked(commands.vcsSvnListUrl)
      .mockResolvedValueOnce({
        status: "ok",
        data: [
          {
            name: "trunk",
            url: "https://svn.example.com/repo/trunk",
            kind: "dir",
            size: null,
            revision: 7,
            author: "alice",
            timeMs: null,
          },
        ],
      })
      .mockRejectedValueOnce(new Error("network timeout"));
    vi.mocked(commands.vcsSvnRemoteLog).mockResolvedValue({ status: "ok", data: [] });

    render(<SvnRepositoryBrowserDialog initialUrl="https://svn.example.com/repo" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("trunk")).toBeTruthy());

    const revInput = screen.getByPlaceholderText("HEAD");
    fireEvent.change(revInput, { target: { value: "7" } });
    await waitFor(() =>
      expect(commands.vcsSvnRemoteLog).toHaveBeenCalledWith(
        expect.any(Number),
        "https://svn.example.com/repo",
        "7",
        100,
      ),
    );
    await waitFor(() => expect(screen.getByText(/network timeout/)).toBeTruthy());

    const trunkBtn = screen.getByText("trunk").closest('[role="button"]')!;
    fireEvent.keyDown(trunkBtn, { key: "Enter" });
    expect(commands.vcsSvnListUrl).toHaveBeenCalledTimes(3);
  });

  it("surfaces errors in SvnConfigureBranchesDialog and validates/submits Switch, Relocate, Cleanup, Export, Lock, Unlock dialogs", async () => {
    vi.mocked(commands.vcsSvnInfo).mockResolvedValue({
      status: "ok",
      data: {
        root: "/wc",
        url: "https://svn.example.com/repo/trunk",
        repoRootUrl: "https://svn.example.com/repo",
        relativeUrl: "^/trunk",
        branch: "trunk",
        uuid: null,
        kind: "dir",
        depth: "infinity",
        schedule: null,
        wcFormat: null,
        revision: 42,
        lastChangedRev: null,
        lastChangedAuthor: null,
        lastChangedTimeMs: null,
        lockOwner: null,
        lockComment: null,
      },
    });
    vi.mocked(commands.vcsSvnListBranches).mockResolvedValue({
      status: "ok",
      data: { repoRootUrl: "https://svn.example.com/repo", trunkUrl: null, branches: [], tags: [] },
    });

    const settingsUi = await import("../settingsUi");
    const saveSpy = vi.spyOn(settingsUi, "saveVcsSetting").mockRejectedValueOnce(new Error("disk read-only"));

    render(<VcsDialogHost />);

    // Configure Branches shows inline error on save failure.
    openSvnConfigureBranchesDialog("/wc");
    fireEvent.click(await screen.findByText("OK"));
    await waitFor(() => expect(screen.getByText(/disk read-only/)).toBeTruthy());
    saveSpy.mockRestore();
    fireEvent.click(screen.getByText("Cancel"));

    // Switch dialog validation + submit.
    vi.mocked(commands.vcsSvnSwitch).mockResolvedValueOnce({
      status: "ok",
      data: "Updated to revision 12.",
    });
    openSvnSwitchDialog("/wc", "https://svn.example.com/repo/branches/feat");
    fireEvent.click(await screen.findByText("OK"));
    await waitFor(() => expect(commands.vcsSvnSwitch).toHaveBeenCalledTimes(1));

    // Relocate dialog submit.
    vi.mocked(commands.vcsSvnRelocate).mockResolvedValueOnce({ status: "ok", data: null });
    openSvnRelocateDialog("/wc");
    const relocInputs = await screen.findAllByDisplayValue("https://svn.example.com/repo/trunk");
    const relocInput = relocInputs.find((el) => !(el as HTMLInputElement).readOnly)!;
    fireEvent.change(relocInput, { target: { value: "https://svn2.example.com/repo/trunk" } });
    fireEvent.click(screen.getByText("Relocate"));
    await waitFor(() =>
      expect(commands.vcsSvnRelocate).toHaveBeenCalledWith("/wc", "https://svn2.example.com/repo/trunk"),
    );

    // Cleanup dialog double-submit guard.
    let resolveCleanup!: () => void;
    vi.mocked(commands.vcsSvnCleanup).mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveCleanup = () => r({ status: "ok", data: null });
        }),
    );
    openSvnCleanupDialog("/wc");
    const cleanupBtn = await screen.findByText("Cleanup");
    fireEvent.click(cleanupBtn);
    fireEvent.click(screen.getByText("Cleaning up…"));
    expect(commands.vcsSvnCleanup).toHaveBeenCalledTimes(1);
    resolveCleanup();
    await waitFor(() => expect(screen.queryByText(/Cleanup Working Copy/)).toBeNull());

    // Export dialog validation.
    openSvnExportDialog("https://svn.example.com/repo/trunk");
    fireEvent.click(await screen.findByText("Export"));
    expect(await screen.findByText("Select a destination directory")).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));

    // Lock and Unlock dialogs double-submit guard.
    let resolveLock!: () => void;
    vi.mocked(commands.vcsSvnLock).mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveLock = () => r({ status: "ok", data: null });
        }),
    );
    openSvnLockDialog(["/wc/a.txt"]);
    fireEvent.click(await screen.findByText("Lock"));
    fireEvent.click(screen.getByText("Locking…"));
    expect(commands.vcsSvnLock).toHaveBeenCalledTimes(1);
    resolveLock();
    await waitFor(() => expect(screen.queryByText(/Lock Files/)).toBeNull());

    vi.mocked(commands.vcsSvnUnlock).mockResolvedValueOnce({ status: "ok", data: null });
    openSvnUnlockDialog(["/wc/a.txt"]);
    fireEvent.click(await screen.findByText("Unlock"));
    await waitFor(() => expect(commands.vcsSvnUnlock).toHaveBeenCalledWith(["/wc/a.txt"], false));
  });
});
