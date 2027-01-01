import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { Balloons } from "@/workbench/Notifications";
import { clearNotifications, notificationServiceImpl } from "@/workbench/notificationStore";
import * as api from "../api/requests";
import type { GHPullRequestShort, GHRepository, GHUser } from "../api/types";
import { useGhRepository } from "../data/repository";
import { openPullRequest } from "../toolwindow/open";
import { openCreateTab, resetTabs, useGhTabs } from "../toolwindow/store";
import { createFromForm, useCreatePr } from "./store";

vi.mock("../api/requests");
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: vi.fn() }));
vi.mock("../toolwindow/open", () => ({ openPullRequest: vi.fn() }));
vi.mock("../reviewMode/state", () => ({ refreshCurrentBranchPullRequest: vi.fn() }));

const origin = { remote: "origin", owner: "sample", name: "inventory", url: "" };
const pr = { number: 7, url: "https://github.com/sample/inventory/pull/7" } as GHPullRequestShort;
const user: GHUser = { __typename: "User", login: "test-user-01", id: "U1", name: null, url: "", avatarUrl: "" };

function connect(name: string) {
  const coordinates = { ...origin, name };
  const repository = { id: name, nameWithOwner: `sample/${name}` } as GHRepository;
  useGhRepository.setState({
    connection: { coordinates, repository, root: null, currentUser: user, remotes: [origin] },
  });
}

beforeEach(() => {
  provideNotificationService(notificationServiceImpl);
  connect(origin.name);
  openCreateTab();
  useCreatePr.setState({
    ready: true,
    check: { state: "ok", value: { kind: "ok" } },
    direction: {
      baseRepo: origin,
      baseBranch: { remote: "origin", name: "main" },
      headRepo: origin,
      headBranch: { kind: "remote", remote: "origin", name: "export" },
    },
    reviewers: [{ ...user, login: "test-user-02", id: "U2" }],
    assignees: [user],
    labels: [{ id: "L1", name: "export", color: "108760", url: "" }],
  });
  vi.mocked(api.createPullRequest).mockResolvedValue(pr);
});

afterEach(() => {
  useProject.setState({ project: null });
  resetTabs();
  useGhRepository.setState({ connection: null });
  clearNotifications();
  vi.resetAllMocks();
});

it("opens the new pull request and shows only the updates that failed", async () => {
  vi.mocked(api.changeRequestedReviewers).mockRejectedValue(new Error("denied"));
  vi.mocked(api.replaceLabels).mockRejectedValue(new Error("denied"));
  await createFromForm(false);
  expect(openPullRequest).toHaveBeenCalledWith(7);
  expect(useGhTabs.getState().tabs).toEqual([]);
  expect(api.updateAssignees).toHaveBeenCalledWith(7, ["test-user-01"]);
  render(<Balloons />);
  const warning = screen.getByRole("status");
  expect(warning).toHaveTextContent("Pull request #7 created");
  expect(warning).toHaveTextContent("Couldn’t request a review from test-user-02.");
  expect(warning).toHaveTextContent("Couldn’t add the label “export”.");
  expect(warning).not.toHaveTextContent("test-user-01");
  fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
  expect(openExternalUrl).toHaveBeenCalledWith(pr.url);
  expect(api.createPullRequest).toHaveBeenCalledOnce();
});

it("names the missing assignee on a draft without reporting a failed refresh as a failed review request", async () => {
  vi.mocked(api.updateAssignees).mockRejectedValue(new Error("denied"));
  vi.mocked(api.findPullRequest).mockRejectedValue(new Error("offline"));
  await createFromForm(true);
  expect(openPullRequest).toHaveBeenCalledWith(7);
  render(<Balloons />);
  const warning = screen.getByRole("status");
  expect(warning).toHaveTextContent("Couldn’t assign test-user-01.");
  expect(warning).not.toHaveTextContent("test-user-02");
  expect(warning).not.toHaveTextContent("export");
});

it("keeps skipped fields in the original project when the connected repository changes", async () => {
  useProject.setState({ project: { name: "Inventory", root: "/inventory" } as ProjectInfo });
  vi.mocked(api.createPullRequest).mockImplementation(async () => {
    resetTabs();
    connect("other");
    openCreateTab();
    return pr;
  });
  await createFromForm(false);
  expect(api.changeRequestedReviewers).not.toHaveBeenCalled();
  expect(api.updateAssignees).not.toHaveBeenCalled();
  expect(api.replaceLabels).not.toHaveBeenCalled();
  expect(openPullRequest).not.toHaveBeenCalled();
  expect(useGhTabs.getState().active).toBe("create");
  render(<Balloons />);
  const warning = screen.getByRole("status");
  expect(warning).toHaveTextContent("sample/inventory");
  expect(warning).toHaveTextContent("The connected repository changed");
  expect(warning).toHaveTextContent("test-user-02");
  expect(warning).toHaveTextContent("test-user-01");
  expect(warning).toHaveTextContent("export");
  fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
  expect(openExternalUrl).toHaveBeenCalledWith(pr.url);
});

it("keeps the new project free of warnings from a previous project", async () => {
  useProject.setState({ project: { name: "Inventory", root: "/inventory" } as ProjectInfo });
  vi.mocked(api.createPullRequest).mockImplementation(async () => {
    resetTabs();
    useProject.setState({ project: { name: "Warehouse", root: "/warehouse" } as ProjectInfo });
    connect("other");
    return pr;
  });
  await createFromForm(false);
  render(<Balloons />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(openPullRequest).not.toHaveBeenCalled();
  expect(api.changeRequestedReviewers).not.toHaveBeenCalled();
  expect(api.updateAssignees).not.toHaveBeenCalled();
  expect(api.replaceLabels).not.toHaveBeenCalled();
});
