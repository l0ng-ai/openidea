/**
 * CI performance guard: compares a curated set of interaction metrics on the
 * pull request head against a measurement of its base commit on the same
 * runner. Absolute budgets stay local (`pnpm perf`): shared runners are slower
 * and noisier than a developer machine, so the guard only fails on a relative
 * increase compared with the base run.
 */
import { readFileSync } from "node:fs";
import type { Metrics } from "./harness.ts";
import type { ScenarioResult } from "./report.ts";

export interface GuardMetric {
  /** Relative slack above the base measurement before it counts as regressed. */
  tolerance: number;
  /** Absolute slack in the metric's own units so small values and noise do not trip the guard. */
  floor: number;
}

export interface GuardConfig {
  metrics: Record<string, GuardMetric>;
}

export type GuardVerdict = "ok" | "regressed" | "improved" | "error";

export interface GuardRow {
  key: string;
  baseline: number;
  value: number;
  tolerance: number;
  floor: number;
  verdict: GuardVerdict;
  error?: string;
}

export interface GuardReport {
  rows: GuardRow[];
  regressions: number;
  errors: number;
  /** Regressions present, accepted through an explicit review override. */
  reviewed: boolean;
  passed: boolean;
}

interface RawGuard {
  tolerance?: number;
  floor?: number;
  metrics?: Record<string, { tolerance?: number; floor?: number } | unknown>;
}

const numberOption = (name: string, value: unknown, fallback: number) => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`ci.${name} must be a finite number >= 0`);
  }
  return value;
};

/** Parses and validates `ci` in `perf/budgets.json`. */
export function parseGuard(raw: unknown, knownScenarios: ReadonlySet<string>): GuardConfig {
  const ci = (raw as { ci?: RawGuard } | null)?.ci;
  if (!ci || typeof ci !== "object" || Array.isArray(ci)) {
    throw new Error("perf/budgets.json is missing the ci guard configuration");
  }
  const tolerance = numberOption("tolerance", ci.tolerance, 0.3);
  const floor = numberOption("floor", ci.floor, 1);
  const rawMetrics = ci.metrics;
  if (!rawMetrics || typeof rawMetrics !== "object" || Array.isArray(rawMetrics)) {
    throw new Error("ci.metrics must be an object keyed by <scenario>.<metric>");
  }
  const entries = Object.entries(rawMetrics);
  if (!entries.length) throw new Error("ci.metrics must list at least one guarded metric");
  const metrics: Record<string, GuardMetric> = {};
  for (const [key, value] of entries) {
    const dot = key.indexOf(".");
    if (dot <= 0 || dot === key.length - 1) {
      throw new Error(`ci guard metric must be <scenario>.<metric>: ${key}`);
    }
    const scenario = key.slice(0, dot);
    if (!knownScenarios.has(scenario)) throw new Error(`ci guard references unknown scenario: ${key}`);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`ci guard rule for ${key} must be an object`);
    }
    const rule = value as { tolerance?: unknown; floor?: unknown };
    metrics[key] = {
      tolerance: numberOption(`metrics.${key}.tolerance`, rule.tolerance, tolerance),
      floor: numberOption(`metrics.${key}.floor`, rule.floor, floor),
    };
  }
  return { metrics };
}

export function loadGuard(file: string, knownScenarios: ReadonlySet<string>): GuardConfig {
  return parseGuard(JSON.parse(readFileSync(file, "utf8")), knownScenarios);
}

/** Scenario IDs needed to produce every guarded metric, in declaration order. */
export function guardScenarios(config: GuardConfig): string[] {
  return [...new Set(Object.keys(config.metrics).map((key) => key.slice(0, key.indexOf("."))))];
}

const byScenario = (results: readonly ScenarioResult[]) =>
  new Map(results.map((result) => [result.id, result.metrics as Metrics]));

export function evaluateGuard(
  results: readonly ScenarioResult[],
  baseline: readonly ScenarioResult[],
  config: GuardConfig,
  opts: { allowRegressions?: boolean } = {},
): GuardReport {
  const base = byScenario(baseline);
  const head = byScenario(results);
  const rows: GuardRow[] = [];
  for (const [key, rule] of Object.entries(config.metrics).sort(([a], [b]) => a.localeCompare(b))) {
    const dot = key.indexOf(".");
    const scenario = key.slice(0, dot);
    const metric = key.slice(dot + 1);
    const baseMetrics = base.get(scenario);
    const headMetrics = head.get(scenario);
    const before = baseMetrics?.[metric];
    const value = headMetrics?.[metric];
    const error = !baseMetrics
      ? "baseline scenario missing"
      : before === undefined || !Number.isFinite(before)
        ? "baseline metric missing or nonfinite"
        : !headMetrics
          ? "scenario result missing"
          : value === undefined || !Number.isFinite(value)
            ? "metric missing or nonfinite"
            : undefined;
    let verdict: GuardVerdict = "ok";
    if (error) verdict = "error";
    else if (value! > before! * (1 + rule.tolerance) && value! - before! > rule.floor) verdict = "regressed";
    else if (value! < before! * (1 - rule.tolerance) && before! - value! > rule.floor) verdict = "improved";
    rows.push({
      key,
      baseline: before ?? NaN,
      value: value ?? NaN,
      tolerance: rule.tolerance,
      floor: rule.floor,
      verdict,
      error,
    });
  }
  const regressions = rows.filter((row) => row.verdict === "regressed").length;
  const errors = rows.filter((row) => row.verdict === "error").length;
  const allow = Boolean(opts.allowRegressions);
  return {
    rows,
    regressions,
    errors,
    reviewed: allow && regressions > 0,
    // A missing or nonfinite measurement is never accepted by the review override.
    passed: errors === 0 && (regressions === 0 || allow),
  };
}

const fmt = (value: number, signed = false) => {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const text = value.toFixed(digits);
  return signed && value > 0 ? `+${text}` : text;
};

const change = (row: GuardRow) => {
  if (!Number.isFinite(row.baseline) || !Number.isFinite(row.value)) return "–";
  if (row.baseline === 0) return row.value === 0 ? "0%" : "n/a";
  const pct = ((row.value / row.baseline - 1) * 100).toFixed(1);
  return `${Number(pct) > 0 ? "+" : ""}${pct}%`;
};

/** The largest value still allowed by the relative tolerance and the absolute floor. */
const limit = (row: GuardRow) =>
  Number.isFinite(row.baseline) ? Math.max(row.baseline * (1 + row.tolerance), row.baseline + row.floor) : NaN;

const VERDICT: Record<GuardVerdict, string> = {
  ok: "ok",
  regressed: "REGRESSED",
  improved: "improved",
  error: "ERROR",
};

/** Prints the guard table to stdout and returns it as Markdown for the job summary. */
export function printGuardReport(report: GuardReport, meta: Record<string, unknown>): string {
  const header = ["metric", "base", "head", "change", "allowed", "verdict"];
  const lines = report.rows.map((row) => [
    row.key,
    fmt(row.baseline),
    fmt(row.value),
    change(row),
    fmt(limit(row)),
    VERDICT[row.verdict],
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((line) => line[i]!.length)));
  const row = (cells: string[]) =>
    cells.map((cell, i) => (i === 0 || i === 5 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ");
  console.log();
  console.log(row(header));
  for (const line of lines) console.log(row(line));
  for (const entry of report.rows.filter((r) => r.error)) {
    console.log(`\n${entry.key} failed: ${entry.error}`);
  }
  const summary = report.passed
    ? report.reviewed
      ? `PASS: ${report.regressions} regression(s) accepted via review (perf-reviewed label).`
      : "PASS: no guard metric regressed."
    : report.errors > 0
      ? `FAIL: ${report.regressions} regression(s), ${report.errors} error(s). Missing or invalid measurements cannot be accepted by the label.`
      : `FAIL: ${report.regressions} guard metric(s) regressed. If the increase is intended, a maintainer adds the "perf-reviewed" label and re-runs the job.`;
  console.log(`\n${summary}`);

  const md = [
    "# OpenIDEA performance guard",
    "",
    Object.entries(meta)
      .map(([k, v]) => `${k}: \`${String(v)}\``)
      .join(" · "),
    "",
    `| ${header.join(" | ")} |`,
    `| ${header.map((_, i) => (i === 0 || i === 5 ? "---" : "---:")).join(" | ")} |`,
    ...report.rows.map(
      (entry) =>
        `| ${entry.key} | ${fmt(entry.baseline)} | ${fmt(entry.value)} | ${change(entry)} | ${fmt(limit(entry))} | ${VERDICT[entry.verdict]} |`,
    ),
    "",
    ...report.rows.filter((entry) => entry.error).map((entry) => `- **${entry.key}** failed: ${entry.error}`),
    "",
    report.passed
      ? report.reviewed
        ? `**PASS** — ${report.regressions} regression(s) accepted via the \`perf-reviewed\` label; the numbers above are unchanged.`
        : "**PASS** — no guard metric regressed."
      : report.errors > 0
        ? `**FAIL** — ${report.regressions} regression(s), ${report.errors} error(s). Missing or invalid measurements cannot be accepted by the label.`
        : `**FAIL** — ${report.regressions} guard metric(s) regressed beyond tolerance and floor. If the increase is intended, a maintainer adds the \`perf-reviewed\` label and re-runs the job.`,
  ];
  return md.join("\n") + "\n";
}
