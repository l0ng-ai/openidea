import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<void>>(),
  choices: vi.fn(),
}));

vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: mocks.refresh,
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsRemotes: () => ok([{ name: "origin", url: "/remotes/origin" }]),
      vcsBranchInfo: () => ok({ head: "feature", headCommit: "c1", upstream: null, operation: null }),
      vcsBranches: () => ok([]),
      vcsLog: () => ok([]),
      vcsHasHook: () => ok(false),
      cancelRequest: () => ok(null),
      vcsPushTargetChoices: (_repo: string | null, _request: number, branch: string | null) => {
        mocks.choices(branch);
        return ok({ destinations: [], branch, destination: null });
      },
    },
  };
});

import { VcsDialogHost } from "../dialogs";
import { showPushDialog } from "../remoteUi";
import { useVcs } from "../store";

const branch = (head: string) => ({ head, headCommit: "c1", upstream: null, ahead: 0, behind: 0, operation: null });

/** A refresh that finishes when the test says so, then shows `head` as the current branch. */
function slowRefresh(head = "feature") {
  let finish!: () => void;
  mocks.refresh.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          useVcs.setState({ branch: branch(head) });
          resolve();
        };
      }),
  );
  return () => act(async () => finish());
}

const dialogs = () => screen.queryAllByRole("dialog");

beforeEach(() => {
  mocks.refresh.mockReset().mockResolvedValue(undefined);
  mocks.choices.mockReset();
  useVcs.setState({ root: "/p", roots: ["/p"], repo: "/p", branch: branch("feature"), branches: [] });
});

afterEach(() => {
  for (const cancel of screen.queryAllByRole("button", { name: "Cancel" })) fireEvent.click(cancel);
});

it("opens the dialog before a slow refresh finishes", async () => {
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());

  expect(dialogs()).toHaveLength(1);
  expect(screen.getByText("Push Commits")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Push" })).toBeDisabled();
  expect(mocks.choices).not.toHaveBeenCalled();
  await finish();
  await waitFor(() => expect(mocks.choices).toHaveBeenCalled());
});

it("opens one dialog when Push is invoked again while it is loading or open", async () => {
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => {
    void showPushDialog();
    void showPushDialog();
    void showPushDialog({ branch: "other" });
  });
  expect(dialogs()).toHaveLength(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);

  await finish();
  await waitFor(() => expect(mocks.choices).toHaveBeenCalled());
  await act(() => showPushDialog());
  expect(dialogs()).toHaveLength(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.choices).not.toHaveBeenCalledWith("other");
});

it("reads the branch the refresh found, not the one before it", async () => {
  useVcs.setState({ branch: branch("stale") });
  const finish = slowRefresh("feature");
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  await finish();

  await waitFor(() => expect(mocks.choices).toHaveBeenCalledWith("feature"));
  expect(mocks.choices).not.toHaveBeenCalledWith("stale");
});

it("opens a new dialog after the previous one is closed", async () => {
  render(<VcsDialogHost />);
  await act(() => showPushDialog());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(dialogs()).toHaveLength(0);

  await act(() => showPushDialog());
  expect(dialogs()).toHaveLength(1);
  expect(mocks.refresh).toHaveBeenCalledTimes(2);
});

it("closes the loading dialog when Cancel is clicked before the refresh finishes", async () => {
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(dialogs()).toHaveLength(0);
  await finish();
  expect(dialogs()).toHaveLength(0);
  expect(mocks.choices).not.toHaveBeenCalled();
});
