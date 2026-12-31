import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchInfo } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { deferred } from "@/test/deferred";
import { registerGitBranchAction } from "@/workbench/gitActions";

const ipc = vi.hoisted(() => ({ branchInfo: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsBranchInfo: ipc.branchInfo } };
});

const editor = vi.hoisted(() => ({
  path: null as string | null,
  listeners: new Set<() => void>(),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({
    activeInput: () => (editor.path ? { kind: "image", key: editor.path, path: editor.path } : null),
    onActiveInputChange: (fn: () => void) => {
      editor.listeners.add(fn);
      return () => editor.listeners.delete(fn);
    },
  }),
}));

import { iconMarkup } from "@/ui";
import { BranchWidget } from "../BranchWidget";
import { useBranchesPopup } from "../branchesPopupState";
import { BranchesPopupHost } from "../BranchesPopup";
import { showSyncCommitsForCurrent, useSyncCommits } from "../syncCommitsState";
import { useVcs } from "../store";

const primary = "/app";
const service = "/app/service";
const initial = useVcs.getState();
const main: BranchInfo = {
  head: "main",
  headCommit: "same-head",
  upstream: "origin/main",
  ahead: 3,
  behind: 1,
  operation: null,
};
const secondary: BranchInfo = {
  ...main,
  upstream: "upstream/main",
  ahead: 5,
  behind: 2,
  outgoing: { count: 2, remote: "fork", branch: "review", reference: "refs/remotes/fork/review" },
};
const result = (data: BranchInfo) => ({ status: "ok", data });
/** What an icon draws inside its `<svg>`. */
const drawingOf = (name: string) => {
  const box = document.createElement("div");
  box.innerHTML = iconMarkup(name) ?? "";
  return box.querySelector("svg")!.innerHTML;
};
const activateFile = (path: string | null) => {
  act(() => {
    editor.path = path;
    for (const notify of editor.listeners) notify();
  });
};

beforeEach(() => {
  ipc.branchInfo.mockReset().mockImplementation(async (repo: string) => result(repo === primary ? main : secondary));
  useVcs.setState({
    available: true,
    root: primary,
    roots: [primary, service],
    repo: primary,
    heads: { [primary]: main, [service]: secondary },
    branch: main,
    branchRoot: primary,
  });
});

afterEach(() => {
  useVcs.setState(initial);
  useBranchesPopup.setState({ open: false });
  useSyncCommits.setState({ source: null });
  editor.path = null;
});

it("opens a contributed popup command with the current Git repositories", async () => {
  const svn = "/app/wc";
  useVcs.setState({ roots: [primary, service, svn], kinds: { [svn]: "subversion" } });
  const id = "plugin.fixtures.compare-release";
  const title = "Compare with Release Fixture";
  const run = vi.fn();
  const disposeContribution = registerGitBranchAction("git.branches.popup", { id, title });
  let disposeAction = () => {};
  try {
    const { container } = render(
      <>
        <BranchWidget />
        <BranchesPopupHost />
      </>,
    );
    fireEvent.click(container.querySelector("[data-branches-widget]")!);
    expect(screen.queryByText(title)).not.toBeInTheDocument();
    act(() => {
      disposeAction = registerAction({ id, title, run });
    });
    fireEvent.click(await screen.findByText(title));
    await vi.waitFor(() =>
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({
          arg: { gitAction: { repositories: [primary, service], branch: null } },
        }),
      ),
    );
    expect(useBranchesPopup.getState().open).toBe(false);
  } finally {
    disposeContribution();
    disposeAction();
  }
});

it("leaves an unavailable Git plugin command disabled without dismissing the popup", async () => {
  const id = "plugin.fixtures.disabled";
  const title = "Unavailable Git Fixture";
  const run = vi.fn();
  const disposeAction = registerAction({ id, title, when: "false", run });
  const disposeContribution = registerGitBranchAction("git.branches.popup", { id, title });
  try {
    const { container } = render(
      <>
        <BranchWidget />
        <BranchesPopupHost />
      </>,
    );
    fireEvent.click(container.querySelector("[data-branches-widget]")!);
    const label = await screen.findByText(title);
    expect(label.closest('[aria-disabled="true"]')).toBeInTheDocument();
    fireEvent.click(label);
    expect(run).not.toHaveBeenCalled();
    expect(useBranchesPopup.getState().open).toBe(true);
  } finally {
    disposeContribution();
    disposeAction();
  }
});

describe("Git toolbar repository", () => {
  it("uses the active file's counts and ranges even if both repositories share HEAD", async () => {
    editor.path = `${service}/diagram.png`;
    render(<BranchWidget />);
    expect(await screen.findByLabelText("2 incoming commits")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("2 outgoing commits"));
    expect(useSyncCommits.getState().source).toMatchObject({
      repo: service,
      direction: "outgoing",
      branch: { upstream: "upstream/main", outgoing: { reference: "refs/remotes/fork/review", count: 2 } },
    });
    expect(useVcs.getState().repo).toBe(primary);

    activateFile(`${primary}/diagram.png`);
    expect(await screen.findByLabelText("3 outgoing commits")).toBeInTheDocument();
    expect(screen.queryByLabelText("2 incoming commits")).not.toBeInTheDocument();
    expect(ipc.branchInfo.mock.calls).toEqual([[service]]);
  });

  it("shows only the branch on the button and names the repository in the tooltip (#7288)", async () => {
    const feature = { ...secondary, head: "feature/a-very-long-branch" };
    ipc.branchInfo.mockImplementation(async (repo: string) => result(repo === primary ? main : feature));
    useVcs.setState({ heads: { [primary]: main, [service]: feature } });
    editor.path = `${service}/diagram.png`;
    const { container } = render(<BranchWidget />);
    const button = container.querySelector("[data-branches-widget]")!;
    await vi.waitFor(() => expect(button.textContent).toContain("feature/a-very-long-branch"));
    expect(button.textContent).not.toContain("service");
    expect(button.getAttribute("data-tooltip") ?? button.getAttribute("title") ?? "").toContain("Repository: service");
  });

  it("discards a previous repository's response and refreshes on ref changes with the same HEAD", async () => {
    useVcs.setState({ branchRoot: null });
    const reply = deferred<ReturnType<typeof result>>();
    ipc.branchInfo.mockReturnValueOnce(reply.promise);
    render(<BranchWidget />);
    activateFile(`${service}/diagram.png`);
    expect(await screen.findByLabelText("2 outgoing commits")).toBeInTheDocument();
    await act(async () => reply.resolve(result(main)));
    expect(screen.queryByLabelText("3 outgoing commits")).not.toBeInTheDocument();

    ipc.branchInfo.mockResolvedValueOnce(result({ ...secondary, behind: 4 }));
    act(() => emitLocalIdeEvent({ type: "vcsChanged", root: primary }));
    expect(await screen.findByLabelText("4 incoming commits")).toBeInTheDocument();
    expect(ipc.branchInfo.mock.calls).toEqual([[primary], [service], [service]]);
  });

  it("opens the same repository from the Show Incoming and Outgoing Commits action", async () => {
    editor.path = `${service}/diagram.png`;
    await showSyncCommitsForCurrent();
    expect(useSyncCommits.getState().source).toMatchObject({
      repo: service,
      branch: { upstream: "upstream/main", ahead: 5, behind: 2 },
    });
    expect(useVcs.getState().repo).toBe(primary);
  });
});

describe("a non-Git working copy", () => {
  it("shows its head label without commits, upstream or counts", async () => {
    const wc = "/svn";
    const trunk: BranchInfo = { head: "trunk", headCommit: null, upstream: null, ahead: 0, behind: 0, operation: null };
    ipc.branchInfo.mockReset().mockResolvedValue(result(trunk));
    useVcs.setState({
      root: wc,
      roots: [wc],
      repo: wc,
      kinds: { [wc]: "subversion" },
      heads: { [wc]: { head: "trunk", headCommit: null, shallow: false } },
      branch: trunk,
      branchRoot: wc,
    });
    const { container } = render(<BranchWidget />);
    expect(await screen.findByText("trunk")).toBeInTheDocument();
    // Subversion's icon (a central repository with two working copies) before the label.
    const icon = container.querySelector("[data-branches-widget] svg")!;
    expect(icon.innerHTML).toBe(drawingOf("subversion"));
    expect(screen.queryByText("No commits")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/incoming commits|outgoing commits/)).not.toBeInTheDocument();
  });
});
