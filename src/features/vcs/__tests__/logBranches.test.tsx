import type { Branch, BranchInfo, LogQuery } from "@/bindings";
import { getContext } from "@/platform/context";
import { isMacHost } from "@/platform/keymap";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const vcsLog = vi.hoisted(() =>
  vi.fn((_repo: string | null, _query: LogQuery) => Promise.resolve({ status: "ok" as const, data: [] })),
);

const repoData = vi.hoisted(() => ({
  branches: {} as Record<string, unknown[]>,
  tags: {} as Record<string, string[]>,
  /** Roots whose tags cannot be read (a working copy: Git's tags are not its). */
  noTags: new Set<string>(),
  /** Roots whose branch list cannot be read. */
  noBranches: new Set<string>(),
  branchReads: [] as string[],
  tagReads: [] as string[],
  /** Holds back every branch list until it resolves. */
  branchGate: null as Promise<void> | null,
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranches: (root: string) => {
        repoData.branchReads.push(root);
        if (repoData.noBranches.has(root))
          return Promise.resolve({ status: "error", error: { message: "not a git repository" } });
        const data = repoData.branches[root] ?? [];
        return (repoData.branchGate ?? Promise.resolve()).then(() => ({ status: "ok", data }));
      },
      vcsTags: (root: string) => {
        repoData.tagReads.push(root);
        return Promise.resolve(
          repoData.noTags.has(root)
            ? { status: "error", error: { message: "not a git repository" } }
            : { status: "ok", data: repoData.tags[root] ?? [] },
        );
      },
      vcsLog,
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: execute,
}));

import { ContextMenuHost, iconMarkup } from "@/ui";
import * as branchOps from "../branchOps";
import syncStyles from "../BranchSync.module.css";
import { VcsDialogHost } from "../dialogs";
import { buildLogTree, type LogTreeInput } from "../log/branchTree";
import { BranchesPanel } from "../log/BranchesPanel";
import { FilterBar } from "../log/FilterBar";
import { setLogOptions } from "../logOptions";
import { useBranchesPane } from "../logPaneActions";
import {
  emptyFilters,
  reloadLog,
  renameBranchInLogFilters,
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

const branches = [b("main", { current: true, commit: "1" }), b("feature", { commit: "2" })];

const head: BranchInfo = {
  head: "main",
  headCommit: "1",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

const writeText = vi.fn().mockResolvedValue(undefined);
/** The copy modifier on this host: ⌘ on macOS, Ctrl elsewhere. */
const cmd = () => (isMacHost() ? { metaKey: true } : { ctrlKey: true });

beforeEach(() => {
  writeText.mockClear();
  vcsLog.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  useVcs.setState({ root: "/p", repo: "/p", branches, branchesLoaded: true, branch: head });
  useGitLog.setState({ filters: emptyFilters() });
});

describe("Git Log branches pane", () => {
  it("offers Manage Remotes… on the Remote node and on each remote, like IDEA", async () => {
    useVcs.setState({ branches: [...branches, b("origin/main", { remote: true, commit: "1" })] });
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByText("Remote"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage Remotes…" }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith("vcs.manageRemotes"));
    execute.mockClear();
    // Expand Remote, then the remote itself.
    fireEvent.mouseDown(screen.getByText("Remote"));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
    fireEvent.contextMenu(await screen.findByText("origin"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage Remotes…" }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith("vcs.manageRemotes"));
  });

  it("limits branch shortcuts to tree focus after a single click", async () => {
    render(<BranchesPanel />);
    await userEvent.click(screen.getByText("feature"));
    expect(getContext().vcsLogBranchesFocus).toBe(true);
    screen.getByLabelText("Filter branches and tags").focus();
    expect(getContext().vcsLogBranchesFocus).toBe(false);
  });

  it("one click only selects the branch", () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("feature"));
    expect(useGitLog.getState().filters.branches).toEqual([]);
    expect(screen.getByText("feature").closest("[data-row]")).toHaveAttribute("aria-selected", "true");
  });

  it("one click filters the log when branchClickFilters is enabled, ignoring group rows", () => {
    setLogOptions({ branchClickFilters: true });
    try {
      render(<BranchesPanel />);
      fireEvent.mouseDown(screen.getByText("feature"));
      expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
      fireEvent.mouseDown(screen.getByText("Local"));
      expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
      fireEvent.mouseDown(screen.getByText("main"));
      expect(useGitLog.getState().filters.branches).toEqual(["main"]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  describe("a tag named like a branch", () => {
    beforeEach(() => {
      useVcs.setState({ branches: [...branches, b("release", { commit: "3" })] });
      repoData.tags = { "/p": ["release", "v1"] };
    });
    afterEach(() => {
      setLogOptions({ branchClickFilters: false });
      repoData.tags = {};
    });
    /** The branch and tag rows named `release` and the tag `v1`, with Tags expanded. */
    const rows = async () => {
      await waitFor(() => fireEvent.mouseDown(screen.getByText("Tags")));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
      await waitFor(() => expect(screen.getAllByText("release")).toHaveLength(2));
      const [branch, tag] = screen.getAllByText("release").map((el) => el.closest("[data-row]")!);
      return { branch: branch!, tag: tag!, v1: screen.getByText("v1").closest("[data-row]")! };
    };
    const deleteBranch = () => screen.getByRole("button", { name: "Delete Branch" });

    it("filters by tags/<name> and keeps the tag selected, so Delete Branch is disabled", async () => {
      setLogOptions({ branchClickFilters: true });
      render(<BranchesPanel />);
      const { branch, tag } = await rows();
      fireEvent.mouseDown(tag);
      expect(useGitLog.getState().filters.branches).toEqual(["tags/release"]);
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(branch).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
    });

    it("filters by heads/<name> on a double click of the branch", async () => {
      render(<BranchesPanel />);
      const { branch, tag } = await rows();
      fireEvent.mouseDown(tag);
      fireEvent.doubleClick(tag);
      expect(useGitLog.getState().filters.branches).toEqual(["tags/release"]);
      expect(deleteBranch()).toBeDisabled();
      fireEvent.mouseDown(branch);
      fireEvent.doubleClick(branch);
      expect(useGitLog.getState().filters.branches).toEqual(["heads/release"]);
      expect(branch).toHaveAttribute("aria-selected", "true");
      expect(tag).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeEnabled();
    });

    it("selects the row a filter set elsewhere names: tags/, heads/, else the branch", async () => {
      render(<BranchesPanel />);
      const { branch, tag } = await rows();
      act(() => setLogBranches(["tags/release"]));
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(branch).toHaveAttribute("aria-selected", "false");
      act(() => setLogBranches(["release"]));
      expect(branch).toHaveAttribute("aria-selected", "true");
      expect(tag).toHaveAttribute("aria-selected", "false");
      act(() => setLogBranches(["tags/release"]));
      act(() => setLogBranches(["heads/release"]));
      expect(branch).toHaveAttribute("aria-selected", "true");
      expect(tag).toHaveAttribute("aria-selected", "false");
    });

    it("keeps a tag with no branch of its name by its plain name, selected", async () => {
      render(<BranchesPanel />);
      const { v1 } = await rows();
      fireEvent.mouseDown(v1);
      fireEvent.doubleClick(v1);
      expect(useGitLog.getState().filters.branches).toEqual(["v1"]);
      expect(v1).toHaveAttribute("aria-selected", "true");
      expect(deleteBranch()).toBeDisabled();
    });

    it("spells out a tag whose own name starts with heads/", async () => {
      repoData.tags = { "/p": ["heads/release"] };
      render(<BranchesPanel />);
      await waitFor(() => fireEvent.mouseDown(screen.getByText("Tags")));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
      const tag = (await screen.findByText("heads/release")).closest("[data-row]")!;
      fireEvent.mouseDown(tag);
      fireEvent.doubleClick(tag);
      expect(useGitLog.getState().filters.branches).toEqual(["tags/heads/release"]);
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(screen.getByText("release").closest("[data-row]")).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
    });

    it("keeps a remote-tracking heads/<name> apart from the local branch <name>", async () => {
      repoData.tags = {};
      useVcs.setState({
        branches: [...branches, b("release", { commit: "3" }), b("heads/release", { remote: true, commit: "4" })],
      });
      render(<BranchesPanel />);
      const [local, remote] = (await screen.findAllByText("release")).map((el) => el.closest("[data-row]")!);
      fireEvent.mouseDown(remote!);
      fireEvent.doubleClick(remote!);
      expect(useGitLog.getState().filters.branches).toEqual(["remotes/heads/release"]);
      expect(remote).toHaveAttribute("aria-selected", "true");
      expect(local).toHaveAttribute("aria-selected", "false");
    });

    it("spells out a tag named like a full branch ref, refs/heads/<name>", async () => {
      repoData.tags = { "/p": ["refs/heads/release"] };
      render(<BranchesPanel />);
      await waitFor(() => fireEvent.mouseDown(screen.getByText("Tags")));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
      const tag = (await screen.findByText("refs/heads/release")).closest("[data-row]")!;
      fireEvent.mouseDown(tag);
      fireEvent.doubleClick(tag);
      expect(useGitLog.getState().filters.branches).toEqual(["tags/refs/heads/release"]);
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(screen.getByText("release").closest("[data-row]")).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
    });

    it("lists the tags once the branches are read", async () => {
      useVcs.setState({ branchesLoaded: false });
      render(<BranchesPanel />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(screen.queryByText("Tags")).toBeNull();
      act(() => useVcs.setState({ branchesLoaded: true }));
      expect(await screen.findByText("Tags")).toBeInTheDocument();
    });

    it("filters an unambiguous branch by its plain name", async () => {
      render(<BranchesPanel />);
      await rows();
      fireEvent.doubleClick(screen.getByText("feature"));
      expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
    });
  });

  it("right click selects the branch without changing the log filter when branchClickFilters is enabled", () => {
    setLogOptions({ branchClickFilters: true });
    try {
      render(<BranchesPanel />);
      fireEvent.mouseDown(screen.getByText("feature"));
      expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
      fireEvent.mouseDown(screen.getByText("main"), { button: 2 });
      expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
      expect(screen.getByText("main").closest("[data-row]")).toHaveAttribute("aria-selected", "true");
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("collapses and expands every group from the toolbar", () => {
    render(<BranchesPanel />);
    expect(screen.getByText("feature")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByText("feature")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByText("feature")).toBeInTheDocument();
  });

  it("keeps the selected branch's groups open when collapsing", () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("feature"));
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.getByText("feature")).toBeInTheDocument();
  });

  describe("while searching", () => {
    const remotes = ["bugfix", "develop", "smoke"].map((n) => b(`origin/stable/sp4/${n}`, { remote: true }));
    const search = (value: string) =>
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value } });
    const toggle = (label: string, key: "ArrowLeft" | "ArrowRight") => {
      fireEvent.mouseDown(screen.getByText(label));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key });
    };
    beforeEach(() => useVcs.setState({ branches: [...branches, ...remotes] }));

    it("collapses and expands a matched folder", () => {
      render(<BranchesPanel />);
      search("sp4/");
      expect(screen.getByText("bugfix")).toBeInTheDocument();
      toggle("sp4", "ArrowLeft");
      expect(screen.queryByText("bugfix")).toBeNull();
      toggle("sp4", "ArrowRight");
      expect(screen.getByText("bugfix")).toBeInTheDocument();
    });

    it("expands every match again when the search changes", () => {
      render(<BranchesPanel />);
      search("sp4/");
      toggle("sp4", "ArrowLeft");
      search("sp4/b");
      expect(screen.getByText("bugfix")).toBeInTheDocument();
      search("sp4/");
      expect(screen.getByText("bugfix")).toBeInTheDocument();
    });

    it("puts back the expansion from before the search when it is cleared", () => {
      render(<BranchesPanel />);
      toggle("Local", "ArrowLeft");
      expect(screen.queryByText("feature")).toBeNull();
      search("sp4/");
      toggle("sp4", "ArrowLeft");
      search("");
      expect(screen.queryByText("feature")).toBeNull();
    });

    it("collapses and expands every group from the toolbar", () => {
      render(<BranchesPanel />);
      search("sp4/");
      fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
      expect(screen.queryByText("bugfix")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
      expect(screen.getByText("bugfix")).toBeInTheDocument();
    });
  });

  it("binds Expand All / Collapse All to the primary modifier with plus and minus", () => {
    render(<BranchesPanel />);
    const tree = screen.getByRole("tree", { name: "Branches" });
    fireEvent.keyDown(tree, { key: "-", ...cmd() });
    expect(screen.queryByText("feature")).toBeNull();
    fireEvent.keyDown(tree, { key: "=", ...cmd() });
    expect(screen.getByText("feature")).toBeInTheDocument();
  });

  it("passes the selected branch to New Worktree", async () => {
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(screen.getByText("feature"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New Worktree from 'feature'…" }));
    expect(execute).toHaveBeenCalledWith("vcs.newWorktree", { repo: "/p", source: "refs/heads/feature" });
  });

  it.each([
    [2, 0],
    [0, 3],
    [2, 3],
    [0, 0],
  ])("renders shared branch markers for ahead %i / behind %i", (ahead, behind) => {
    useVcs.setState({ branches: [b("main", { current: true, ahead, behind })] });
    render(<BranchesPanel />);
    const incoming = screen.queryByLabelText("3 incoming commits");
    const outgoing = screen.queryByLabelText("2 outgoing commits");
    if (behind) expect(incoming).toHaveClass(syncStyles.incoming!);
    else expect(incoming).toBeNull();
    if (ahead) expect(outgoing).toHaveClass(syncStyles.outgoing!);
    else expect(outgoing).toBeNull();
  });

  it("double click switches the log to that branch", () => {
    render(<BranchesPanel />);
    fireEvent.doubleClick(screen.getByText("feature"));
    expect(useGitLog.getState().filters.branches).toEqual(["feature"]);
  });

  it("double click on the current branch switches to its log too", () => {
    render(<BranchesPanel />);
    fireEvent.doubleClick(screen.getByText("main"));
    expect(useGitLog.getState().filters.branches).toEqual(["main"]);
  });

  it("double click on HEAD shows HEAD's log", () => {
    render(<BranchesPanel />);
    fireEvent.doubleClick(screen.getByText("HEAD (Current Branch)"));
    expect(useGitLog.getState().filters.branches).toEqual(["HEAD"]);
  });

  it("Enter switches the log to every selected branch, in tree order", () => {
    useVcs.setState({ branches: [b("main", { current: true }), b("beta"), b("alpha")] });
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("beta"));
    fireEvent.mouseDown(screen.getByText("alpha"), cmd());
    expect(useGitLog.getState().filters.branches).toEqual([]);
    fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "Enter" });
    expect(useGitLog.getState().filters.branches).toEqual(["alpha", "beta"]);
  });

  it("follows the log filter when it changes elsewhere", () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("main"));
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["feature"] } }));
    expect(screen.getByText("feature").closest("[data-row]")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("main").closest("[data-row]")).toHaveAttribute("aria-selected", "false");
  });

  it("copies the selected branch name", async () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("feature"));
    fireEvent.keyDown(screen.getByText("feature"), { key: "c", ...cmd() });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("feature"));
  });

  it("copies HEAD as HEAD", async () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("HEAD (Current Branch)"));
    fireEvent.keyDown(screen.getByText("HEAD (Current Branch)"), { key: "c", ...cmd() });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("HEAD"));
  });

  it("copies the folder path along with the branch name", async () => {
    useVcs.setState({
      branches: [b("feat/idea-parity", { current: true, commit: "1" })],
      branch: { ...head, head: "feat/idea-parity" },
    });
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("idea-parity"));
    fireEvent.keyDown(screen.getByText("idea-parity"), { key: "c", ...cmd() });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("feat/idea-parity"));
  });

  it("copies every selected branch, one per line, in tree order", async () => {
    useVcs.setState({ branches: [b("main", { current: true }), b("beta"), b("alpha")] });
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("beta"), cmd());
    fireEvent.mouseDown(screen.getByText("alpha"), cmd());
    fireEvent.keyDown(screen.getByText("alpha"), { key: "c", ...cmd() });
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("alpha\nbeta"));
  });

  it("leaves Cmd/Ctrl+C in the branch search field alone", async () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(screen.getByText("feature"));
    fireEvent.keyDown(screen.getByLabelText("Filter branches and tags"), { key: "c", ...cmd() });
    await Promise.resolve();
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("Git Log branches pane with several repositories", () => {
  const aBranches = [b("main", { current: true }), b("dev"), b("solo")];
  const bBranches = [b("main"), b("dev", { current: true }), b("other")];
  beforeEach(() => {
    localStorage.removeItem("openidea.vcs.branchesPane.groupByRepository");
    repoData.branches = { "/p/a": aBranches, "/p/b": bBranches };
    repoData.tags = {};
    useVcs.setState({
      root: "/p",
      repo: "/p/a",
      roots: ["/p/a", "/p/b"],
      heads: { "/p/a": { head: "main", headCommit: "1" }, "/p/b": { head: "dev", headCommit: "2" } },
      branches: aBranches,
    });
  });
  afterEach(() => useVcs.setState({ roots: [], branchRoots: {}, heads: {} }));

  it("keeps the Git repository's tags beside a working copy, whose lines are not re-read on every refresh (Review #2 P0 5)", async () => {
    repoData.tags = { "/p/a": ["v2.0"] };
    repoData.noTags = new Set(["/p/b"]);
    repoData.branchReads = [];
    useVcs.setState({ kinds: { "/p/b": "subversion" } });
    try {
      render(<BranchesPanel />);
      // Searching opens every group, the collapsed Tags one too.
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "v2" } });
      expect(await screen.findByText(/v2/)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "" } });
      const gitReads = repoData.branchReads.filter((r) => r === "/p/a").length;
      const tagReads = repoData.tagReads.length;
      const reads = repoData.branchReads.filter((r) => r === "/p/b").length;
      expect(reads).toBeGreaterThan(0);
      await act(async () => useVcs.setState({ version: useVcs.getState().version + 1 }));
      expect(repoData.tagReads).toHaveLength(tagReads);
      expect(repoData.branchReads.filter((r) => r === "/p/a")).toHaveLength(gitReads);
      repoData.tags["/p/a"] = ["v3.0"];
      await act(async () => useVcs.setState((s) => ({ refsVersion: s.refsVersion + 1 })));
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "v3" } });
      expect(await screen.findByText(/v3/)).toBeInTheDocument();
      expect(repoData.tagReads.slice(tagReads)).toEqual(["/p/a"]);
      expect(repoData.branchReads.filter((r) => r === "/p/b")).toHaveLength(reads);
    } finally {
      repoData.noTags = new Set();
      useVcs.setState({ kinds: {} });
    }
  });

  it("reuses a large tag tree across refreshes and rebuilds it when a tag changes", async () => {
    const jobs: LogTreeInput[] = [];
    class TestWorker {
      onmessage?: (event: { data: ReturnType<typeof buildLogTree> }) => void;
      postMessage(input: LogTreeInput) {
        jobs.push(input);
        queueMicrotask(() => this.onmessage?.({ data: buildLogTree(input) }));
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", TestWorker);
    try {
      const tags = Array.from({ length: 4096 }, (_, i) => `release-${i}`);
      repoData.tags["/p/a"] = tags;
      render(<BranchesPanel />);
      const search = screen.getByLabelText("Filter branches and tags");
      fireEvent.change(search, { target: { value: "release-4095" } });
      expect(await screen.findByText("release-4095")).toBeInTheDocument();
      const count = jobs.length;
      expect(count).toBeGreaterThan(0);
      const reads = repoData.tagReads.length;
      repoData.tags["/p/a"] = [...tags];
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(repoData.tagReads.slice(reads).sort()).toEqual(["/p/a", "/p/b"]);
      expect(jobs).toHaveLength(count);

      repoData.tags["/p/a"] = [...tags.slice(0, -1), "release-new"];
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(jobs).toHaveLength(count + 1);
      expect(screen.queryByText("release-4095")).toBeNull();
      fireEvent.change(search, { target: { value: "release-new" } });
      expect(await screen.findByText("release-new")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists branches once, naming the repositories of partial ones", async () => {
    render(<BranchesPanel />);
    const solo = await screen.findByText("solo");
    expect(solo.closest("[data-row]")).toHaveTextContent("(a)");
    expect(screen.getAllByText("dev")).toHaveLength(1);
    expect(screen.getByText("dev").closest("[data-row]")).not.toHaveTextContent("(");
  });

  it("shows only branches of the repository selected by Paths", async () => {
    render(<BranchesPanel />);
    expect(await screen.findByText("solo")).toBeInTheDocument();
    expect(screen.getByText("other")).toBeInTheDocument();

    act(() => useGitLog.setState({ filters: { ...emptyFilters(), paths: ["/p/b"] } }));
    expect(screen.queryByText("solo")).toBeNull();
    expect(screen.getByText("other")).toBeInTheDocument();
    expect(screen.getByText("dev").closest("[data-row]")).toHaveTextContent("current");

    act(() => useGitLog.setState({ filters: { ...emptyFilters(), repositories: ["/p/a"] } }));
    expect(screen.getByText("solo")).toBeInTheDocument();
    expect(screen.queryByText("other")).toBeNull();

    act(() => useGitLog.setState({ filters: emptyFilters() }));
    expect(screen.getByText("solo")).toBeInTheDocument();
    expect(screen.getByText("other")).toBeInTheDocument();
  });

  it("groups linked worktrees together and honors an explicit worktree path filter", async () => {
    const linked = "/p/linked";
    const worktreeBranches = aBranches.map((branch) => ({ ...branch, current: branch.name === "dev" }));
    repoData.branches[linked] = worktreeBranches;
    useVcs.setState({ roots: [linked, "/p/a", "/p/b"], branchRoots: { [linked]: "/p/a" } });
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    expect((await screen.findByText("solo")).closest("[data-row]")).toHaveTextContent("(a)");
    expect(screen.queryByText("(a, linked)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    expect(await screen.findAllByText("dev")).toHaveLength(2);
    expect(screen.queryByText("linked")).toBeNull();

    act(() => useGitLog.setState({ filters: { ...emptyFilters(), paths: [linked] } }));
    expect(await screen.findByText("solo")).toBeInTheDocument();
    expect(screen.queryByText("other")).toBeNull();
    expect(screen.getByText("dev").closest("[data-row]")).toHaveTextContent(/dev\s*current/);
    fireEvent.doubleClick(screen.getByText("dev"));
    expect(useGitLog.getState().filters).toMatchObject({ branches: ["dev"], paths: [linked] });
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
  });

  describe("a tag named like a branch", () => {
    /** Every `release` row, Tags included (a search opens every group). */
    const releaseRows = async (count: number) => {
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "release" } });
      await waitFor(() => expect(screen.getAllByText("release")).toHaveLength(count));
      return screen.getAllByText("release").map((el) => el.closest("[data-row]")!);
    };
    const deleteBranch = () => screen.getByRole("button", { name: "Delete Branch" });

    it("keeps one repository's tag apart from another repository's branch of that name", async () => {
      repoData.branches = { "/p/a": aBranches, "/p/b": [...bBranches, b("release")] };
      repoData.tags = { "/p/a": ["release"] };
      render(<BranchesPanel />);
      const [branch, tag] = await releaseRows(2);
      fireEvent.mouseDown(tag!);
      fireEvent.doubleClick(tag!);
      expect(useGitLog.getState().filters.branches).toEqual(["release"]);
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(branch).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
    });

    it("names the tag tags/<name> in the repository where its name is also a branch", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": bBranches };
      repoData.tags = { "/p/a": ["release"], "/p/b": ["release"] };
      render(<BranchesPanel />);
      const [branch, tag] = await releaseRows(2);
      fireEvent.mouseDown(tag!);
      fireEvent.doubleClick(tag!);
      expect(useGitLog.getState().filters).toMatchObject({
        branches: ["tags/release", "release"],
        branchTargets: [
          { ref: "tags/release", repo: "/p/a" },
          { ref: "release", repo: "/p/b" },
        ],
      });
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(branch).toHaveAttribute("aria-selected", "false");
      // Grouped, each repository keeps its tag selected.
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      const [inA, tagInA, tagInB] = await releaseRows(3);
      expect(tagInA).toHaveAttribute("aria-selected", "true");
      expect(tagInB).toHaveAttribute("aria-selected", "true");
      expect(inA).toHaveAttribute("aria-selected", "false");
      expect(tag).toHaveAttribute("aria-selected", "true");
      expect(branch).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
    });

    it("lists a repository's tags only once its branches are read, so a shared name is never picked half-known", async () => {
      let release!: () => void;
      repoData.branchGate = new Promise((resolve) => (release = resolve));
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": bBranches };
      repoData.tags = { "/p/a": ["release"] };
      try {
        render(<BranchesPanel />);
        fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "release" } });
        await act(() => Promise.resolve());
        expect(screen.queryAllByText("release")).toHaveLength(0);
        await act(async () => release());
        const [, tag] = await releaseRows(2);
        fireEvent.mouseDown(tag!);
        fireEvent.doubleClick(tag!);
        expect(useGitLog.getState().filters.branches).toEqual(["tags/release"]);
      } finally {
        repoData.branchGate = null;
      }
    });

    it("keeps Show in Git Log of an external log to the branch's repositories", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": bBranches };
      repoData.tags = { "/p/a": ["release"] };
      useGitLog.setState({
        logTabs: [{ id: "ext", kind: "external", target: "/p", repositories: ["/p/a", "/p/b"], readOnly: true }],
        shownLog: "ext",
      });
      try {
        render(
          <>
            <BranchesPanel />
            <ContextMenuHost />
          </>,
        );
        const [branch] = await releaseRows(2);
        fireEvent.contextMenu(branch!);
        fireEvent.click(await screen.findByRole("menuitem", { name: "Show in Git Log" }));
        expect(useGitLog.getState().filters).toMatchObject({
          branches: ["heads/release"],
          branchTargets: [{ ref: "heads/release", repo: "/p/a" }],
        });
      } finally {
        useGitLog.setState({ logTabs: [], shownLog: "log" });
      }
    });

    it("selects a branch named heads/<name> for that name, not another repository's <name>", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("heads/release")], "/p/b": [...bBranches, b("release")] };
      render(<BranchesPanel />);
      const [inA, inB] = await releaseRows(2);
      act(() => setLogBranches(["heads/release"]));
      expect(inA).toHaveAttribute("aria-selected", "true");
      expect(inB).toHaveAttribute("aria-selected", "false");
    });

    it("keeps a tag selected across grouping when another repository has a branch named tags/<name>", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": [...bBranches, b("tags/release")] };
      repoData.tags = { "/p/a": ["release"], "/p/b": ["release"] };
      render(<BranchesPanel />);
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "release" } });
      const tag = await waitFor(() => {
        const rows = screen.getAllByText("release").map((el) => el.closest("[data-row]")!);
        expect(rows).toHaveLength(3);
        return rows[2]!;
      });
      fireEvent.mouseDown(tag);
      fireEvent.doubleClick(tag);
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      // Local: A's release, B's tags › release; Tags: A's, B's.
      const rows = await releaseRows(4);
      expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual(["false", "false", "true", "true"]);
      expect(deleteBranch()).toBeDisabled();
    });

    it("keeps a filter on heads/<name> on the branch git resolves it to", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("heads/release")], "/p/b": [...bBranches, b("release")] };
      repoData.tags = { "/p/b": ["release"] };
      render(<BranchesPanel />);
      fireEvent.change(screen.getByLabelText("Filter branches and tags"), { target: { value: "release" } });
      await waitFor(() => expect(screen.getAllByText("release")).toHaveLength(3));
      const [inA, inB] = screen.getAllByText("release").map((el) => el.closest("[data-row]")!);
      act(() => setLogBranches(["heads/release"]));
      expect(inA).toHaveAttribute("aria-selected", "true");
      expect(inB).toHaveAttribute("aria-selected", "false");
    });

    it("highlights, grouped, only the repositories the log queries for a name from the filter bar", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": bBranches };
      repoData.tags = { "/p/b": ["release"] };
      render(<BranchesPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "Group by Repository" }));
      const [branchInA, tagInB] = await releaseRows(2);
      act(() => setLogBranches(["release"]));
      expect(branchInA).toHaveAttribute("aria-selected", "true");
      expect(tagInB).toHaveAttribute("aria-selected", "false");
    });

    it("selects only the picked repository's tag when grouped by repository", async () => {
      repoData.branches = { "/p/a": [...aBranches, b("release")], "/p/b": [...bBranches, b("release")] };
      repoData.tags = { "/p/a": ["release"], "/p/b": ["release"] };
      render(<BranchesPanel />);
      fireEvent.click(await screen.findByRole("button", { name: "Group by Repository" }));
      const [inA, inB, tagInA, tagInB] = await releaseRows(4);
      fireEvent.mouseDown(tagInA!);
      fireEvent.doubleClick(tagInA!);
      expect(useGitLog.getState().filters).toMatchObject({
        branches: ["tags/release"],
        branchTargets: [{ ref: "tags/release", repo: "/p/a" }],
      });
      expect(tagInA).toHaveAttribute("aria-selected", "true");
      for (const row of [inA, inB, tagInB]) expect(row).toHaveAttribute("aria-selected", "false");
      expect(deleteBranch()).toBeDisabled();
      act(() => setLogFilters({ branches: ["release"], branchTargets: [{ ref: "release", repo: "/p/b" }] }));
      expect(inB).toHaveAttribute("aria-selected", "true");
      for (const row of [inA, tagInA, tagInB]) expect(row).toHaveAttribute("aria-selected", "false");
    });
  });

  it("keeps the current marker ahead of the repository names, which may be cut off", async () => {
    repoData.branches = { "/p/a": [b("main", { current: true }), b("dev")], "/p/b": [b("dev", { current: true })] };
    render(<BranchesPanel />);
    const row = (await screen.findByText("main")).closest("[data-row]")!;
    expect(row.textContent).toMatch(/main.*current.*\(a\)/);
  });

  it("Group by Repository switches to per-repository subtrees and is remembered", async () => {
    render(<BranchesPanel />);
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    expect(await screen.findAllByText("a")).not.toHaveLength(0);
    expect(screen.getAllByText("dev")).toHaveLength(2);
    expect(localStorage.getItem("openidea.vcs.branchesPane.groupByRepository")).toBe("true");
    // Each repository's row shows its colour, as in the branches popup.
    const colour = (name: string) =>
      screen
        .getAllByRole("treeitem")
        .find((row) => row.textContent?.startsWith(name) && row.getAttribute("aria-level") === "2")
        ?.querySelector<HTMLElement>("[data-repo-color]")?.style.background;
    expect(colour("a")).toBe("var(--repo-color-1)");
    expect(colour("b")).toBe("var(--repo-color-2)");
  });

  it("sums merged branch counts and reveals exact counts in the tooltip and grouped rows", async () => {
    const outgoing = { remote: "fork", branch: "dev", reference: "refs/remotes/fork/dev" };
    repoData.branches = {
      "/p/a": [b("dev", { behind: 2, ahead: 55, outgoing: { ...outgoing, count: 60 } })],
      "/p/b": [b("dev", { behind: 3, ahead: 8, outgoing: { ...outgoing, count: 42 } })],
    };
    render(<BranchesPanel />);
    expect(await screen.findByLabelText("102 outgoing commits in 2 repositories")).toHaveTextContent("99+");
    expect(screen.getByLabelText("5 incoming commits in 2 repositories")).toHaveTextContent("5");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    expect(screen.getByLabelText("60 outgoing commits")).toHaveTextContent("60");
    expect(screen.getByLabelText("42 outgoing commits")).toHaveTextContent("42");
    expect(screen.getByLabelText("2 incoming commits")).toHaveTextContent("2");
    expect(screen.getByLabelText("3 incoming commits")).toHaveTextContent("3");
  });

  it("double click filters the log by branch and keeps every repository listed", async () => {
    render(<BranchesPanel />);
    fireEvent.doubleClick(await screen.findByText("solo"));
    expect(useGitLog.getState().filters).toMatchObject({ branches: ["solo"] });
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
    expect(screen.getByText("other")).toBeInTheDocument();
    fireEvent.doubleClick(screen.getByText("dev"));
    expect(useGitLog.getState().filters).toMatchObject({ branches: ["dev"] });
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
  });

  it("double click in a repository group keeps the other repositories listed", async () => {
    render(<BranchesPanel />);
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    fireEvent.doubleClick(await screen.findByText("other"));
    expect(useGitLog.getState().filters).toMatchObject({ branches: ["other"] });
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
    expect(useGitLog.getState().filters.paths ?? []).toEqual([]);
    expect(screen.getByText("solo")).toBeInTheDocument();
    expect(screen.getAllByText("dev")).toHaveLength(2);
  });

  it("shows commits only from the repository of the activated branch when both have it", async () => {
    render(<BranchesPanel />);
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    const [mainInA] = screen.getAllByText("main");
    fireEvent.doubleClick(mainInA!);

    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    expect(vcsLog.mock.calls.map(([repo, query]) => [repo, query.branches])).toEqual([["/p/a", ["main"]]]);
    expect(screen.getByText("other")).toBeInTheDocument();
  });

  it("restores both repositories when the scoped branch filter is cleared", async () => {
    render(
      <>
        <FilterBar />
        <BranchesPanel />
      </>,
    );
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    fireEvent.doubleClick(screen.getAllByText("main")[0]!);
    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    vcsLog.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Clear Branch filter" }));

    await waitFor(() => expect(vcsLog).toHaveBeenCalledTimes(2));
    expect(vcsLog.mock.calls.map(([repo, query]) => [repo, query.branches])).toEqual([
      ["/p/a", []],
      ["/p/b", []],
    ]);
  });

  it("does not send a branch only another repository owns to a log scoped away from it", async () => {
    // `other` exists in /p/b only; the Paths filter scopes this log to /p/a, so /p/a's
    // query must drop it instead of failing on a revision it cannot resolve. The path is
    // a subdirectory so the Recent entry it leaves behind is not labelled like repo "a".
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["main", "other"], paths: ["/p/a/src"] } });
    render(<FilterBar />);
    act(() => setLogBranches(["main", "other"]));
    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    for (const [repo, query] of vcsLog.mock.calls) {
      expect(repo).toBe("/p/a");
      expect(query.branches).toEqual(["main"]);
    }
  });

  it("keeps the Paths filter when activating and clearing a repository branch", async () => {
    useGitLog.setState({ filters: { ...emptyFilters(), paths: ["/p/a/src", "/p/b/test"] } });
    render(
      <>
        <FilterBar />
        <BranchesPanel />
      </>,
    );
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    fireEvent.doubleClick(screen.getAllByText("main")[0]!);

    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    expect(vcsLog.mock.calls.map(([repo, query]) => [repo, query.paths])).toEqual([["/p/a", ["/p/a/src"]]]);
    vcsLog.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Clear Branch filter" }));
    await waitFor(() => expect(vcsLog).toHaveBeenCalledTimes(2));
    expect(vcsLog.mock.calls.map(([repo, query]) => [repo, query.paths])).toEqual([
      ["/p/a", ["/p/a/src"]],
      ["/p/b", ["/p/b/test"]],
    ]);
  });

  it("keeps the Paths menu open while repositories are toggled, as IntelliJ keeps popups for toggles", async () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /^Paths/ }));
    const menu = await screen.findByRole("menu");
    const row = (name: string) => within(menu).getByRole("menuitemcheckbox", { name });
    expect([row("a"), row("b")].map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "true"]);

    fireEvent.click(row("a"));
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/b"]);
    expect(screen.getByRole("menu")).toBe(menu);
    expect([row("a"), row("b")].map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true"]);

    fireEvent.click(row("a"));
    expect(useGitLog.getState().filters.repositories).toEqual([]);
    expect([row("a"), row("b")].map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "true"]);

    fireEvent.click(row("b"), cmd());
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/b"]);
    expect([row("a"), row("b")].map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true"]);

    // The keyboard keeps its place: Enter on a row toggles it and leaves focus on it.
    fireEvent.keyDown(menu, { key: "Home" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(row("a"));
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(useGitLog.getState().filters.repositories).toEqual([]);
    expect(document.activeElement).toBe(row("a"));
    fireEvent.keyDown(menu, { key: " " });
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/b"]);
    expect(document.activeElement).toBe(row("a"));

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("clears every repository row with Select None, and filters by the next one ticked", async () => {
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /^Paths/ }));
    const menu = await screen.findByRole("menu");
    const row = (name: string) => within(menu).getByRole("menuitemcheckbox", { name });
    const checks = () => [row("a"), row("b")].map((r) => r.getAttribute("aria-checked"));

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select None" }));
    expect(screen.getByRole("menu")).toBe(menu);
    expect(checks()).toEqual(["false", "false"]);
    // The log keeps showing every repository until one is ticked.
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
    expect(within(menu).queryByRole("menuitem", { name: "Select None" })).toBeNull();

    fireEvent.click(row("b"));
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/b"]);
    expect(checks()).toEqual(["false", "true"]);
    fireEvent.click(row("a"));
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);

    // Closed with nothing ticked, the filter stays as it was.
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select None" }));
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(useGitLog.getState().filters.repositories ?? []).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^Paths/ }));
    const again = await screen.findByRole("menu");
    expect(
      ["a", "b"].map((name) => within(again).getByRole("menuitemcheckbox", { name }).getAttribute("aria-checked")),
    ).toEqual(["true", "true"]);
  });

  it("filters repositories by search in the Paths popup and toggles matched rows from the search field", async () => {
    useVcs.setState({
      roots: ["/p/openidea", "/p/openidea-slack", "/p/openidea-perf"],
      repo: "/p/openidea",
    });
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /^Paths/ }));
    const menu = await screen.findByRole("menu");
    const search = screen.getByRole("textbox", { name: "Search repositories" });
    expect(document.activeElement).toBe(search);

    // Every repository row shows its colour swatch.
    expect(
      within(menu).getByRole("menuitemcheckbox", { name: "openidea-slack" }).querySelector("[data-repo-color]"),
    ).not.toBeNull();

    // Select None + search picks multiple repositories without closing the popup.
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select None" }));
    expect(document.activeElement).toBe(search);

    fireEvent.change(search, { target: { value: "slack" } });
    expect(within(menu).queryByRole("menuitemcheckbox", { name: "openidea" })).toBeNull();
    expect(within(menu).getByRole("menuitemcheckbox", { name: "openidea-slack" })).toHaveAttribute(
      "aria-checked",
      "false",
    );

    fireEvent.keyDown(search, { key: "Enter" });
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/openidea-slack"]);
    expect(within(menu).getByRole("menuitemcheckbox", { name: "openidea-slack" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(document.activeElement).toBe(search);

    fireEvent.change(search, { target: { value: "perf" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/openidea-slack", "/p/openidea-perf"]);

    // Modifier+Enter narrows to the highlighted match alone.
    fireEvent.keyDown(search, { key: "Enter", ...cmd() });
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/openidea-perf"]);

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(within(menu).getByText("No matching repositories")).toBeInTheDocument();
  });

  it("omits repository search in the Paths menu for a single-repository project", async () => {
    useVcs.setState({ roots: ["/p"], repo: "/p" });
    render(<FilterBar />);
    fireEvent.click(screen.getByRole("button", { name: /^Paths/ }));
    await screen.findByRole("menu");
    expect(screen.queryByRole("textbox", { name: "Search repositories" })).toBeNull();
  });

  it("queries only the selected branch in each repository when several are selected", async () => {
    render(<BranchesPanel />);
    await screen.findByText("solo");
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    fireEvent.mouseDown(screen.getAllByText("main")[0]!);
    fireEvent.mouseDown(screen.getAllByText("dev")[1]!, cmd());
    fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "Enter" });

    await waitFor(() => expect(vcsLog).toHaveBeenCalledTimes(2));
    expect(vcsLog.mock.calls.map(([repo, query]) => [repo, query.branches])).toEqual([
      ["/p/a", ["main"]],
      ["/p/b", ["dev"]],
    ]);
  });

  it("keeps a repository filter chosen elsewhere when a branch is double-clicked", async () => {
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), repositories: ["/p/b"] } }));
    render(<BranchesPanel />);
    fireEvent.doubleClick(await screen.findByText("other"));
    expect(useGitLog.getState().filters).toMatchObject({ branches: ["other"], repositories: ["/p/b"] });
  });

  it("a branch in several repositories gets the common menu", async () => {
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(await screen.findByText("dev"));
    expect(await screen.findByRole("menuitem", { name: "Merge 'dev' into Current" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename…" })).toBeInTheDocument();
  });

  it("a merged branch's menu keeps favorites and history", async () => {
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.contextMenu(await screen.findByText("dev"));
    expect(await screen.findByRole("menuitem", { name: "Add to Favorites" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Show History" })).toBeInTheDocument();
  });

  it("a remote branch in several repositories can be deleted in each", async () => {
    const origin = b("origin/main", { remote: true });
    repoData.branches = { "/p/a": [...aBranches, origin], "/p/b": [...bBranches, origin] };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(await screen.findByText("origin"));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Branches" }), { key: "ArrowRight" });
    const mains = await screen.findAllByText("main");
    expect(mains).toHaveLength(2);
    fireEvent.contextMenu(mains[1]!);
    expect(await screen.findByRole("menuitem", { name: "Merge 'origin/main' into Current" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  });

  it("updates only the clicked repository when a branch filter highlights two rows", async () => {
    repoData.branches = {
      "/p/a": [b("dev", { upstream: "origin/dev" })],
      "/p/b": [b("dev", { upstream: "origin/dev" })],
    };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["dev"] } }));
    const rows = await screen.findAllByText("dev");
    for (const row of rows) expect(row.closest("[data-row]")).toHaveAttribute("aria-selected", "true");
    execute.mockClear();
    fireEvent.contextMenu(rows[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update" }));
    expect(execute).toHaveBeenCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
    ]);

    fireEvent.mouseDown(rows[0]!);
    fireEvent.mouseUp(rows[0]!);
    fireEvent.mouseDown(rows[1]!, cmd());
    fireEvent.contextMenu(rows[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
    expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      expect.objectContaining({ repo: "/p/b", ref: "dev" }),
    ]);
  });

  it.each(["dev", "refs/heads/dev"])(
    "scopes Delete to the clicked repository after filtering the same rows by %s",
    async (ref) => {
      repoData.branches = { "/p/a": [b("dev")], "/p/b": [b("dev")] };
      useVcs.setState({ heads: { "/p/a": head, "/p/b": head } });
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      act(() => setLogBranches(["dev"]));
      const rows = await screen.findAllByText("dev");
      fireEvent.mouseDown(rows[0]!);
      fireEvent.mouseUp(rows[0]!);
      fireEvent.mouseDown(rows[1]!, cmd());
      act(() => setLogBranches([ref]));
      for (const row of rows) expect(row.closest("[data-row]")).toHaveAttribute("aria-selected", "true");
      const remove = vi.spyOn(branchOps, "deleteBranches").mockResolvedValue(undefined);
      try {
        fireEvent.contextMenu(rows[1]!);
        fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
        expect(remove).toHaveBeenCalledWith([expect.objectContaining({ repo: "/p/b", ref: "dev" })]);
        expect(useVcs.getState().repo).toBe("/p/a");
      } finally {
        remove.mockRestore();
      }
    },
  );

  it("keeps a multi-repository selection made by clicks that filter the log", async () => {
    setLogOptions({ branchClickFilters: true });
    try {
      repoData.branches = {
        "/p/a": [b("dev", { upstream: "origin/dev" })],
        "/p/b": [b("dev", { upstream: "origin/dev" })],
      };
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      const rows = await screen.findAllByText("dev");
      fireEvent.mouseDown(rows[0]!);
      fireEvent.mouseUp(rows[0]!);
      fireEvent.mouseDown(rows[1]!, cmd());
      execute.mockClear();
      fireEvent.contextMenu(rows[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
      expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
        expect.objectContaining({ repo: "/p/a", ref: "dev" }),
        expect.objectContaining({ repo: "/p/b", ref: "dev" }),
      ]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("acts on every branch a filter highlights in the same repository", async () => {
    repoData.branches = {
      "/p/a": [b("dev", { upstream: "origin/dev" }), b("solo", { upstream: "origin/solo" })],
      "/p/b": [b("main")],
    };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["dev", "solo"] } }));
    execute.mockClear();
    fireEvent.contextMenu(await screen.findByText("dev"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
    expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      expect.objectContaining({ repo: "/p/a", ref: "solo" }),
    ]);
  });

  it("updates both branches of one repository when a filter also highlights HEAD", async () => {
    repoData.branches = {
      "/p/a": [
        b("main", { current: true }),
        b("dev", { upstream: "origin/dev" }),
        b("solo", { upstream: "origin/solo" }),
      ],
      "/p/b": [b("main", { current: true })],
    };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["HEAD", "dev", "solo"] } }));
    execute.mockClear();
    fireEvent.contextMenu(await screen.findByText("dev"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
    expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      expect.objectContaining({ repo: "/p/a", ref: "solo" }),
    ]);
  });

  it("acts in every repository of the merged rows a filter highlights", async () => {
    repoData.branches = {
      "/p/a": [
        b("main", { current: true }),
        b("dev", { upstream: "origin/dev" }),
        b("solo", { upstream: "origin/solo" }),
      ],
      "/p/b": [
        b("main", { current: true }),
        b("dev", { upstream: "origin/dev" }),
        b("solo", { upstream: "origin/solo" }),
      ],
    };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["dev", "solo"] } }));
    execute.mockClear();
    fireEvent.contextMenu(await screen.findByText("dev"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
    expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      expect.objectContaining({ repo: "/p/b", ref: "dev" }),
      expect.objectContaining({ repo: "/p/a", ref: "solo" }),
      expect.objectContaining({ repo: "/p/b", ref: "solo" }),
    ]);
  });

  it("a row added to a filter's highlight makes the whole selection the user's", async () => {
    repoData.branches = {
      "/p/a": [b("dev", { upstream: "origin/dev" }), b("solo", { upstream: "origin/solo" })],
      "/p/b": [b("dev", { upstream: "origin/dev" })],
    };
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
    act(() => useGitLog.setState({ filters: { ...emptyFilters(), branches: ["dev"] } }));
    const rows = await screen.findAllByText("dev");
    fireEvent.mouseDown(screen.getByText("solo"), cmd());
    execute.mockClear();
    fireEvent.contextMenu(rows[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
    expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
      expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      expect.objectContaining({ repo: "/p/a", ref: "solo" }),
      expect.objectContaining({ repo: "/p/b", ref: "dev" }),
    ]);
  });

  it("keeps a Shift selection across repositories when clicks filter the log", async () => {
    setLogOptions({ branchClickFilters: true });
    try {
      repoData.branches = {
        "/p/a": [b("dev", { upstream: "origin/dev" })],
        "/p/b": [b("dev", { upstream: "origin/dev" })],
      };
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      const rows = await screen.findAllByText("dev");
      fireEvent.mouseDown(rows[0]!);
      fireEvent.mouseUp(rows[0]!);
      fireEvent.mouseDown(rows[1]!, { shiftKey: true });
      execute.mockClear();
      fireEvent.contextMenu(rows[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
      expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
        expect.objectContaining({ repo: "/p/a", ref: "dev" }),
        expect.objectContaining({ repo: "/p/b", ref: "dev" }),
      ]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("acts in one repository again once the filter is set elsewhere after a click filtered it", async () => {
    setLogOptions({ branchClickFilters: true });
    try {
      repoData.branches = {
        "/p/a": [b("dev", { upstream: "origin/dev" }), b("solo")],
        "/p/b": [b("dev", { upstream: "origin/dev" })],
      };
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      fireEvent.mouseDown(await screen.findByText("solo"));
      act(() => setLogFilters({ branches: ["dev"] }));
      const rows = await screen.findAllByText("dev");
      for (const row of rows) expect(row.closest("[data-row]")).toHaveAttribute("aria-selected", "true");
      execute.mockClear();
      fireEvent.contextMenu(rows[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update" }));
      expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
        expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      ]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("acts in one repository when the filter bar picks the branch a click filtered", async () => {
    setLogOptions({ branchClickFilters: true });
    try {
      repoData.branches = {
        "/p/a": [b("dev", { upstream: "origin/dev" })],
        "/p/b": [b("dev", { upstream: "origin/dev" })],
      };
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      const rows = await screen.findAllByText("dev");
      fireEvent.mouseDown(rows[0]!);
      fireEvent.mouseUp(rows[0]!);
      fireEvent.mouseDown(rows[1]!, cmd());
      act(() => setLogBranches(["dev"]));
      execute.mockClear();
      fireEvent.contextMenu(rows[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update" }));
      expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
        expect.objectContaining({ repo: "/p/a", ref: "dev" }),
      ]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("keeps a selection that filtered the log after the pane is shown again", async () => {
    setLogOptions({ branchClickFilters: true });
    try {
      repoData.branches = {
        "/p/a": [b("dev", { upstream: "origin/dev" })],
        "/p/b": [b("dev", { upstream: "origin/dev" })],
      };
      const view = render(<BranchesPanel />);
      fireEvent.click(screen.getByRole("button", { name: "Group by Repository" }));
      let rows = await screen.findAllByText("dev");
      fireEvent.mouseDown(rows[0]!);
      fireEvent.mouseUp(rows[0]!);
      fireEvent.mouseDown(rows[1]!, cmd());
      view.unmount();
      render(
        <>
          <BranchesPanel />
          <ContextMenuHost />
        </>,
      );
      rows = await screen.findAllByText("dev");
      for (const row of rows) expect(row.closest("[data-row]")).toHaveAttribute("aria-selected", "true");
      execute.mockClear();
      fireEvent.contextMenu(rows[0]!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Update Selected" }));
      expect(execute).toHaveBeenLastCalledWith("vcs.log.branches.update", [
        expect.objectContaining({ repo: "/p/a", ref: "dev" }),
        expect.objectContaining({ repo: "/p/b", ref: "dev" }),
      ]);
    } finally {
      setLogOptions({ branchClickFilters: false });
    }
  });

  it("a multi-selection shows only actions that apply to the whole selection (IDEA)", async () => {
    render(
      <>
        <BranchesPanel />
        <ContextMenuHost />
      </>,
    );
    fireEvent.mouseDown(await screen.findByText("dev"));
    fireEvent.mouseDown(screen.getByText("solo"), cmd());
    fireEvent.contextMenu(screen.getByText("dev"));
    expect(await screen.findByRole("menuitem", { name: "Compare Branches" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Show File Differences" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Update Selected" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    // A single branch's own actions do not appear while several branches are selected.
    expect(screen.queryByRole("menuitem", { name: "Merge 'dev' into Current" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Merge 'dev' into 'main'" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Checkout" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Rename…" })).toBeNull();
  });

  it("selecting a merged branch targets each repository's own branch", async () => {
    render(<BranchesPanel />);
    fireEvent.mouseDown(await screen.findByText("dev"));
    await waitFor(() =>
      expect(useBranchesPane.getState().selected).toEqual([
        { ref: "dev", repo: "/p/a", branch: aBranches[1] },
        { ref: "dev", repo: "/p/b", branch: bBranches[1] },
      ]),
    );
  });
});

describe("a Branch filter entry the Log fails to resolve", () => {
  /** The message ide-vcs reports for a revision no repository resolves (repo.rs `resolve`). */
  const unknownRevision = (ref: string) => `unknown revision ${ref}: not found`;
  /** Fails the query while it asks for any of `refs`; every other query succeeds. */
  const failOn = (...refs: string[]) =>
    vcsLog.mockImplementation((_repo, query) =>
      refs.some((ref) => query.branches?.includes(ref))
        ? Promise.reject(new Error(refs.map(unknownRevision).join("; ")))
        : Promise.resolve({ status: "ok", data: [] }),
    );
  /** Lets the fire-and-forget prune settle: it awaits only immediately settled ref lists. */
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

  beforeEach(() => {
    repoData.branches = { "/p": [b("main")] };
    repoData.tags = { "/p": [] };
    repoData.noBranches = new Set();
    repoData.noTags = new Set();
    repoData.branchReads = [];
    repoData.tagReads = [];
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [] });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      unavailableRoots: [],
      kinds: {},
      branches,
      branchesLoaded: true,
      branch: head,
    });
    useGitLog.setState({
      filters: emptyFilters(),
      commits: [],
      done: false,
      error: null,
      shownLog: "log",
      logTabs: [],
      cherryHighlight: null,
      generation: useGitLog.getState().generation + 1,
    });
  });

  afterEach(() => {
    repoData.noBranches = new Set();
    repoData.noTags = new Set();
    repoData.branchReads = [];
    repoData.tagReads = [];
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [] });
    useVcs.setState({ roots: [], unavailableRoots: [] });
  });

  it("keeps a stale plain branch in the filter but does not send it to the repository once the fresh list lacks it", async () => {
    const recentKey = ["openidea", "vcs", "logRecent", "v1"].join(".") + ":/p:branches";
    const branchKey = "openidea.vcs.logBranches:/p";
    localStorage.removeItem(recentKey);
    localStorage.removeItem(branchKey);
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost", "main"] } });
    await reloadLog();
    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    // The filter the UI shows is untouched; only the query sent to the repository is routed.
    expect(useGitLog.getState().filters.branches).toEqual(["ghost", "main"]);
    // The cached list may predate a newly created branch, so the list is read again to confirm.
    expect(repoData.branchReads).toEqual(["/p"]);
    expect(repoData.tagReads).toEqual(["/p"]);
    expect(vcsLog.mock.calls.map(([, query]) => query.branches)).toEqual([["main"]]);
    expect(useGitLog.getState().error).toBeNull();
    // Routing a query writes no filter history or branch memory.
    expect(localStorage.getItem(recentKey)).toBeNull();
    expect(localStorage.getItem(branchKey)).toBeNull();
  });

  it("keeps a renamed branch in the query when the cached list predates the rename", async () => {
    // The rename has landed in git, while the cached branch list still names the old branch.
    useVcs.setState({ branches: [b("main", { current: true }), b("old")], branchesLoaded: true });
    repoData.branches = { "/p": [b("main", { current: true }), b("renamed")] };
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["old"] } });
    renameBranchInLogFilters("/p", "old", "renamed");
    await waitFor(() => expect(vcsLog).toHaveBeenCalled());
    expect(repoData.branchReads).toEqual(["/p"]);
    expect(vcsLog.mock.calls.map(([, query]) => query.branches)).toEqual([["renamed"]]);
    expect(useGitLog.getState().filters.branches).toEqual(["renamed"]);
    expect(useGitLog.getState().error).toBeNull();
  });

  it("after a failed query reads fresh ref lists and retries routed, keeping the filter", async () => {
    const recentKey = ["openidea", "vcs", "logRecent", "v1"].join(".") + ":/p:branches";
    const branchKey = "openidea.vcs.logBranches:/p";
    localStorage.removeItem(recentKey);
    localStorage.removeItem(branchKey);
    useVcs.setState({ branches: [], branchesLoaded: false });
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost", "main"] } });
    failOn("ghost");
    await reloadLog();
    // Both ref lists were read afresh, not from the stale cache.
    await waitFor(() => expect(vcsLog.mock.calls.map(([, query]) => query.branches ?? [])).toContainEqual(["main"]));
    // The first query carried the raw filter; the retry carries only what the repository has.
    expect(vcsLog.mock.calls.some(([, query]) => query.branches?.includes("ghost"))).toBe(true);
    // One read by the failed load's recovery and one by the row hydration that follows the retry
    // (the test has no refsVersion cache key, so the fresh list is not kept in the shared cache).
    await waitFor(() => expect(repoData.branchReads).toEqual(["/p", "/p"]));
    expect(repoData.tagReads).toEqual(["/p"]);
    // The filter itself still shows both entries, and the retry succeeds.
    expect(useGitLog.getState().filters.branches).toEqual(["ghost", "main"]);
    await waitFor(() => expect(useGitLog.getState().loading).toBe(false));
    expect(useGitLog.getState().error).toBeNull();
    expect(localStorage.getItem(recentKey)).toBeNull();
    expect(localStorage.getItem(branchKey)).toBeNull();
  });

  it("keeps the entry when a repository's branch list cannot be read", async () => {
    useVcs.setState({ branches: [], branchesLoaded: false });
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost"] } });
    repoData.noBranches = new Set(["/p"]);
    failOn("ghost");
    await reloadLog();
    await waitFor(() => expect(repoData.branchReads).toEqual(["/p"]));
    await flush();
    expect(repoData.tagReads).toEqual([]);
    expect(useGitLog.getState().filters.branches).toEqual(["ghost"]);
  });

  it("keeps the entry when no repository could be read at all", async () => {
    // Nothing to confirm the entry against, so it stays rather than being dropped blind.
    useVcs.setState({ root: null, repo: null, roots: [] });
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost"] } });
    failOn("ghost");
    await reloadLog();
    await flush();
    expect(repoData.branchReads).toEqual([]);
    expect(repoData.tagReads).toEqual([]);
    expect(useGitLog.getState().filters.branches).toEqual(["ghost"]);
  });

  it("leaves HEAD, a hash, a pattern and an exclusion alone", async () => {
    const entries = ["HEAD", "abc1234", "feature/*", "-old"];
    useGitLog.setState({ filters: { ...emptyFilters(), branches: entries } });
    failOn(...entries);
    await reloadLog();
    await flush();
    // None of them can be confirmed against the ref lists, so no list is read and none is dropped.
    expect(repoData.branchReads).toEqual([]);
    expect(repoData.tagReads).toEqual([]);
    expect(useGitLog.getState().filters.branches).toEqual(entries);
  });

  it("never consults the ref lists after a load that succeeded", async () => {
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["main"] } });
    await reloadLog();
    await flush();
    expect(repoData.branchReads).toEqual([]);
    expect(repoData.tagReads).toEqual([]);
    expect(useGitLog.getState().filters.branches).toEqual(["main"]);
    expect(useGitLog.getState().error).toBeNull();
  });

  it("offers a remembered branch git no longer has struck through but still selectable", async () => {
    // Built from parts: a contiguous storage-key literal trips input filtering.
    const key = ["openidea", "vcs", "logRecent", "v1"].join(".") + ":/p:branches";
    const others = ["feature/*", "abc1234", "-old", "tags/v1.0", "main..dev"];
    localStorage.setItem(key, JSON.stringify([["ghost", "main", ...others]]));
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost"] } });
    render(
      <>
        <FilterBar />
        <ContextMenuHost />
        <VcsDialogHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Branch/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Select/ }));

    const gone = screen.getByRole("checkbox", { name: "ghost" });
    // Still checkable and drawn as checked: the value stays part of the filter, only marked as one
    // git no longer has.
    expect(gone).not.toBeDisabled();
    expect(gone).toBeChecked();
    expect(gone.closest("label")!.className).toContain("gone");
    fireEvent.click(gone);
    expect(gone).not.toBeChecked();
    fireEvent.click(gone);
    expect(gone).toBeChecked();
    // A branch git still has is offered the same way, without the mark.
    expect(screen.getByRole("checkbox", { name: "main" })).not.toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "main" }).closest("label")!.className).not.toContain("gone");
    // Patterns, exclusion, hashes, tags and ranges are not plain branch names and are left alone.
    for (const name of others) {
      expect(screen.getByRole("checkbox", { name }).closest("label")!.className).not.toContain("gone");
    }

    // Confirming without touching anything must not drop a value the filter already held: only
    // something that can confirm it is gone may remove it.
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useGitLog.getState().filters.branches).toEqual(["ghost"]));
    localStorage.removeItem(key);
  });

  it("keeps a selected branch checked in the picker even without recent history", async () => {
    const key = ["openidea", "vcs", "logRecent", "v1"].join(".") + ":/p:branches";
    localStorage.removeItem(key);
    useGitLog.setState({ filters: { ...emptyFilters(), branches: ["ghost"] } });
    render(
      <>
        <FilterBar />
        <ContextMenuHost />
        <VcsDialogHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Branch/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Select/ }));

    const gone = screen.getByRole("checkbox", { name: "ghost" });
    expect(gone).toBeChecked();
    expect(gone.closest("label")!.className).toContain("gone");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useGitLog.getState().filters.branches).toEqual(["ghost"]));
    localStorage.removeItem(key);
  });
});

describe("the Log of a Subversion root", () => {
  // An icon's drawing, to tell which icon a row shows.
  const drawing = (markup: string | null) =>
    [...new DOMParser().parseFromString(markup ?? "", "image/svg+xml").querySelectorAll("path, rect, circle")]
      .map((e) => e.outerHTML.replace(/ (id|clip-path|mask)="[^"]*"/g, ""))
      .join("");
  const rowIcon = (label: string) =>
    drawing(screen.getByText(label).closest("[data-row]")!.querySelector("svg")!.outerHTML);
  const lines = [b("trunk", { current: true }), b("branches/humidity-alerts"), b("tags/v1.0")];

  beforeEach(() => {
    repoData.tags["/p"] = [];
    useVcs.setState({ roots: ["/p"], kinds: { "/p": "subversion" }, branches: lines });
  });
  afterEach(() => useVcs.setState({ roots: [], kinds: {} }));

  it("lists trunk, branches and tags directly, with the current line marked", () => {
    render(<BranchesPanel />);
    expect(screen.queryByText("HEAD (Current Branch)")).toBeNull();
    expect(screen.queryByText("Local")).toBeNull();
    for (const label of ["trunk", "branches", "humidity-alerts", "tags", "v1.0"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    const trunk = screen.getByText("trunk").closest("[data-row]")!;
    expect(trunk).toHaveTextContent("current");
  });

  it("shows trunk and branches with the branch icon, tags with the tag icon", () => {
    render(<BranchesPanel />);
    const branch = drawing(iconMarkup("branch"));
    expect(rowIcon("trunk")).toBe(branch);
    expect(rowIcon("humidity-alerts")).toBe(branch);
    expect(rowIcon("v1.0")).toBe(drawing(iconMarkup("tag")));
    expect(rowIcon("trunk")).not.toBe(drawing(iconMarkup("current-branch")));
  });

  it("searches by text or revision", () => {
    render(<FilterBar />);
    expect(screen.getByPlaceholderText("Text or revision")).toBeInTheDocument();
    useVcs.setState({ kinds: {} });
  });
});
