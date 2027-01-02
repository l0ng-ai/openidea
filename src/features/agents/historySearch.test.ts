import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentHistorySearchResult, AgentTaskSearchResult } from "@/bindings";
import { commands } from "@/platform/ipc";
import { highlightRangesToIndices, useHistorySearch, useTaskSearch } from "./historySearch";

const result = (taskId: string, indexing = false): AgentHistorySearchResult => ({
  indexing,
  results: [{ taskId, matchCount: 1, topHits: [] }],
});
const taskResult = (snippet: string, indexing = false): AgentTaskSearchResult => ({
  indexing,
  matchCount: 1,
  hits: [{ subagentId: null, entryIndex: 2, kind: "agent", snippet, highlights: [] }],
});
const pending: { request: number; query: string; resolve: (found: AgentHistorySearchResult) => void }[] = [];
const pendingTask: {
  request: number;
  task: string;
  query: string;
  resolve: (found: AgentTaskSearchResult) => void;
}[] = [];
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const cancel = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(commands, "agentSearchHistory").mockImplementation(
    (request, query) =>
      new Promise((resolve) => pending.push({ request, query, resolve: (data) => resolve({ status: "ok", data }) })),
  );
  vi.spyOn(commands, "agentSearchTask").mockImplementation(
    (request, task, query) =>
      new Promise((resolve) =>
        pendingTask.push({ request, task, query, resolve: (data) => resolve({ status: "ok", data }) }),
      ),
  );
  vi.spyOn(commands, "cancelRequest").mockImplementation(async (request) => cancel(request) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cancel.mockClear();
  pending.length = 0;
  pendingTask.length = 0;
});

const search = (query: string) => renderHook(({ query }) => useHistorySearch(query, true), { initialProps: { query } });

it("searches once typing pauses, and cancels a search whose query changed", async () => {
  const hook = search("ba");
  await wait(100);
  hook.rerender({ query: "back" });
  await wait(200);
  expect(pending.map((p) => p.query)).toEqual(["back"]);

  hook.rerender({ query: "backoff" });
  expect(cancel).toHaveBeenCalledWith(pending[0]!.request);
  await wait(200);
  await act(async () => pending[1]!.resolve(result("new")));
  await act(async () => pending[0]!.resolve(result("old")));
  expect(hook.result.current.results.map((r) => r.taskId)).toEqual(["new"]);

  hook.rerender({ query: "" });
  expect(hook.result.current.results).toEqual([]);
});

it("searches again until every conversation is indexed", async () => {
  const hook = search("pool");
  await wait(200);
  await act(async () => pending[0]!.resolve(result("first", true)));
  expect(hook.result.current.indexing).toBe(true);
  await wait(800);
  await act(async () => pending[1]!.resolve(result("all")));
  expect(hook.result.current).toEqual(result("all"));
  await wait(5000);
  expect(pending).toHaveLength(2);
});

it("needs two letters, or one CJK character", async () => {
  search("a");
  search("超");
  await wait(200);
  expect(pending.map((p) => p.query)).toEqual(["超"]);
});

it("turns highlight ranges into character indices", () => {
  expect(
    highlightRangesToIndices([
      { start: 2, end: 4 },
      { start: 8, end: 9 },
    ]),
  ).toEqual([2, 3, 8]);
});

it("searches one task with debounce, cancellation, and indexing retry", async () => {
  const hook = renderHook(({ query }) => useTaskSearch("task-1", query, true), { initialProps: { query: "ca" } });
  await wait(100);
  hook.rerender({ query: "cache" });
  await wait(200);
  expect(pendingTask.map((p) => [p.task, p.query])).toEqual([["task-1", "cache"]]);

  hook.rerender({ query: "cache utility" });
  expect(cancel).toHaveBeenCalledWith(pendingTask[0]!.request);
  await wait(200);
  await act(async () => pendingTask[1]!.resolve(taskResult("first pass", true)));
  expect(hook.result.current.indexing).toBe(true);
  expect(hook.result.current.settledQuery).toBe("cache utility");

  await wait(800);
  await act(async () => pendingTask[2]!.resolve(taskResult("final pass", false)));
  expect(hook.result.current.indexing).toBe(false);
  expect(hook.result.current.hits[0]?.snippet).toBe("final pass");

  hook.rerender({ query: "" });
  expect(hook.result.current.hits).toEqual([]);
  expect(hook.result.current.settledQuery).toBe("");
});

it("throttles live refreshes of a task search while the conversation changes", async () => {
  const hook = renderHook(({ query, refreshKey }) => useTaskSearch("task-1", query, true, refreshKey), {
    initialProps: { query: "cache", refreshKey: "0" },
  });
  await wait(200);
  expect(pendingTask).toHaveLength(1);
  await act(async () => pendingTask[0]!.resolve(taskResult("initial hit")));
  expect(hook.result.current.hits[0]?.snippet).toBe("initial hit");

  // Rapid streaming updates coalesce into one throttled refresh.
  hook.rerender({ query: "cache", refreshKey: "1" });
  await wait(200);
  hook.rerender({ query: "cache", refreshKey: "2" });
  await wait(200);
  hook.rerender({ query: "cache", refreshKey: "3" });
  expect(pendingTask).toHaveLength(1);

  await wait(700);
  expect(pendingTask).toHaveLength(2);
  await act(async () => pendingTask[1]!.resolve(taskResult("streamed hit")));
  expect(hook.result.current.hits[0]?.snippet).toBe("streamed hit");
});
