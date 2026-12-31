/**
 * What "Recent Tests" lists, as IDEA's popup: the tests that failed in their last run, and the runs
 * whose tests all pass by now. Kept for a day, in memory only: a configuration can hold secrets.
 */
import { create } from "zustand";
import type { RunConfig } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { runDirectory } from "./navigate";
import { frameworkFor } from "./testing";
import { isCargoDoctest } from "./testing/cargoRerun";
import { failedTestPaths } from "./testing/rerun";
import { nodeStatus, type TestNode, type TestResults } from "./testing/results";
import type { TestStatus } from "./testing/types";
import type { RunSession } from "./store";

/** The configurations of the run an entry is from. */
type Launch = Pick<RunSession, "config" | "baseConfig">;

export type RecentTest = Launch & {
  key: string;
  at: number;
  /** Where it ran. */
  folder: string;
} & (
    | { kind: "test"; path: string[]; location?: TestNode["location"] }
    /** `count`: how many tests it ran, `tests`: the ids of them and their suites. */
    | { kind: "run"; count: number; tests: ReadonlySet<string> }
  );
type FailedTest = RecentTest & { kind: "test" };

/** As `TestNode.id`. */
const idOf = (path: readonly string[]) => path.join("\u0000");
const DAY = 24 * 60 * 60 * 1000;

const failed = new Map<string, FailedTest>();
const runs = new Map<string, RecentTest & { kind: "run" }>();
/** By configuration id: the tests it was last narrowed to, and what it was narrowed from. */
const selections = new Map<string, { launch: string; base: RunConfig; paths: readonly string[][] }>();

export const useRecentTests = create<{ open: boolean }>(() => ({ open: false }));

const launchOf = (config: RunConfig) => JSON.stringify([config.args, config.env]);

/** `config` is about to run only the tests at `paths` of `base`. */
export function noteTestSelection(config: RunConfig, base: RunConfig, paths: readonly string[][]) {
  // Cargo can't select a documentation test: it is left out.
  selections.set(config.id, { launch: launchOf(config), base, paths: paths.filter((p) => !isCargoDoctest(p)) });
}

/** Whether results of one path in two runs are of one test: another folder can have a test file of the same path. */
function sameTests(a: Omit<RecentTest, "kind">, b: Pick<RecentTest, "config" | "folder">): boolean {
  if (a.folder === b.folder) return true;
  // Named by its class or import path, a test can run in its module's folder or in one above it.
  const named = [a, b].every(({ config }) => ["jvm", "go"].includes(frameworkFor(config) ?? ""));
  return named && (isSameOrInside(a.folder, b.folder) || isSameOrInside(b.folder, a.folder));
}

/**
 * Takes over the results of a finished run, or of a watch mode cycle (`outcome` null), which may
 * have run only the tests an edit affects.
 */
export function recordRecentTests(
  { config, baseConfig }: Launch,
  results: TestResults,
  outcome: { exitCode: number | null; stopped: boolean } | null,
  at = Date.now(),
) {
  for (const list of [failed, runs]) for (const [key, e] of list) if (at - e.at > DAY) list.delete(key);

  // Another launch can have the same id: Rerun Failed Tests keeps that of the run it narrows.
  const noted = selections.get(config.id);
  const selection = noted?.launch === launchOf(config) ? noted : undefined;
  // A debug session doesn't carry the base.
  baseConfig ??= selection?.base;

  const run = { config, baseConfig, at, folder: runDirectory(config.cwd) };
  const counts = results.counts();
  const failures = failedTestPaths(results);
  const passed = outcome?.exitCode === 0 && !outcome.stopped && counts.passed > 0;
  const seen = new Map<string, TestStatus | null>();
  // Its report may name a test in another way than the whole run's, or a passed one only by its file.
  if (selection && (passed || (failures.length && selection.paths.length === 1)))
    for (const path of selection.paths) seen.set(idOf(path), "passed");
  const memo = new Map<TestNode, TestStatus | null>();
  const visit = (n: TestNode) => {
    seen.set(n.id, nodeStatus(n, memo));
    n.children.forEach(visit);
  };
  results.roots.forEach(visit);

  for (const [key, e] of failed) {
    const id = idOf(e.path);
    const status = seen.get(id);
    if ((status === "passed" || status === "failed") && sameTests(e, run)) failed.delete(key);
    // The whole run passed without it: it was removed or renamed.
    else if (passed && !baseConfig && !seen.has(id) && isOf(e, config.id)) {
      failed.delete(key);
      for (const [other, r] of runs) if (r.tests.has(id) && sameTests(e, r)) runs.delete(other);
    }
  }
  for (const path of failures) {
    const key = idOf([run.folder, ...path]);
    failed.set(key, { ...run, kind: "test", key, path, location: results.node(path).location });
  }

  if (!outcome || outcome.stopped || baseConfig?.id === config.id) return;
  // Not a run that ran nothing, broke outside its tests, or only counted some of its failures.
  if ((passed || failures.length) && failures.length >= counts.failed) {
    const count = counts.passed + counts.failed;
    runs.set(config.id, { ...run, kind: "run", key: config.id, count, tests: new Set(seen.keys()) });
  } else runs.delete(config.id);
}

const isOf = (e: Launch, id: string) => e.config.id === id || e.baseConfig?.id === id;

/** Newest first. */
export function recentTests(now = Date.now()): RecentTest[] {
  const failures = [...failed.values()];
  const passed = [...runs.values()].filter(
    (r) => !failures.some((e) => isOf(e, r.config.id) || (r.tests.has(idOf(e.path)) && sameTests(e, r))),
  );
  return [...failures, ...passed].filter((e) => now - e.at <= DAY).sort((a, b) => b.at - a.at);
}

export function clearRecentTests() {
  failed.clear();
  runs.clear();
  selections.clear();
  useRecentTests.setState({ open: false });
}
