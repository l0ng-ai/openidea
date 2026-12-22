import { act, renderHook, waitFor } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import { reviewEntries, useReviewDetails } from "../reviewFiles";
import { useReviewProgress } from "../reviewProgress";
import { reviewStorageKey } from "../reviewStore";
import { useReviewRefresh } from "../reviewRefresh";
import { expect, it, vi } from "vitest";
import { PRESETS, normalizeBinding } from "@/platform/keymap";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { childRanges, selectReview, adjacentStep, reviewTarget, type ReviewStep } from "../reviewSelection";

it("binds Review Changes in the two IntelliJ keymaps", () => {
  expect(intellijMacos["vcs.reviewChanges"]).toEqual(["Meta+Alt+Shift+D"]);
  expect(intellijWindows["vcs.reviewChanges"]).toEqual(["Ctrl+Alt+Shift+D"]);
  for (const [name, preset] of Object.entries(PRESETS)) {
    const key = normalizeBinding(name.endsWith("macos") ? "Meta+Alt+Shift+D" : "Ctrl+Alt+Shift+D");
    const owners = Object.keys(preset).filter((id) => preset[id]?.some((binding) => normalizeBinding(binding) === key));
    expect(owners, name).toEqual(name.startsWith("vscode") ? [] : ["vcs.reviewChanges"]);
  }
});

function step(repo: string, index: number, parents: string[] = [], id: string | null = "c" + index): ReviewStep {
  return {
    repo,
    index,
    parents,
    key: repo + parents.join("/") + (id ?? "local"),
    commit: id ? { id, subject: id, parents: [] } : null,
  };
}
const first = step("app", 0),
  merge = step("app", 1),
  last = step("app", 2),
  local = step("app", 3, [], null),
  other = step("web", 0);
const nested = [step("app", 0, [merge.key], "a"), step("app", 1, [merge.key], "b")];
const rows = [first, merge, ...nested, last, local, other];

it("extends one first-parent range through uncommitted changes and preserves the other root", () => {
  const selection = selectReview(selectReview([], local, {}), other, { ctrlKey: true });
  const range = selectReview(selection, first, { shiftKey: true });
  expect(range.map(reviewTarget)).toEqual([
    { kind: "range", oldest: "c0", newest: null },
    { kind: "range", oldest: "c0", newest: "c0" },
  ]);
  expect(selectReview(range, nested[0]!, { shiftKey: true })).toBe(range);
  expect(selectReview(range, merge, { metaKey: true })).toBe(range);
  expect(reviewTarget(selectReview([], local, {})[0]!)).toEqual({ kind: "uncommitted" });
});

it("visits merges as one step and leaves explicitly selected children on either side", () => {
  expect(adjacentStep(rows, merge, 1)).toBe(last);
  expect(adjacentStep(rows, last, -1)).toBe(merge);
  expect(adjacentStep(rows, nested[0]!, -1)).toBe(first);
  expect(adjacentStep(rows, nested[0]!, 1)).toBe(nested[1]);
  expect(adjacentStep(rows, nested[1]!, 1)).toBe(last);
  expect(adjacentStep([first, merge, last], nested[0]!, -1)).toBe(first);
  expect(adjacentStep([first, merge, last], nested[1]!, 1)).toBe(last);
  expect(adjacentStep(rows, local, 1)).toBe(other);
  expect(adjacentStep(rows, other, 1)).toBeUndefined();
});

it("excludes the enclosing walk and earlier parents of an octopus merge", () => {
  expect(childRanges({ tip: "head", exclude: ["base"] }, ["main", "side", "next"])).toEqual([
    { tip: "side", exclude: ["base", "main"] },
    { tip: "next", exclude: ["base", "main", "side"] },
  ]);
});

function entries(count: number) {
  return reviewEntries(
    "app",
    {
      head: "tip",
      mergeBase: "base",
      base: "main",
      branch: "topic",
      reason: null,
      total: count,
      endpoints: { from: "base", to: null },
      files: Array.from({ length: count }, (_, i) => ({ path: "file" + i, kind: "modified", oldPath: null })),
    },
    false,
  );
}

it("retains local Viewed changes on quota failure and merges another window's marks", () => {
  const files = entries(4);
  const ids = ["a", "b", "c", "d"].map((c) => c.repeat(64));
  const details = new Map(
    files.map(({ key, file }, i) => [key, { path: file.path, viewed: ids[i]!, snapshot: null, added: 1, removed: 0 }]),
  );
  const key = reviewStorageKey("app", "Viewed");
  localStorage.setItem(key, JSON.stringify([ids[0]]));
  const { result, unmount } = renderHook(() => useReviewProgress(files, details));
  const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded");
  });
  try {
    act(() => result.current.mark(files[0]!, false));
    act(() => result.current.mark(files[1]!, true));
    expect(result.current.viewed).toEqual(new Set([files[1]!.key]));
    quota.mockRestore();
    localStorage.setItem(key, JSON.stringify([ids[0], ids[2]]));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(result.current.viewed).toEqual(new Set([files[1]!.key, files[2]!.key]));
    act(() => result.current.mark(files[3]!, true));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expect.arrayContaining(ids.slice(1)));
  } finally {
    quota.mockRestore();
    unmount();
    localStorage.removeItem(key);
  }
});

it("retries only missing file details without dropping successful batches", async () => {
  const files = entries(101);
  const read = vi
    .spyOn(commands, "vcsReviewDetails")
    .mockResolvedValueOnce({
      status: "ok",
      data: files
        .slice(0, 100)
        .map(({ file }) => ({ path: file.path, viewed: null, snapshot: null, added: 1, removed: 1 })),
    })
    .mockRejectedValueOnce(new Error("Retry"))
    .mockResolvedValue({
      status: "ok",
      data: [{ path: "file100", viewed: null, snapshot: null, added: 1, removed: 1 }],
    });
  const { result, unmount } = renderHook(() => useReviewDetails(files, null));
  try {
    await waitFor(() => expect(result.current.stats.errors.size).toBe(1));
    act(() => result.current.retry());
    expect(result.current.stats.details.size).toBe(100);
    expect(read.mock.calls[2]?.[2]).toEqual([files[100]!.file]);
    await waitFor(() => expect(result.current.stats.details.size).toBe(101));
    expect(result.current.stats.errors.size).toBe(0);
  } finally {
    unmount();
    read.mockRestore();
  }
});

it("refreshes Uncommitted in a hidden window without an animation frame", async () => {
  const old = { ...local, head: "old", mergeBase: "base" };
  const current = { ...old, head: "new" };
  const roots = [
    {
      repo: "app",
      base: "main",
      unavailable: false,
      loading: false,
      summary: {
        head: "new",
        branch: "topic",
        mergeBase: "base",
        base: "main",
        reason: null,
        endpoints: { from: "base", to: null },
        files: [],
        total: 0,
      },
    },
  ];
  const selection = [{ anchor: old, lead: old }];
  const update = vi.fn();
  const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  const { unmount } = renderHook(() =>
    useReviewRefresh(
      selection,
      roots,
      {
        historyRows: [{ kind: "step", key: current.key, step: current }],
        load: vi.fn(),
      },
      [],
      undefined,
      new Map(),
      update,
    ),
  );
  try {
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith([{ anchor: current, lead: current }], expect.any(String)),
    );
  } finally {
    unmount();
    frame.mockRestore();
  }
});
