import { median } from "../lib/stats.ts";
import {
  METRICS,
  type BenchmarkReport,
  type MetricName,
  type MetricSummary,
  type TargetReport,
  type TargetTrial,
} from "./types.ts";

export function summarizeMetric(values: readonly number[]): MetricSummary {
  if (!values.length || values.some((value) => !Number.isFinite(value))) {
    throw new Error("cannot summarize an empty or nonfinite sample");
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { median: median(values), min, max, spread: max - min };
}

export function summarizeTargetTrials(
  trials: readonly TargetTrial[],
  runs: number,
): Pick<TargetReport, "metrics" | "samples"> & {
  errors: string[];
} {
  const measured = trials.filter((trial) => trial.phase === "measured");
  const errors = trials
    .filter((trial) => trial.status !== "ok")
    .map((trial) => `${trial.phase} ${trial.index}: ${trial.error ?? trial.status}`);
  if (measured.length !== runs) errors.push(`measured trials: ${measured.length}/${runs} attempted`);

  const metrics: Partial<Record<MetricName, MetricSummary>> = {};
  const samples: Partial<Record<MetricName, number[]>> = {};
  for (const metric of METRICS) {
    const values = measured.map((trial) => trial.metrics[metric]);
    if (
      values.length === runs &&
      values.every((value): value is number => value !== undefined && Number.isFinite(value))
    ) {
      samples[metric] = values;
      metrics[metric] = summarizeMetric(values);
    } else {
      errors.push(
        `${metric}: ${values.filter((value) => value !== undefined && Number.isFinite(value)).length}/${runs} finite measured samples`,
      );
    }
  }
  return { metrics, samples, errors };
}

const fmt = (value: number) => (Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(1));

export function formatMarkdown(report: BenchmarkReport): string {
  const { meta } = report;
  const lines = [
    "# C# and Unity performance report",
    "",
    `${meta.date} · \`${meta.commit}\`${meta.dirty ? " (dirty)" : ""} · ${meta.runs} measured runs, ${meta.warmup} warmup · settle ${meta.settleMs} ms`,
    "",
    `Machine: ${meta.machine.cpu} (${meta.machine.cores} cores) · ${meta.machine.memoryGb} GB RAM · ${meta.machine.os}`,
    "",
    `Tools: .NET SDK ${meta.tools.dotnet} · Roslyn ${meta.tools.roslyn} · Node ${meta.tools.node} · openidea-server ${meta.tools.openideaServer}`,
    "",
    "| Target | Metric | Median | Min | Max | Spread |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const target of report.targets) {
    for (const metric of METRICS) {
      const summary = target.metrics[metric];
      if (!summary) continue;
      lines.push(
        `| ${target.name} | ${metric} | ${fmt(summary.median)} | ${fmt(summary.min)} | ${fmt(summary.max)} | ${fmt(summary.spread)} |`,
      );
    }
  }
  lines.push(
    "",
    "Units: latency fields are milliseconds; RSS fields are MiB summed over the Roslyn process tree.",
    "",
    "## Trials",
    "",
    "| Target | Phase | Trial | Status | Error |",
    "| --- | --- | ---: | --- | --- |",
  );
  for (const target of report.targets) {
    for (const trial of target.trials) {
      lines.push(
        `| ${target.name} | ${trial.phase} | ${trial.index} | ${trial.status} | ${trial.error?.replaceAll("|", "\\|") ?? ""} |`,
      );
    }
  }
  if (report.errors.length) {
    lines.push("", "## Errors", "", ...report.errors.map((error) => `- ${error}`));
  }
  return lines.join("\n") + "\n";
}
