import { afterEach, expect, it, vi } from "vitest";
import { CoalescedRefresh } from "./coalescedRefresh";

afterEach(() => vi.useRealTimers());

it("runs after a quiet delay, and at the latest after the maximum wait under steady triggers", () => {
  vi.useFakeTimers();
  const runs: number[] = [];
  const refresh = new CoalescedRefresh((ticket) => runs.push(ticket), 300, 1000);
  refresh.schedule();
  vi.advanceTimersByTime(300);
  expect(runs).toEqual([1]);
  for (let t = 0; t < 2000; t += 250) {
    refresh.schedule();
    vi.advanceTimersByTime(250);
  }
  expect(runs.length).toBeGreaterThanOrEqual(2);
  refresh.close();
});

it("never lets an older run's result replace a newer one", () => {
  const refresh = new CoalescedRefresh(() => {}, 300);
  refresh.show(2);
  expect(refresh.current(1)).toBe(false);
  expect(refresh.current(2)).toBe(true);
  expect(refresh.current(3)).toBe(true);
  refresh.close();
  expect(refresh.current(3)).toBe(false);
});
