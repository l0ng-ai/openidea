import { describe, expect, it } from "vitest";
import { canRerunFailed, duration, logLines, runsEndpoint, statusIcon, type WorkflowRun } from "./model";

const run = (status: string, conclusion: string | null) => ({ status, conclusion }) as WorkflowRun;

describe("workflow runs", () => {
  it("lists the branch's runs, or every branch's", () => {
    expect(runsEndpoint("repos/o/r", "feat/a b")).toBe("repos/o/r/actions/runs?per_page=30&branch=feat%2Fa%20b");
    expect(runsEndpoint("repos/o/r", null)).toBe("repos/o/r/actions/runs?per_page=30");
  });

  it("maps status and conclusion to an icon", () => {
    expect(statusIcon(run("in_progress", null))).toBe("pending");
    expect(statusIcon(run("queued", null))).toBe("pending");
    expect(statusIcon(run("completed", "success"))).toBe("success");
    expect(statusIcon(run("completed", "timed_out"))).toBe("failed");
    expect(statusIcon(run("completed", "skipped"))).toBe("skipped");
    expect(statusIcon(run("completed", "action_required"))).toBe("warning");
  });

  it("offers Re-run Failed Jobs only for a finished run that failed or was cancelled", () => {
    expect(canRerunFailed(run("completed", "failure"))).toBe(true);
    expect(canRerunFailed(run("completed", "cancelled"))).toBe(true);
    expect(canRerunFailed(run("completed", "success"))).toBe(false);
    expect(canRerunFailed(run("in_progress", null))).toBe(false);
  });

  it("formats durations", () => {
    expect(duration("2026-01-01T00:00:00Z", "2026-01-01T00:00:12Z")).toBe("12s");
    expect(duration("2026-01-01T00:00:00Z", "2026-01-01T00:05:03Z")).toBe("5m 03s");
    expect(duration("2026-01-01T00:00:00Z", "2026-01-01T01:02:00Z")).toBe("1h 02m");
    expect(duration(null, null)).toBe("");
  });
});

describe("logLines", () => {
  it("drops timestamps and group markers and sends errors to stderr", () => {
    const log = [
      "﻿2026-11-28T10:00:00.1234567Z ##[group]Run cargo test",
      "2026-11-28T10:00:00.2000000Z cargo test --workspace",
      "2026-11-28T10:00:01.0000000Z ##[endgroup]",
      "2026-11-28T10:00:02.0000000Z test a ... FAILED",
      "2026-11-28T10:00:03.0000000Z ##[error]Process completed with exit code 101.",
      "plain line",
      "",
    ].join("\r\n");
    expect(logLines(log)).toEqual([
      { stderr: false, text: "▾ Run cargo test" },
      { stderr: false, text: "cargo test --workspace" },
      { stderr: false, text: "test a ... FAILED" },
      { stderr: true, text: "Process completed with exit code 101." },
      { stderr: false, text: "plain line" },
    ]);
  });
});
