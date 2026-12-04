import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { GHRepository, GHUser } from "../api/types";
import { resetConnection, useGhRepository } from "../data/repository";
import * as api from "./api";
import { IssueEditor } from "./IssueEditor";
import { issueForBranch, issueInput, rememberIssueBranch } from "./input";

const repo = { owner: "acme", name: "app", host: "code.example" };
const row = { title: "Fix editor focus", number: 7, state: "OPEN" as const };
const input = issueInput("code.example/acme/app", row);

afterEach(() => {
  vi.restoreAllMocks();
  resetConnection();
});

it("keeps issue editors and branch associations scoped to the repository and checkout", () => {
  const checkout = { ...repo, root: "/one" };
  rememberIssueBranch(checkout, "custom-name", 7);
  expect(issueForBranch(checkout, "custom-name")).toBe(7);
  expect(issueForBranch({ ...checkout, root: "/two" }, "custom-name")).toBeNull();
  expect(issueForBranch({ ...checkout, host: "github.com" }, "custom-name")).toBeNull();
  expect(input.key).not.toBe(issueInput("github.com/acme/app", row).key);
  expect(input.key).toBe(issueInput("code.example/acme/app", { ...row, title: "Renamed" }).key);
});

it("keeps a failed comment draft and shows the confirmed comment after retry", async () => {
  useGhRepository.setState({
    connection: {
      coordinates: repo,
      root: "/one",
      repository: { viewerPermission: "READ" } as GHRepository,
      currentUser: { login: "me" } as GHUser,
      remotes: [],
    },
  });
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
