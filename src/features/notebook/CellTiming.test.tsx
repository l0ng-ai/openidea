// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotebookCell } from "@/bindings";
import { CellTiming, formatClock, formatDuration, lastRun } from "./CellTiming";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const times = (execution: Record<string, unknown>) => ({ execution });
const done = times({
  "iopub.status.busy": "2026-01-01T00:00:00.000000Z",
  "shell.execute_reply": "2026-01-01T00:00:02.350000Z",
});
const cell = (metadata: unknown, outputs: unknown[] = []) =>
  ({ id: "a", cellType: "code", source: "", metadata, outputs, executionCount: 1, attachments: {} }) as NotebookCell;

describe("notebook cell run time", () => {
  it.each([
    [0, "0ms"],
    [999.9, "999ms"],
    [1000, "1.00s"],
    [2350, "2.35s"],
    [59_999, "1m 0.00s"],
    [83_450, "1m 23.45s"],
    [3_599_999, "1h 0m 0s"],
    [7_503_000, "2h 5m 3s"],
  ])("formats %d ms as %s", (ms, text) => expect(formatDuration(ms)).toBe(text));

  it.each([
    [-5, "00:00"],
    [999, "00:00"],
    [12_000, "00:12"],
    [754_000, "12:34"],
    [3_723_000, "1:02:03"],
  ])("shows %d elapsed ms as %s", (ms, text) => expect(formatClock(ms)).toBe(text));

  it("reads the times other Jupyter tools write, and falls back to execute_input", () => {
    expect(lastRun(done)?.duration).toBe(2350);
    const input = { "iopub.execute_input": "2026-01-01T00:00:00+00:00", "shell.execute_reply": "2026-01-01T00:00:01Z" };
    expect(lastRun(times(input))?.duration).toBe(1000);
  });

  it.each([
    ["no metadata", undefined],
    ["no execution entry", {}],
    ["a run without its reply", times({ "iopub.status.busy": "2026-01-01T00:00:00Z" })],
    ["a reply without a start", times({ "shell.execute_reply": "2026-01-01T00:00:00Z" })],
    ["unreadable dates", times({ "iopub.status.busy": "soon", "shell.execute_reply": "later" })],
    ["numbers for dates", times({ "iopub.status.busy": 1, "shell.execute_reply": 2 })],
    [
      "an end before its start",
      times({ "iopub.status.busy": "2026-01-01T00:00:01Z", "shell.execute_reply": "2026-01-01T00:00:00Z" }),
    ],
  ])("shows nothing for %s", (_name, metadata) => {
    expect(lastRun(metadata)).toBeNull();
    expect(render(<CellTiming cell={cell(metadata)} since={null} queued={false} />).container.textContent).toBe("");
  });

  it("marks a successful and a failed run", () => {
    const ok = render(<CellTiming cell={cell(done)} since={null} queued={false} />);
    expect(ok.container.textContent).toBe("2.35s");
    expect(ok.getByRole("img", { name: "Succeeded" })).toBeTruthy();
    expect(ok.container.firstElementChild!.getAttribute("title")).toMatch(/^Executed at /);
    cleanup();
    const failed = render(<CellTiming cell={cell(done, [{ output_type: "error" }])} since={null} queued={false} />);
    expect(failed.getByRole("img", { name: "Failed" })).toBeTruthy();
    expect(failed.container.firstElementChild!.getAttribute("title")).toMatch(/^Failed at /);
  });

  it("shows a waiting cell and a ticking timer instead of the previous time", () => {
    const waiting = render(<CellTiming cell={cell(done)} since={null} queued />);
    expect(waiting.container.textContent).toBe("Queued");
    cleanup();
    vi.useFakeTimers();
    const view = render(<CellTiming cell={cell(done)} since={Date.now()} queued={false} />);
    expect(view.container.textContent).toBe("Running: 00:00");
    act(() => vi.advanceTimersByTime(12_000));
    expect(view.container.textContent).toBe("Running: 00:12");
  });
});
