import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<void>>(),
  log: vi.fn<() => unknown[]>(),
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
      vcsBranchInfo: () =>
        ok({
          head: "feature",
          headCommit: "c1",
          upstream: null,
          operation: null,
        }),
      vcsBranches: () => ok([]),
      vcsLog: () => ok(mocks.log()),
      vcsCommitsChanges: () => ok([]),
      vcsCommitFiles: () => ok([]),
      vcsHasHook: () => ok(false),
      cancelRequest: () => ok(null),
      vcsPushTargetChoices: (_repo: string | null, _request: number, branch: string | null) =>
        ok({ destinations: [], branch, destination: null }),
    },
  };
});

import { VcsDialogHost } from "../dialogs";
import { showPushDialog } from "../remoteUi";
import { useVcs } from "../store";

const SINGLE_KEY = "openidea.vcs.pushDialogSize";
const MULTI_KEY = "openidea.vcs.multiPushDialogSize";

const branch = (head: string) => ({ head, headCommit: "c1", upstream: null, ahead: 0, behind: 0, operation: null });
const commit = (id: string) => ({
  id,
  shortId: id,
  parents: ["c0"],
  summary: `Work ${id}`,
  message: `Work ${id}`,
  author: "me",
  email: "me@example.com",
  timeMs: 0,
  refs: [],
});

/** A refresh that finishes when the test says so. */
function slowRefresh() {
  let finish!: () => void;
  mocks.refresh.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
  return () => act(async () => finish());
}

const size = () => {
  const style = screen.getByRole("dialog").style;
  return { w: style.width, h: style.height };
};

beforeEach(() => {
  localStorage.removeItem(SINGLE_KEY);
  localStorage.removeItem(MULTI_KEY);
  mocks.refresh.mockReset().mockResolvedValue(undefined);
  mocks.log.mockReset().mockReturnValue([commit("c2"), commit("c1")]);
  useVcs.setState({ root: "/p", roots: ["/p"], repo: "/p", branch: branch("feature"), branches: [] });
});

afterEach(() => {
  for (const cancel of screen.queryAllByRole("button", { name: "Cancel" })) fireEvent.click(cancel);
});

it("keeps one size from the loading spinner to the loaded commits", async () => {
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  const loading = size();
  expect(loading).toEqual({ w: "800px", h: "500px" });

  await finish();
  await waitFor(() => expect(screen.getByText("Work c2")).toBeInTheDocument());
  expect(size()).toEqual(loading);
});

it("does not narrow the dialog when there is nothing to push", async () => {
  mocks.log.mockReturnValue([]);
  render(<VcsDialogHost />);
  await act(() => showPushDialog());
  await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Push"));
  expect(size()).toEqual({ w: "800px", h: "500px" });
});

it("opens every stage at the size the dialog was last resized to", async () => {
  localStorage.setItem(SINGLE_KEY, JSON.stringify({ w: 900, h: 600 }));
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  expect(size()).toEqual({ w: "900px", h: "600px" });

  await finish();
  await waitFor(() => expect(screen.getByText("Work c2")).toBeInTheDocument());
  expect(size()).toEqual({ w: "900px", h: "600px" });
});

it("remembers the multi-repository dialog's size apart from the single one", async () => {
  localStorage.setItem(SINGLE_KEY, JSON.stringify({ w: 900, h: 600 }));
  useVcs.setState({ roots: ["/p", "/q"] });
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  expect(size()).toEqual({ w: "1000px", h: "500px" });

  await finish();
  await waitFor(() => expect(screen.getByRole("button", { name: "Push" })).toBeInTheDocument());
  expect(size()).toEqual({ w: "1000px", h: "500px" });
});

it("ignores a malformed remembered size", async () => {
  localStorage.setItem(SINGLE_KEY, "{not json");
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  expect(size()).toEqual({ w: "800px", h: "500px" });
  localStorage.setItem(SINGLE_KEY, JSON.stringify({ w: "wide", h: 600 }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  act(() => void showPushDialog());
  expect(size()).toEqual({ w: "800px", h: "500px" });
});

it("keeps a size the loading dialog was resized to once the commits load, and next time", async () => {
  const finish = slowRefresh();
  render(<VcsDialogHost />);
  act(() => void showPushDialog());
  fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), { button: 0, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(window, { buttons: 1, clientX: 900.4, clientY: 600.6 });
  fireEvent.pointerUp(window);
  expect(JSON.parse(localStorage.getItem(SINGLE_KEY)!)).toEqual({ w: 900, h: 601 });
  expect(localStorage.getItem(MULTI_KEY)).toBeNull();

  await finish();
  await waitFor(() => expect(screen.getByText("Work c2")).toBeInTheDocument());
  expect(size()).toEqual({ w: "900px", h: "601px" });

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  mocks.refresh.mockReset().mockResolvedValue(undefined);
  await act(() => showPushDialog());
  expect(size()).toEqual({ w: "900px", h: "601px" });
});

it("opens no smaller than the minimum size, and at the default for an empty or negative one", () => {
  render(<VcsDialogHost />);
  localStorage.setItem(SINGLE_KEY, JSON.stringify({ w: 100, h: 50 }));
  act(() => void showPushDialog());
  expect(size()).toEqual({ w: "420px", h: "340px" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  for (const saved of [
    { w: 0, h: 600 },
    { w: 900, h: -5 },
  ]) {
    localStorage.setItem(SINGLE_KEY, JSON.stringify(saved));
    act(() => void showPushDialog());
    expect(size()).toEqual({ w: "800px", h: "500px" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  }
});
