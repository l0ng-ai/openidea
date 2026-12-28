import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HttpStreamEvent } from "@/platform/ipc";
import { liveBody } from "./liveBody";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const chunk = (text: string | null, size: number, truncated = false): HttpStreamEvent => ({
  type: "chunk",
  text,
  size,
  truncated,
  elapsedMs: size,
});

it("shows the first chunk at once and joins the ones that follow", () => {
  const shown: HttpStreamEvent[] = [];
  const live = liveBody((event) => shown.push(event));
  live.push(chunk("a", 1));
  expect(shown).toEqual([chunk("a", 1)]);
  live.push(chunk("b", 2));
  live.push(chunk("c", 3));
  expect(shown).toHaveLength(1);
  vi.advanceTimersByTime(200);
  expect(shown.slice(1)).toEqual([chunk("bc", 3)]);
});

it("keeps the text of joined chunks when the last one has none", () => {
  const shown: HttpStreamEvent[] = [];
  const live = liveBody((event) => shown.push(event));
  live.push(chunk("a", 1));
  live.push(chunk("b", 2));
  live.push(chunk(null, 9, true));
  vi.advanceTimersByTime(200);
  expect(shown.at(-1)).toEqual(chunk("b", 9, true));
});

it("updates less often when an update is slow", () => {
  let updates = 0;
  const live = liveBody(() => {
    updates++;
    vi.setSystemTime(Date.now() + 500);
    vi.advanceTimersByTime(500);
  });
  live.push(chunk("a", 1));
  for (let i = 2; i < 200; i++) {
    live.push(chunk("a", i));
    vi.advanceTimersByTime(25);
  }
  // About 5 s of chunks: at most one update in 1.5 s, not one each 50 ms.
  expect(updates).toBeLessThan(6);
});

it("drops what is waiting once the request has ended", () => {
  const apply = vi.fn();
  const live = liveBody(apply);
  live.push(chunk("a", 1));
  live.push(chunk("b", 2));
  live.dispose();
  live.push(chunk("c", 3));
  vi.advanceTimersByTime(1000);
  expect(apply).toHaveBeenCalledTimes(1);
});
