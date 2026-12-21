import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewSummary } from "@/bindings";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { deferred } from "@/test/deferred";
import {
  installReview,
  openReview,
  refreshReview,
  requestReview,
  reviewCount,
  reviewStorageKey,
  useReviews,
} from "../reviewStore";
import { refreshPathsNow, useVcs } from "../store";

vi.mock(import("@/platform/ipc"), async (original) => ({ ...(await original()), isTauri: () => true }));

const project = { name: "Inventory", root: "/dev", trusted: false, isGit: true, settings: {} };
function summary(total: number): ReviewSummary {
  return {
    total,
    head: "tip",
    branch: "feature",
    base: "dev",
    mergeBase: "base",
    reason: null,
    endpoints: { from: "base", to: null },
    files: null,
  };
}
const count = () => reviewCount(useReviews.getState());
let stop: () => void;
beforeEach(() => {
  localStorage.clear();
  vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
  useProject.setState({ project });
  useVcs.setState({ roots: ["/dev/app", "/dev/svn"], kinds: { "/dev/app": "git", "/dev/svn": "subversion" } });
});
afterEach(() => {
  stop();
  useVcs.setState(useVcs.getInitialState(), true);
  useProject.setState({ project: null });
  useRemote.setState({ session: null });
  vi.restoreAllMocks();
});

it("shares a promoted file list with the counter and ignores a retired count, even in restricted mode", async () => {
  const delayed = deferred<Awaited<ReturnType<typeof commands.vcsReviewSummary>>>();
  const read = vi
    .spyOn(commands, "vcsReviewSummary")
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValue({ status: "ok", data: { ...summary(2), files: [] } });
  stop = installReview();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith("/dev/app", { kind: "all", base: null }, "count", expect.any(Number));
  const close = openReview();
  expect(commands.cancelRequest).toHaveBeenCalledWith(read.mock.calls[0]![3]);
  await vi.waitFor(() => expect(count()).toBe(2));
  delayed.resolve({ status: "ok", data: summary(100) });
  await delayed.promise;
  close();
  expect(count()).toBe(2);
  expect(read).toHaveBeenCalledTimes(2);
});

it("shares the base when the same repository is opened alone and separates remote targets", async () => {
  const read = vi.spyOn(commands, "vcsReviewSummary").mockResolvedValue({ status: "ok", data: summary(1) });
  stop = installReview();
  refreshReview("/dev/app", "dev");
  useProject.setState({ project: { ...project, root: "/dev/app" } });
  expect(read).toHaveBeenLastCalledWith("/dev/app", { kind: "all", base: "dev" }, "count", expect.any(Number));
  useRemote.setState({
    session: {
      target: { kind: "ssh", config: "test-host" },
      host: "test-host",
      root: "/dev",
      os: "linux",
      commands: [],
    },
  });
  expect(read).toHaveBeenLastCalledWith("/dev/app", { kind: "all", base: null }, "count", expect.any(Number));
  await vi.waitFor(() => expect(count()).toBe(1));
});

it("follows another window's base without echoing the write or reverting on refresh", async () => {
  const read = vi.spyOn(commands, "vcsReviewSummary").mockResolvedValue({ status: "ok", data: summary(1) });
  stop = installReview();
  const key = reviewStorageKey("/dev/app", "Base");
  localStorage.setItem(key, "dev");
  const write = vi.spyOn(Storage.prototype, "setItem");
  window.dispatchEvent(new StorageEvent("storage", { key, newValue: "dev" }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  refreshReview("/dev/app");
  expect(read).toHaveBeenLastCalledWith("/dev/app", { kind: "all", base: "dev" }, "count", expect.any(Number));
  await vi.waitFor(() => expect(count()).toBe(1));
});

it("limits all review requests and runs selected files before more root summaries", async () => {
  const delayed = deferred<Awaited<ReturnType<typeof commands.vcsReviewSummary>>>();
  const read = vi.spyOn(commands, "vcsReviewSummary").mockReturnValue(delayed.promise);
  useVcs.setState({ roots: Array.from({ length: 50 }, (_, i) => "/dev/r" + i) });
  stop = installReview();
  const close = openReview();
  const selected = vi.fn(async () => read.mock.calls.length);
  const done = vi.fn();
  requestReview(selected, done, vi.fn());
  const started = read.mock.calls.length;
  delayed.resolve({ status: "ok", data: { ...summary(1), files: [] } });
  await vi.waitFor(() => expect(count()).toBe(50));
  close();
  expect(started).toBe(4);
  expect(done).toHaveBeenCalledWith(4);
});

it("removing a repository cancels its outstanding work", async () => {
  const delayed = deferred<Awaited<ReturnType<typeof commands.vcsReviewSummary>>>();
  const read = vi.spyOn(commands, "vcsReviewSummary").mockReturnValue(delayed.promise);
  stop = installReview();
  useVcs.setState({ roots: [] });
  expect(commands.cancelRequest).toHaveBeenCalledWith(read.mock.calls[0]![3]);
  delayed.resolve({ status: "ok", data: summary(100) });
  await delayed.promise;
  expect(useReviews.getState().roots).toEqual([]);
});

it("refreshes the closed counter for repeated edits to one file and drops the older reply", async () => {
  const path = "/dev/app/item.ts";
  const status = [{ path, relPath: "item.ts", staged: null, unstaged: "modified" as const, renamedFrom: null }];
  useVcs.setState({ roots: ["/dev/app", "/dev/web"], available: true, statusLoaded: true, status });
  vi.spyOn(commands, "vcsStatusPaths").mockResolvedValue({ status: "ok", data: status });
  const read = vi.spyOn(commands, "vcsReviewSummary").mockResolvedValue({ status: "ok", data: summary(1) });
  stop = installReview();
  await vi.waitFor(() => expect(count()).toBe(2));
  const delayed = deferred<Awaited<ReturnType<typeof commands.vcsReviewSummary>>>();
  read
    .mockClear()
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValue({ status: "ok", data: summary(0) });
  await refreshPathsNow([path]);
  await refreshPathsNow([path]);
  expect(read.mock.calls.map(([repo]) => repo)).toEqual(["/dev/app", "/dev/app"]);
  expect(commands.cancelRequest).toHaveBeenCalledWith(read.mock.calls[0]![3]);
  delayed.resolve({ status: "ok", data: summary(99) });
  await delayed.promise;
  await vi.waitFor(() => expect(count()).toBe(1));
});
