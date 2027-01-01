import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage?: (e: unknown) => void;
  },
}));

import * as ipc from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  maybeEditorService,
  provideEditorService,
  provideToolWindowService,
  type EditorInput,
  type EditorService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { setCurrentRepository } from "./api/client";
import type { GHPullRequestShort, GHRepository, GHUser } from "./api/types";
import { clearList, loadMore, reloadList, useGhPrList } from "./data/list";
import * as local from "./data/local";
import { useGhRepository } from "./data/repository";
import { ListPanel } from "./list/ListPanel";
import { activate, runs } from "./runtime";
import { openCreateTab, openPullRequestTab, resetTabs, useGhTabs } from "./toolwindow/store";
import { timelineInput } from "./toolwindow/timelineInput";
import { GithubDialogHost } from "./ui/dialogs";

const me: GHUser = { __typename: "User", id: "U1", login: "me", url: "", avatarUrl: "", name: null };
const repository: GHRepository = {
  id: "R1",
  owner: { __typename: "User", id: "O1", login: "org" },
  nameWithOwner: "org/app",
  viewerPermission: "WRITE",
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: true,
  defaultBranchRef: { name: "main" },
  isFork: false,
  url: "https://github.com/org/app",
  sshUrl: "",
};
const nodes = <T,>(n: T[]) => ({ nodes: n });
const pr = (number: number): GHPullRequestShort => ({
  id: `PR${number}`,
  url: `https://github.com/org/app/pull/${number}`,
  number,
  title: `Pull request ${number}`,
  state: "OPEN",
  isDraft: false,
  author: me,
  createdAt: "2020-01-02T10:00:00Z",
  updatedAt: "2020-01-02T10:00:00Z",
  isReadByViewer: true,
  assignees: nodes([]),
  labels: nodes([]),
  reviewRequests: nodes([]),
  reviewThreads: nodes([]),
  reviews: nodes([]),
  reactions: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } as never,
  mergeable: "MERGEABLE",
  viewerCanUpdate: false,
  viewerCanReact: false,
  viewerDidAuthor: false,
});

const connect = (name: string) =>
  useGhRepository.setState({
    availability: { kind: "ready", repo: {} as never, login: "me" },
    remotes: [],
    connection: { coordinates: { owner: "org", name }, repository, currentUser: me, root: null, remotes: [] },
  });

/** The numbers the search returns for a query. */
type Respond = (query: string) => Promise<number[]>;

describe("the pull request an action without an argument applies to", () => {
  const checkout = vi.fn();
  const openInput = vi.fn();
  const editor = maybeEditorService();
  let respond: Respond;
  let activeInput: EditorInput | null = null;
  let dispose = () => {};

  beforeEach(() => {
    localStorage.clear();
    checkout.mockReset().mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(ipc.commands, "ghPrCheckout").mockImplementation(async (_root, _request, number) => checkout(number));
    respond = async (query) => (query.includes("unmatched") ? [] : query.includes("other") ? [8] : [7, 8]);
    vi.spyOn(ipc.commands, "ghApi").mockImplementation(async (_repo, req) => {
      const { variables } = JSON.parse(req.body!) as { variables: { query?: string } };
      const rows = await respond(variables.query ?? "");
      const pageInfo = { startCursor: null, endCursor: "next", hasNextPage: true, hasPreviousPage: false };
      return { status: "ok", data: JSON.stringify({ data: { search: { pageInfo, nodes: rows.map(pr) } } }) } as never;
    });
    provideToolWindowService({ show: vi.fn() } as unknown as ToolWindowService);
    activeInput = null;
    openInput.mockReset().mockResolvedValue(undefined);
    provideEditorService({ activeInput: () => activeInput, openInput } as unknown as EditorService);
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    setCurrentRepository({ owner: "org", name: "app", id: "R1" });
    connect("app");
    dispose = activate();
  });
  afterEach(async () => {
    await cancelPrompt();
    dispose();
    vi.restoreAllMocks();
    provideEditorService(editor);
    clearList();
    useGhPrList.setState({ search: {} });
    useGhRepository.setState({ connection: null, availability: null, remotes: [] });
    setCurrentRepository(null);
    resetTabs();
  });

  /** Open dialogs outlive the component: the next test would show them again. */
  const cancelPrompt = async () => {
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await act(async () => fireEvent.click(cancel));
  };
  /** The list with #7 selected. */
  const selectRow = async () => {
    await act(async () => {
      render(
        <>
          <ListPanel />
          <GithubDialogHost />
        </>,
      );
    });
    await act(async () => fireEvent.mouseDown(screen.getByText("Pull request 7")));
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Pull request 7");
  };
  const filter = async (text: string) => {
    const field = screen.getByRole("textbox", { name: "Search pull requests" });
    fireEvent.change(field, { target: { value: text } });
    await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
  };
  const run = async (id: string, arg?: unknown) => {
    await act(async () => {
      void Promise.resolve(runs[id]!({ arg, ctx: {} })).catch(() => undefined);
    });
  };

  it.each<[string, () => Promise<unknown>]>([
    ["a filter matches nothing", () => filter("unmatched")],
    ["a filter matches other rows", () => filter("other")],
    [
      "the rows of a new filter load",
      () => {
        respond = () => new Promise(() => {});
        return filter("other");
      },
    ],
    [
      "a refresh drops the row",
      () => {
        respond = async () => [8];
        return act(() => reloadList());
      },
    ],
    [
      "a load error replaces the rows",
      () => {
        respond = () => Promise.reject(new Error("HTTP 502"));
        return act(() => loadMore());
      },
    ],
    ["the New Pull Request tab is active", async () => act(() => openCreateTab())],
    ["another repository is connected", () => act(async () => connect("other"))],
  ])("asks which pull request to check out when %s", async (_name, hide) => {
    await selectRow();
    await hide();
    await run("github.checkoutPullRequest");
    expect(checkout).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Pull request number" })).toBeInTheDocument();
  });

  it("applies to the selected row while a refresh runs and once clearing the filter shows it again", async () => {
    await selectRow();
    const answer = respond;
    respond = () => new Promise(() => {});
    act(() => void reloadList());
    await run("github.checkoutPullRequest");
    expect(checkout).toHaveBeenCalledExactlyOnceWith(7);

    respond = answer;
    await filter("unmatched");
    await act(async () => fireEvent.click(screen.getByText("Clear filters")));
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Pull request 7");
    await run("github.checkoutPullRequest");
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(checkout).toHaveBeenLastCalledWith(7);
  });

  it("prefers a number, the active timeline and the active tab to the list", async () => {
    await selectRow();
    await filter("unmatched");
    await run("github.pullRequest.checkoutBranch", 8);
    act(() => openPullRequestTab(9));
    await run("github.checkoutPullRequest");
    activeInput = timelineInput({ owner: "org", name: "app" }, 12);
    await run("github.checkoutPullRequest");
    expect(checkout.mock.calls).toEqual([[8], [9], [12]]);
  });

  it.each([
    "github.pullRequest.show",
    "github.pullRequest.showTimeline",
    "github.pullRequest.refresh",
    "github.pullRequest.openInBrowser",
    "github.pullRequest.copyUrl",
    "github.pullRequest.checkoutBranch",
    "github.pullRequest.openInWorktree",
    "github.pullRequest.deleteMergedBranch",
    "github.pullRequest.submitReview",
  ])("leaves a hidden row alone in %s", async (id) => {
    await selectRow();
    await filter("unmatched");
    const api = vi.mocked(ipc.commands.ghApi);
    api.mockClear();
    await run(id);
    expect(useGhTabs.getState().tabs).toEqual([]);
    for (const effect of [api, checkout, openInput]) expect(effect).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["a filter hides the selected row", () => filter("unmatched")],
    ["the New Pull Request tab is active", async () => act(() => openCreateTab())],
  ])("opens the repository on GitHub when %s", async (_name, hide) => {
    const browse = vi.spyOn(local, "openInBrowser").mockResolvedValue(undefined);
    await selectRow();
    await hide();
    await run("github.openInBrowser");
    expect(browse).toHaveBeenCalledExactlyOnceWith("https://github.com/org/app");
  });
});
