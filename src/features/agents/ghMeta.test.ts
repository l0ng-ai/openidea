import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";

const { probe } = vi.hoisted(() => ({ probe: vi.fn<() => Promise<string>>() }));

vi.mock("@/platform/ipc", () => ({
  call: probe,
  commands: { ghApi: vi.fn(() => Promise.resolve({ status: "ok", data: "" })) },
}));
vi.mock("@/platform/actions", () => ({
  executeAction: vi.fn(),
  getAction: vi.fn(),
  isActionEnabled: vi.fn(() => false),
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: vi.fn() }));

import {
  fetchGithubMeta,
  getResolvedMeta,
  isStaleMeta,
  parseGhItemResponse,
  resetGithubMetaCacheForTests,
} from "./ghMeta";

describe("parseGhItemResponse", () => {
  it("maps draft=false + open state to open", () => {
    expect(parseGhItemResponse(JSON.stringify({ state: "OPEN", draft: false, title: "x" }), "pr")).toEqual({
      title: "x",
      state: "open",
    });
  });

  it("maps draft=true to draft", () => {
    expect(parseGhItemResponse(JSON.stringify({ state: "OPEN", draft: true, title: "x" }), "pr")?.state).toBe("draft");
  });
});

describe("meta cache staleness (issue #8749)", () => {
  const draft = JSON.stringify({ state: "open", draft: true, title: "Test PR" });
  const ready = JSON.stringify({ state: "open", draft: false, title: "Test PR" });
  const fetchPr = (number = 1) => fetchGithubMeta(null, `pr-${number}`, "o/r", "pr", number);

  beforeEach(() => {
    resetGithubMetaCacheForTests();
    probe.mockReset().mockResolvedValue(ready).mockResolvedValueOnce(draft);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("isStaleMeta is true before any fetch", () => {
    expect(isStaleMeta("missing")).toBe(true);
  });

  it("a fresh fetch is not stale, then goes stale after the TTL", async () => {
    await fetchGithubMeta(null, "k1", "o/r", "pr", 1);
    expect(isStaleMeta("k1")).toBe(false);
    // Default TTL is 60s: advance past it.
    vi.advanceTimersByTime(61_000);
    expect(isStaleMeta("k1")).toBe(true);
  });

  it("re-fetch after TTL returns fresh state, not the cached draft", async () => {
    await fetchGithubMeta(null, "k2", "o/r", "pr", 2);
    expect(getResolvedMeta("k2")?.state).toBe("draft");
    vi.advanceTimersByTime(61_000);
    await fetchGithubMeta(null, "k2", "o/r", "pr", 2);
    expect(getResolvedMeta("k2")?.state).toBe("open");
    // Exactly two gh api calls: initial + stale re-check.
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("repeated renders inside the TTL do not re-query", async () => {
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("shares pending initial and stale probes even if a probe takes longer than the TTL", async () => {
    const first = deferred<string>();
    probe.mockReset().mockReturnValueOnce(first.promise);
    const initial = fetchPr();
    expect(fetchPr()).toBe(initial);
    first.resolve(draft);
    await initial;

    vi.advanceTimersByTime(60_000);
    const next = deferred<string>();
    probe.mockReturnValueOnce(next.promise);
    const refresh = fetchPr();
    vi.advanceTimersByTime(60_000);
    expect(fetchPr()).toBe(refresh);
    next.resolve(ready);
    expect(await refresh).toMatchObject({ state: "open" });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps the last state after a failed refresh and waits a TTL before retrying", async () => {
    await fetchPr();
    vi.advanceTimersByTime(60_000);
    probe.mockRejectedValueOnce(new Error("offline"));
    await fetchPr();
    expect(getResolvedMeta("pr-1")).toMatchObject({ state: "draft" });
    expect(await fetchPr()).toMatchObject({ state: "draft" });
    expect(probe).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await fetchPr()).toMatchObject({ state: "open" });
  });

  it("limits concurrent probes for distinct links and deduplicates queued probes", async () => {
    const response = deferred<string>();
    probe.mockReset().mockReturnValue(response.promise);
    const requests = Array.from({ length: 12 }, (_, i) => fetchPr(i + 1));
    expect(probe).toHaveBeenCalledTimes(4);
    expect(fetchPr(12)).toBe(requests[11]);
    response.resolve(ready);
    await Promise.all(requests);
    expect(probe).toHaveBeenCalledTimes(12);
  });
});
