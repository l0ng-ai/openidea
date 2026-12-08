import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({ state: { calls: 0 } }));

vi.mock("@/platform/ipc", () => ({
  call: vi.fn(async () => {
    state.calls += 1;
    // First probe says draft; any later probe says open (ready for review).
    const n = state.calls;
    const raw =
      n === 1
        ? JSON.stringify({ state: "open", draft: true, title: "Test PR" })
        : JSON.stringify({ state: "open", draft: false, title: "Test PR" });
    return raw; // ghMeta's .then parses this string directly
  }),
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
  beforeEach(() => {
    resetGithubMetaCacheForTests();
    state.calls = 0;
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
    expect(state.calls).toBe(2);
  });

  it("repeated renders inside the TTL do not re-query", async () => {
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    await fetchGithubMeta(null, "k3", "o/r", "pr", 3);
    expect(state.calls).toBe(1);
  });
});
