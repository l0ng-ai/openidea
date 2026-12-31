import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChecker, PENDING_AFTER_MS, TIME_LIMIT_MS } from "./checker";

class TestWorker {
  onmessage?: (event: { data: unknown }) => void;
  onerror?: () => void;
  postMessage = vi.fn();
  terminate = vi.fn();
}

let workers: TestWorker[];

beforeEach(() => {
  vi.useFakeTimers();
  workers = [];
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      const worker = new TestWorker();
      workers.push(worker);
      return worker;
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const NO_MATCH = { kind: "noMatch" };

it("keeps the worker for the next check once it answered", () => {
  const report = vi.fn();
  const checker = createChecker();
  checker.check("a", "g", "b", report);
  expect(workers[0]!.postMessage).toHaveBeenCalledWith({ source: "a", flags: "g", sample: "b" });
  workers[0]!.onmessage!({ data: "started" });
  workers[0]!.onmessage!({ data: NO_MATCH });
  vi.runAllTimers();
  expect(report.mock.calls).toEqual([[NO_MATCH]]);
  checker.check("a", "g", "c", report);
  expect(workers).toHaveLength(1);
});

it("stops a match that exceeds the time limit and checks the next one in a new worker", () => {
  const report = vi.fn();
  const checker = createChecker();
  checker.check("(a+)+$", "", "aaaa!", report);
  workers[0]!.onmessage!({ data: "started" });
  vi.advanceTimersByTime(TIME_LIMIT_MS);
  expect(workers[0]!.terminate).toHaveBeenCalled();
  expect(report.mock.calls).toEqual([[{ kind: "pending" }], [{ kind: "timeout" }]]);
  checker.check("a", "", "a", report);
  expect(workers).toHaveLength(2);
});

it("does not count the loading of the worker towards the time limit", () => {
  const report = vi.fn();
  createChecker().check("a", "", "a", report);
  vi.advanceTimersByTime(TIME_LIMIT_MS * 2);
  expect(report.mock.calls).toEqual([[{ kind: "pending" }]]);
});

it("drops a check that is still running when the text changes", () => {
  const [first, second] = [vi.fn(), vi.fn()];
  const checker = createChecker();
  checker.check("a", "", "a", first);
  workers[0]!.onmessage!({ data: "started" });
  checker.check("a", "", "ab", second);
  expect(workers[0]!.terminate).toHaveBeenCalled();
  workers[0]!.onmessage!({ data: NO_MATCH });
  workers[1]!.onmessage!({ data: NO_MATCH });
  vi.advanceTimersByTime(TIME_LIMIT_MS + PENDING_AFTER_MS);
  expect(first).not.toHaveBeenCalled();
  expect(second.mock.calls).toEqual([[NO_MATCH]]);
});

it("reports a worker that failed, and nothing after it is disposed", () => {
  const report = vi.fn();
  const checker = createChecker();
  checker.check("a", "", "a", report);
  workers[0]!.onerror!();
  expect(report.mock.calls).toEqual([[{ kind: "failed" }]]);
  checker.check("a", "", "a", report);
  checker.dispose();
  vi.runAllTimers();
  expect(workers[1]!.terminate).toHaveBeenCalled();
  expect(report).toHaveBeenCalledTimes(1);
});
