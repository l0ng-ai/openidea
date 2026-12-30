import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHistorySearchResult, AgentTask, RequestId } from "@/bindings";
import {
  highlightRangesToIndices,
  shouldRunHistorySearch,
  useHistorySearch,
  type HistorySearchBackend,
} from "./historySearch";
import { matchTask, parseTaskSearchQuery } from "./taskSearch";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Fix Kubernetes deployment backoff",
    status: "ready",
    isolation: "local",
    provider: "claude",
    model: null,
    cwd: "/work/checkout-api",
    projectRoot: "/work/checkout-api",
    branch: "feat/retry-policy",
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 0,
    updatedMs: 0,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...overrides,
  };
}

describe("taskSearch (Layer 1)", () => {
  it("matches transposed or single-character typos on task title words and returns highlight indices", () => {
    const t = makeTask();
    const typo = matchTask(t, "kubernets deployemnt");
    expect(typo).not.toBeNull();
    expect(typo!.length).toBeGreaterThan(0);
    const highlighted = typo!.map((i) => t.title[i]).join("");
    expect(highlighted).toBe("Kubernetesdeployment");

    // Short 3-char words stay strict so unrelated titles are not matched by 1-char fuzzing.
    expect(matchTask(t, "fzx")).toBeNull();
  });

  it("respects structured operators for archived status, branch, and body-only queries", () => {
    const active = makeTask({ status: "ready" });
    const archived = makeTask({ status: "archived" });

    expect(matchTask(active, "is:archived kubernetes")).toBeNull();
    expect(matchTask(archived, "is:archived kubernetes")).not.toBeNull();
    expect(matchTask(archived, "-is:archived kubernetes")).toBeNull();
    expect(matchTask(active, "branch:retry deployment")).not.toBeNull();
    expect(matchTask(active, "branch:other deployment")).toBeNull();

    // Conversation-body operators bypass Layer 1 so Layer 2 shows exact filtered message hits.
    expect(parseTaskSearchQuery("from:me backoff").bodyOnly).toBe(true);
    expect(matchTask(active, "from:me deployment")).toBeNull();
    expect(matchTask(active, "file:auth.rs")).toBeNull();
    expect(matchTask(active, "in:tools panic")).toBeNull();
  });
});

describe("historySearch helpers", () => {
  it("converts UTF-16 highlight spans to character indices", () => {
    expect(
      highlightRangesToIndices([
        { start: 2, end: 5 },
        { start: 8, end: 10 },
      ]),
    ).toEqual([2, 3, 4, 8, 9]);
  });

  it("decides when to trigger Layer 2 backend queries", () => {
    expect(shouldRunHistorySearch("")).toBe(false);
    expect(shouldRunHistorySearch("a")).toBe(false);
    expect(shouldRunHistorySearch("ab")).toBe(true);
    expect(shouldRunHistorySearch("from:me")).toBe(true);
    expect(shouldRunHistorySearch("错")).toBe(true);
  });
});

describe("useHistorySearch hook", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces rapid typing and cancels superseded in-flight requests", async () => {
    vi.useFakeTimers();
    const pending: { req: RequestId; resolve: (res: AgentHistorySearchResult) => void }[] = [];
    const cancelled: RequestId[] = [];
    const backend: HistorySearchBackend = {
      search: vi.fn((req) => new Promise<AgentHistorySearchResult>((resolve) => pending.push({ req, resolve }))),
      cancel: vi.fn((req) => {
        cancelled.push(req);
      }),
    };

    const { result, rerender } = renderHook(({ q }) => useHistorySearch(q, false, true, backend), {
      initialProps: { q: "ba" },
    });

    // Typing faster than debounce sends only the latest query.
    act(() => {
      vi.advanceTimersByTime(60);
    });
    rerender({ q: "back" });
    act(() => {
      vi.advanceTimersByTime(125);
    });
    expect(backend.search).toHaveBeenCalledTimes(1);
    expect(backend.search).toHaveBeenLastCalledWith(expect.any(Number), "back", false, 30);
    expect(result.current.searching).toBe(true);

    // Changing the query while the first request is still in-flight cancels the first request.
    const first = pending[0]!;
    rerender({ q: "backoff" });
    expect(cancelled).toContain(first.req);

    act(() => {
      vi.advanceTimersByTime(125);
    });
    expect(backend.search).toHaveBeenCalledTimes(2);
    const second = pending[1]!;

    // Stale resolution from the superseded request is ignored.
    await act(async () => {
      first.resolve({
        indexing: false,
        plainQuery: "back",
        results: [{ taskId: "stale", archived: false, matchCount: 1, topHits: [] }],
      });
    });
    expect(result.current.results).toEqual([]);

    // Active request updates state cleanly.
    await act(async () => {
      second.resolve({
        indexing: false,
        plainQuery: "backoff",
        results: [{ taskId: "fresh", archived: false, matchCount: 1, topHits: [] }],
      });
    });
    expect(result.current.results.map((r) => r.taskId)).toEqual(["fresh"]);
    expect(result.current.searching).toBe(false);
  });

  it("soft-refreshes while indexing is true and stops once indexing completes", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const backend: HistorySearchBackend = {
      search: vi.fn(async () => {
        calls++;
        return calls === 1
          ? { indexing: true, plainQuery: "pool", results: [] }
          : {
              indexing: false,
              plainQuery: "pool",
              results: [{ taskId: "t-done", archived: false, matchCount: 1, topHits: [] }],
            };
      }),
      cancel: vi.fn(),
    };

    const { result } = renderHook(() => useHistorySearch("pool", false, true, backend));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });
    expect(calls).toBe(1);
    expect(result.current.indexing).toBe(true);

    // Retry fires after INDEXING_RETRY_MS (~700ms) and stops once indexing is false.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    expect(calls).toBe(2);
    expect(result.current.indexing).toBe(false);
    expect(result.current.results.map((r) => r.taskId)).toEqual(["t-done"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(calls).toBe(2);
  });
});
