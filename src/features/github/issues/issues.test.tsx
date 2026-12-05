import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as actions from "@/platform/actions";
import { maybeEditorService, provideEditorService, type EditorService } from "@/workbench/contributions";
import * as client from "../api/client";
import type { GHRepository, GHUser } from "../api/types";
import { resetConnection, useGhRepository } from "../data/repository";
import * as api from "./api";
import { IssueEditor } from "./IssueEditor";
import { IssuesToolWindow } from "./IssuesToolWindow";
import { hasClosingReference, issueBranchName, issueForBranch, issueInput, rememberIssueBranch } from "./input";

const repo = { owner: "acme", name: "app", host: "code.example" };
const row = { title: "Fix editor focus", number: 7, state: "OPEN" as const };
const input = issueInput("code.example/acme/app", row);

function connectRepo() {
  useGhRepository.setState({
    availability: {
      kind: "ready",
      login: "me",
      repo: {
        nameWithOwner: "acme/app",
        url: "https://code.example/acme/app",
        defaultBranch: "main",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerPermission: "READ",
      },
    },
    connection: {
      coordinates: repo,
      root: "/one",
      repository: { viewerPermission: "READ", url: "https://code.example/acme/app" } as GHRepository,
      currentUser: { login: "me" } as GHUser,
      remotes: [],
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetConnection();
  localStorage.clear();
});

it("keeps issue editors and branch associations scoped to the repository and checkout", () => {
  const checkout = { ...repo, root: "/one" };
  rememberIssueBranch(checkout, "custom-name", 7);
  expect(issueForBranch(checkout, "custom-name")).toBe(7);
  expect(issueForBranch({ owner: "ACME", name: "App", host: "CODE.EXAMPLE", root: "/one" }, "custom-name")).toBe(7);
  expect(issueForBranch({ ...checkout, root: "/two" }, "custom-name")).toBeNull();
  expect(issueForBranch({ ...checkout, host: "github.com" }, "custom-name")).toBeNull();
  expect(input.key).not.toBe(issueInput("github.com/acme/app", row).key);
  expect(input.key).toBe(issueInput("code.example/acme/app", { ...row, title: "Renamed" }).key);
});

it("sanitizes issue titles into valid git branch names", () => {
  expect(issueBranchName({ number: 7, title: "Fix .. @{ ~ ^ : ? * [ \\ / foo.lock", state: "OPEN" })).toBe(
    "issue-7-fix-foo-lock",
  );
  expect(issueBranchName({ number: 8, title: "   !!! 🚀🔥   ", state: "OPEN" })).toBe("issue-8");
  expect(issueBranchName({ number: 9, title: "Re\u0301sume\u0301 cafe\u0301", state: "OPEN" })).toBe(
    "issue-9-résumé-café",
  );
  const astral = "\u{1D400}".repeat(60);
  const name = issueBranchName({ number: 10, title: astral, state: "OPEN" });
  expect(name).toBe(`issue-10-${"\u{1D400}".repeat(48)}`);
});

it("detects closing references regardless of line endings, casing, or keyword", () => {
  expect(hasClosingReference("Closes #7", 7)).toBe(true);
  expect(hasClosingReference("Summary\r\nCloses #7\r\nMore", 7)).toBe(true);
  expect(hasClosingReference("fixes #7.", 7)).toBe(true);
  expect(hasClosingReference("(Resolves: #7)", 7)).toBe(true);
  expect(hasClosingReference("Closes #70", 7)).toBe(false);
  expect(hasClosingReference("See #7", 7)).toBe(false);
  expect(hasClosingReference("Encloses #7", 7)).toBe(false);
});

it("omits assignee filter when browsing all issues and passes IssueFilters when filtering by assignee", async () => {
  const gql = vi.spyOn(client, "graphql").mockResolvedValue({
    repository: {
      issues: {
        nodes: [row, null],
        pageInfo: { hasNextPage: true, endCursor: "c1" },
      },
    },
  });
  const all = await api.issueList(repo, "", "OPEN", null, null);
  expect(all).toEqual({ items: [row], next: "c1" });
  expect(gql).toHaveBeenCalledWith(
    expect.stringContaining("$filter:IssueFilters"),
    expect.objectContaining({ filter: null, states: ["OPEN"], cursor: null }),
  );

  await api.issueList(repo, "", "ALL", "me", "c1");
  expect(gql).toHaveBeenLastCalledWith(
    expect.stringContaining("filterBy:$filter"),
    expect.objectContaining({ filter: { assignee: "me" }, states: null, cursor: "c1" }),
  );
});

it("filters out pull requests on exact #number lookup and safely quotes search queries", async () => {
  const gql = vi
    .spyOn(client, "graphql")
    .mockResolvedValueOnce({ repository: { issueOrPullRequest: { __typename: "PullRequest" } } })
    .mockResolvedValueOnce({
      search: {
        nodes: [null, {}, row],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    });
  expect(await api.issueList(repo, "#0", "OPEN", null, null)).toEqual({ items: [], next: null });
  expect(await api.issueList(repo, "#9999999999", "OPEN", null, null)).toEqual({ items: [], next: null });
  expect(gql).not.toHaveBeenCalled();

  expect(await api.issueList(repo, "#12", "OPEN", null, null)).toEqual({ items: [], next: null });
  expect(await api.issueList(repo, 'foo "is:pr"', "CLOSED", "me", null)).toEqual({ items: [row], next: null });
  expect(gql).toHaveBeenLastCalledWith(expect.any(String), {
    query: 'repo:acme/app is:issue in:title sort:updated-desc is:closed assignee:me "foo \\"is:pr\\""',
    cursor: null,
  });
});

it("keeps a failed comment draft and shows the confirmed comment after retry", async () => {
  connectRepo();
  const issue = {
    ...row,
    id: "issue-id",
    body: "Reproduction steps",
    locked: false,
    createdAt: "2026-08-01T00:00:00Z",
    author: null,
    url: "https://code.example/acme/app/issues/7",
    labels: { nodes: [] },
    assignees: { nodes: [] },
    comments: {
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    },
  };
  vi.spyOn(api, "issueDetails").mockResolvedValue({ items: [issue], next: null });
  const post = vi
    .spyOn(api, "postIssueComment")
    .mockRejectedValueOnce(new Error("Network unavailable"))
    .mockResolvedValueOnce({ id: "comment", body: "Confirmed locally", author: null, createdAt: issue.createdAt });
  const { container } = render(<IssueEditor input={input} />);
  const submit = await screen.findByRole("button", { name: "Comment" });
  const field = container.querySelector("textarea")!;
  fireEvent.change(field, { target: { value: "Confirmed locally" } });
  fireEvent.click(submit);
  await screen.findByText("Network unavailable");
  expect(field.value).toBe("Confirmed locally");
  fireEvent.click(submit);
  await waitFor(() => expect(field.value).toBe(""));
  expect(await screen.findByText("Confirmed locally")).toBeTruthy();
  expect(post.mock.calls).toEqual([
    ["issue-id", "Confirmed locally"],
    ["issue-id", "Confirmed locally"],
  ]);
});

it("passes issue metadata when clicking Create Branch in an IssueEditor", async () => {
  connectRepo();
  const issue = {
    ...row,
    title: "Updated issue title",
    id: "issue-id",
    body: "",
    locked: false,
    createdAt: "2026-08-01T00:00:00Z",
    author: null,
    url: "https://code.example/acme/app/issues/7",
    labels: { nodes: [] },
    assignees: { nodes: [] },
    comments: {
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    },
  };
  vi.spyOn(api, "issueDetails").mockResolvedValue({ items: [issue], next: null });
  const exec = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  render(<IssueEditor input={input} />);
  const button = await screen.findByRole("button", { name: "Create Branch…" });
  fireEvent.click(button);
  expect(exec).toHaveBeenCalledWith("github.issue.createBranch", {
    repository: "code.example/acme/app",
    number: 7,
    title: "Updated issue title",
    state: "OPEN",
  });
});

it("deduplicates paginated issues and keeps keyboard activation working after filtering", async () => {
  connectRepo();
  const openInput = vi.fn().mockResolvedValue(undefined);
  const previousEditor = maybeEditorService();
  provideEditorService({ openInput } as unknown as EditorService);
  try {
    const page1 = [
      { number: 10, title: "First issue", state: "OPEN" as const },
      { number: 9, title: "Second issue", state: "OPEN" as const },
      { number: 8, title: "Third issue", state: "OPEN" as const },
    ];
    const page2 = [
      { number: 8, title: "Third issue", state: "OPEN" as const },
      { number: 7, title: "Fourth issue", state: "OPEN" as const },
    ];
    vi.spyOn(api, "issueList").mockImplementation(async (_r, term, _state, _assigned, cursor) => {
      if (term === "#7") return { items: [row], next: null };
      if (cursor === "c1") return { items: page2, next: null };
      return { items: page1, next: "c1" };
    });

    render(<IssuesToolWindow />);
    const loadMore = await screen.findByRole("button", { name: "Load more" });
    fireEvent.click(loadMore);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load more" })).toBeNull());

    // Move selection down to the last item (index 3, #7) — requires 3 ArrowDowns if index 0 is active
    // and #8 was deduplicated rather than appended twice.
    const listbox = screen.getByRole("listbox", { name: "GitHub Issues" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(openInput).toHaveBeenLastCalledWith(
      issueInput("code.example/acme/app", { number: 7, title: "Fourth issue", state: "OPEN" }),
      { focus: true },
    );

    // Filter down to a single item (#7): active index must clamp back to 0 so Enter still works.
    const search = screen.getByRole("textbox", { name: "Search issues" });
    fireEvent.change(search, { target: { value: "#7" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(api.issueList).toHaveBeenCalledWith(repo, "#7", "OPEN", null, null));

    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(openInput).toHaveBeenLastCalledWith(issueInput("code.example/acme/app", row), { focus: true });
  } finally {
    provideEditorService(previousEditor);
  }
});

it("ignores stale responses when changing filters mid-fetch", async () => {
  connectRepo();
  let resolveFirst!: (v: { items: api.IssueRow[]; next: string | null }) => void;
  const first = new Promise<{ items: api.IssueRow[]; next: string | null }>((r) => {
    resolveFirst = r;
  });
  vi.spyOn(api, "issueList").mockImplementation((_r, _term, _state, assigned) => {
    if (assigned === "me")
      return Promise.resolve({ items: [{ number: 42, title: "Mine", state: "OPEN" }], next: null });
    return first;
  });

  render(<IssuesToolWindow />);
  const mineBtn = await screen.findByRole("button", { name: "Assigned to me" });
  fireEvent.click(mineBtn);
  await waitFor(() => expect(api.issueList).toHaveBeenCalledWith(repo, "", "OPEN", "me", null));

  // Resolve the stale unfiltered request after the filtered request already completed.
  resolveFirst({ items: [{ number: 1, title: "Stale issue", state: "OPEN" }], next: null });
  await Promise.resolve();

  const openInput = vi.fn().mockResolvedValue(undefined);
  const previousEditor = maybeEditorService();
  provideEditorService({ openInput } as unknown as EditorService);
  try {
    const listbox = screen.getByRole("listbox", { name: "GitHub Issues" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(openInput).toHaveBeenCalledWith(
      issueInput("code.example/acme/app", { number: 42, title: "Mine", state: "OPEN" }),
      { focus: true },
    );
  } finally {
    provideEditorService(previousEditor);
  }
});
