// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatMarkdown, summarizeMetric, summarizeTargetTrials } from "./report.ts";
import { METRICS, type BenchmarkReport, type TargetTrial, type TrialMetrics } from "./types.ts";

const metrics = (value: number): TrialMetrics =>
  Object.fromEntries(METRICS.map((name, index) => [name, value + index])) as TrialMetrics;

const measured = (index: number, value: number): TargetTrial => ({
  phase: "measured",
  index,
  status: "ok",
  metrics: metrics(value),
});

describe("C# benchmark report", () => {
  it("reports median, min, max and spread", () => {
    expect(summarizeMetric([5, 1, 3, 2, 4])).toEqual({ median: 3, min: 1, max: 5, spread: 4 });
    expect(() => summarizeMetric([])).toThrow();
    expect(() => summarizeMetric([1, Number.NaN])).toThrow();
  });

  it("summarizes measured trials and keeps failed warmups fatal", () => {
    const trials = [measured(1, 100), measured(2, 200), measured(3, 300), measured(4, 400), measured(5, 500)];
    const summary = summarizeTargetTrials(trials, 5);
    expect(summary.errors).toEqual([]);
    expect(summary.metrics.firstCompletionMs).toEqual({ median: 300, min: 100, max: 500, spread: 400 });
    expect(summary.samples.firstCompletionMs).toEqual([100, 200, 300, 400, 500]);

    const withWarmupError: TargetTrial[] = [
      { phase: "warmup", index: 1, status: "error", metrics: {}, error: "cold start failed" },
      ...trials,
    ];
    expect(summarizeTargetTrials(withWarmupError, 5).errors).toContain("warmup 1: cold start failed");
  });

  it("does not shrink the denominator when a measured trial is missing or invalid", () => {
    const trials = [measured(1, 100), measured(2, 200), measured(3, 300), measured(4, 400)];
    const summary = summarizeTargetTrials(trials, 5);
    expect(summary.errors).toContain("measured trials: 4/5 attempted");
    expect(summary.metrics.firstCompletionMs).toBeUndefined();
    const invalid = [...trials, { ...measured(5, 500), metrics: { ...metrics(500), solutionReadyMs: Number.NaN } }];
    expect(summarizeTargetTrials(invalid, 5).errors.some((error) => error.includes("solutionReadyMs"))).toBe(true);
  });

  it("formats machine, tool, metric and trial tables in Markdown", () => {
    const trials = Array.from({ length: 5 }, (_, i) => measured(i + 1, 100 + i * 10));
    const summary = summarizeTargetTrials(trials, 5);
    const report: BenchmarkReport = {
      meta: {
        date: "2026-01-01T00:00:00.000Z",
        commit: "abc123",
        dirty: false,
        runs: 5,
        warmup: 1,
        settleMs: 2000,
        machine: { os: "linux test x64", cpu: "Test CPU", cores: 4, memoryGb: 16 },
        tools: { dotnet: "10.0.100", roslyn: "5.13.0-test", node: "v22", openideaServer: "test" },
        targets: [{ name: "unity", title: "Unity fixture", description: {} }],
      },
      status: "complete",
      targets: [
        {
          name: "unity",
          title: "Unity fixture",
          description: {},
          metrics: summary.metrics,
          samples: summary.samples,
          trials,
        },
      ],
      errors: [],
    };
    const markdown = formatMarkdown(report);
    expect(markdown).toContain("Machine: Test CPU (4 cores) · 16 GB RAM · linux test x64");
    expect(markdown).toContain("Tools: .NET SDK 10.0.100 · Roslyn 5.13.0-test");
    expect(markdown).toContain("| unity | firstCompletionMs | 120 | 100 | 140 | 40.0 |");
    expect(markdown).toContain("| unity | measured | 5 | ok |");
  });
});
