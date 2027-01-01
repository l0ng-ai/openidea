import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";

const mocks = vi.hoisted(() => ({
  pullRequestDiff: vi.fn(),
  commitDiff: vi.fn(),
  openDiff: vi.fn(),
  diffWindow: vi.fn(),
}));
vi.mock("./data/local", async (original) => ({
  ...(await original<typeof import("./data/local")>()),
  openPullRequestFileDiff: mocks.pullRequestDiff,
}));
vi.mock("./details/flow", async (original) => ({
  ...(await original<typeof import("./details/flow")>()),
  openCommitFileDiff: mocks.commitDiff,
}));
vi.mock("@/features/vcs/diffInput", async (original) => ({
  ...(await original<typeof import("@/features/vcs/diffInput")>()),
  openDiff: mocks.openDiff,
}));
vi.mock("@/features/vcs/DiffWindow", () => ({ showDiffWindow: mocks.diffWindow }));

import { registerVcsActions } from "@/features/vcs/actions";
import { registerCompareActions } from "@/features/vcs/compare";
import { chainNeighbour, diffInput, type DiffData } from "@/features/vcs/diffInput";
import { initialTabsState, openTab } from "@/editor/core/model/tabs";
import { useVcs } from "@/features/vcs/store";
import type { Commit } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import type { GHCommitFile, GHPullRequest } from "./api/types";
import { clearPullRequests, setPullRequestData } from "./data/pullRequest";
import { useGhRepository, type GHConnection } from "./data/repository";
import { ChangesPanel } from "./create/ChangesPanel";
import { useCreatePr, type CreateChange } from "./create/store";
import { ChangesTree } from "./details/ChangesTree";

const ctrlD = { key: "d", code: "KeyD", ctrlKey: true };
const original = useKeymap.getState().overrides;
const cleanups: (() => void)[] = [];

const bind = (action: "vcs.showDiff" | "vcs.showDiffInNewWindow") =>
  useKeymap.setState({
    overrides: { ...original, "vcs.showDiff": [], "vcs.showDiffInNewWindow": [], [action]: ["Ctrl+D"] },
  });

/** Presses Ctrl+D with the focus on the changes tree, after selecting `name` when given. */
function press(name?: string) {
  if (name) fireEvent.mouseDown(screen.getByText(name), { button: 0 });
  const tree = screen.getByRole("tree", { name: "Changes" });
  tree.focus();
  fireEvent.keyDown(tree, ctrlD);
}

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: { root: "/p", name: "p" } as never });
  useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p" });
  setContext("vcsAvailable", true);
  cleanups.push(registerVcsActions(), installKeyboardDispatcher());
  bind("vcs.showDiff");
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  cleanup();
  setContext("vcsAvailable", false);
  useKeymap.setState({ overrides: original });
  useProject.setState({ project: null });
  useVcs.setState({ available: false, root: null, roots: [], repo: null });
});

describe("Show Diff in a pull request's changes", () => {
  const file = (filename: string): GHCommitFile => ({
    sha: "s",
    filename,
    status: "modified",
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: null,
    previousFilename: null,
  });
  const files = [file("src/a.ts"), file("src/b.ts")];
  // The chain (F7) follows the tree's order.
  const chain = { order: ["src/a.ts", "src/b.ts"], preview: true };
  const show = (commitSha: string | null) =>
    render(
      <ChangesTree
        number={7}
        files={files}
        commitSha={commitSha}
        viewedState={undefined}
        threads={[]}
        checkedOut={false}
      />,
    );

  it("opens the pull request's diff of the selected file", async () => {
    show(null);
    press("b.ts");
    await waitFor(() => expect(mocks.pullRequestDiff).toHaveBeenCalledWith(7, "src/b.ts", chain));
  });

  it("reuses the first diff tab when stepping to the next file", async () => {
    const local = await vi.importActual<typeof import("./data/local")>("./data/local");
    mocks.pullRequestDiff.mockImplementationOnce(local.openPullRequestFileDiff);
    mockWindows("main");
    mockIPC(() => ({ root: "/p", base: "base", head: "head", files: [] }));
    useGhRepository.setState({ connection: { root: "/p", coordinates: { owner: "o", name: "r" } } as GHConnection });
    setPullRequestData(7, "details", () => ({ number: 7, baseRefName: "main", headRefName: "topic" }) as GHPullRequest);
    setPullRequestData(7, "changes", () => [...files].reverse());
    setContext("projectOpen", true);
    cleanups.push(registerCompareActions(), () => {
      clearMocks();
      clearPullRequests();
      local.clearDiffCache();
      useGhRepository.setState({ connection: null });
      setContext("projectOpen", false);
    });
    show(null);
    press("a.ts");
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledOnce());
    const [data, options] = mocks.openDiff.mock.calls[0]!;
    const empty = initialTabsState();
    const first = openTab(empty, empty.activePane, diffInput(data), options).state;
    const next = diffInput(chainNeighbour(data, 1)!);
    const { state } = openTab(first, first.activePane, next, { preview: true });
    expect(state.panes[state.activePane]!.tabs.map((tab) => tab.input.path)).toEqual(["/p/src/b.ts"]);
  });

  it("opens the selected file's diff in the chosen commit", async () => {
    show("c0ffee");
    press("a.ts");
    await waitFor(() => expect(mocks.commitDiff).toHaveBeenCalledWith(7, "c0ffee", files[0]));
  });

  it("opens the first file of a selected directory", async () => {
    show(null);
    press("src");
    await waitFor(() => expect(mocks.pullRequestDiff).toHaveBeenCalledWith(7, "src/a.ts", chain));
  });

  it("opens the first file when nothing is selected", async () => {
    show(null);
    press();
    await waitFor(() => expect(mocks.pullRequestDiff).toHaveBeenCalledWith(7, "src/a.ts", chain));
  });

  it("opens the same diff from Show Diff in New Window", async () => {
    bind("vcs.showDiffInNewWindow");
    show(null);
    press("b.ts");
    await waitFor(() =>
      expect(mocks.pullRequestDiff).toHaveBeenCalledWith(7, "src/b.ts", { ...chain, preview: false }),
    );
  });
});

describe("Show Diff in a new pull request's changes", () => {
  const change = (path: string): CreateChange => ({
    path,
    oldPath: null,
    kind: "modified",
    diff: { path: `/p/${path}` } as DiffData,
  });

  beforeEach(() => {
    useCreatePr.setState({
      commits: { state: "ok", value: [{ id: "c1", summary: "one" } as unknown as Commit] },
      selectedCommit: null,
      changes: { state: "ok", value: [change("src/a.ts"), change("src/b.ts")] },
    });
  });
  afterEach(() => useCreatePr.setState({ commits: null, selectedCommit: null, changes: null }));

  it("opens the selected file's diff with the other files in its chain", async () => {
    render(<ChangesPanel />);
    press("b.ts");
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledOnce());
    const data = mocks.openDiff.mock.calls[0]![0] as DiffData;
    expect(data.path).toBe("/p/src/b.ts");
    expect(mocks.openDiff.mock.calls[0]![1]).toEqual({ preview: true });
    expect(data.chain?.map((d) => d.path)).toEqual(["/p/src/a.ts", "/p/src/b.ts"]);
  });

  it("opens the first file of a selected directory, and when nothing is selected", async () => {
    render(<ChangesPanel />);
    press();
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledOnce());
    press("src");
    await waitFor(() => expect(mocks.openDiff).toHaveBeenCalledTimes(2));
    expect(mocks.openDiff.mock.calls.map(([data]) => (data as DiffData).path)).toEqual(["/p/src/a.ts", "/p/src/a.ts"]);
  });

  it("hands the same diff to Show Diff in New Window", async () => {
    bind("vcs.showDiffInNewWindow");
    render(<ChangesPanel />);
    press("b.ts");
    await waitFor(() => expect(mocks.diffWindow).toHaveBeenCalledOnce());
    expect(mocks.diffWindow.mock.calls[0]![0]).toMatchObject({ path: "/p/src/b.ts" });
  });
});
