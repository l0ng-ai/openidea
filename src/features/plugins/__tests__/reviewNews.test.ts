import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewNews } from "@/bindings";

const h = vi.hoisted(() => ({
  notify: vi.fn(),
  news: vi.fn(),
  available: vi.fn(),
  signedIn: undefined as (() => void) | undefined,
  execute: vi.fn(async () => true),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, pluginReviewNews: h.news },
    onIdeEvent: (type: string, run: () => void) => {
      if (type === "accountChanged") h.signedIn = run;
      return () => (h.signedIn = undefined);
    },
  };
});
vi.mock("@/workbench/account", () => ({ accountAvailable: h.available }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: h.notify }),
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: h.execute,
}));

import { startReviewNews } from "../reviewNews";

const news = (kind: ReviewNews["kind"], plugin: string, from = "Bob"): ReviewNews => ({
  kind,
  plugin,
  from,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.available.mockResolvedValue(true);
  h.news.mockResolvedValue({ status: "ok", data: [] });
});
afterEach(() => vi.useRealTimers());

it("tells about a reply once and opens that plugin's reviews", async () => {
  h.news.mockResolvedValueOnce({ status: "ok", data: [news("reply", "alice.arthas")] });
  const stop = startReviewNews();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.notify).toHaveBeenCalledTimes(1);
  const shown = h.notify.mock.calls[0]![0];
  expect([shown.title, shown.body]).toEqual([
    "Plugin reviews and replies",
    "Bob replied to your review of alice.arthas",
  ]);
  shown.actions[0].run();
  expect(h.execute).toHaveBeenCalledWith("file.settings", "plugins#reviews:alice.arthas");
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(h.news).toHaveBeenCalledTimes(2);
  expect(h.notify).toHaveBeenCalledTimes(1);
  stop();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(h.news).toHaveBeenCalledTimes(2);
});

it("puts several into one notification", async () => {
  h.news.mockResolvedValueOnce({
    status: "ok",
    data: [news("review", "a.one"), news("review", "a.one", "Ivy"), news("reply", "b.two")],
  });
  const stop = startReviewNews();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.notify.mock.calls.map(([n]) => [n.title, n.body])).toEqual([
    ["Plugin reviews and replies", "3 new: a.one, b.two"],
  ]);
  stop();
});

it("keeps quiet when the service can't be reached and asks nothing without one", async () => {
  h.news.mockResolvedValueOnce({ status: "error", error: { kind: "unavailable", message: "offline" } });
  const stop = startReviewNews();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.notify).not.toHaveBeenCalled();
  stop();
  h.news.mockClear();
  h.available.mockResolvedValue(false);
  startReviewNews()();
  startReviewNews();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.news).not.toHaveBeenCalled();
});

it("looks right after signing in", async () => {
  const stop = startReviewNews();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.news).toHaveBeenCalledTimes(1);
  h.news.mockResolvedValueOnce({ status: "ok", data: [news("review", "a.one")] });
  h.signedIn?.();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(h.notify).toHaveBeenCalledTimes(1);
  stop();
  expect(h.signedIn).toBeUndefined();
});
