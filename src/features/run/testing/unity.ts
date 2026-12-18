/** Unity Test Runner results: maps backend test snapshots to the shared test-results tree. */
import type { UnityTestCase, UnityTestRun } from "@/platform/ipc";
import type { TestEvent, TestLocation, TestStatus } from "./types";

function testStatus(status: UnityTestCase["status"]): Exclude<TestStatus, "running"> {
  if (status === "passed") return "passed";
  if (status === "failed") return "failed";
  return "skipped";
}

/** `Namespace.Class.Method` → `[Namespace.Class, Method]`, matching C# test targets. */
export function unityTestPath(fullName: string): string[] {
  const trimmed = fullName.trim();
  if (!trimmed) return [];
  const paren = trimmed.indexOf("(");
  const head = paren < 0 ? trimmed : trimmed.slice(0, paren);
  const dot = head.lastIndexOf(".");
  return dot > 0 ? [head.slice(0, dot), trimmed.slice(dot + 1)] : [trimmed];
}

/** Test name filter selecting `paths` (Unity's `testName` filter matches names containing the text). */
export function unityTestFilterForPaths(paths: readonly (readonly string[])[]): string | null {
  const nonEmpty = paths.filter((path) => path.length);
  if (!nonEmpty.length) return null;
  const names = nonEmpty.map((path) => path.join("."));
  if (names.length === 1) return names[0]!;
  const segments = names.map((name) => name.split("."));
  const common: string[] = [];
  for (let i = 0; ; i++) {
    const part = segments[0]![i];
    if (part === undefined || !segments.every((segmentsOfName) => segmentsOfName[i] === part)) break;
    common.push(part);
  }
  return common.length ? common.join(".") : names[0]!;
}

function locationOf(location: NonNullable<UnityTestCase["location"]>, root: string | null): TestLocation {
  const absolute = location.file.replace(/\\/g, "/");
  const base = root?.replace(/\\/g, "/").replace(/\/+$/, "");
  const relative = base && absolute.startsWith(`${base}/`) ? absolute.slice(base.length + 1) : location.file;
  return { path: relative, line: location.line, col: location.column, resolve: "path" };
}

/**
 * Incrementally folds a Unity test run's snapshots into test events: a poll that reports only
 * the tests finished so far adds their results as they arrive, and the final snapshot ends the tree.
 */
export class UnityTestRunEvents {
  private readonly applied = new Map<string, string>();
  private readonly failureOutput = new Map<string, Set<string>>();
  private ended = false;

  constructor(private readonly root: string | null) {}

  apply(run: UnityTestRun): TestEvent[] {
    const events: TestEvent[] = [];
    const seen = new Map<string, number>();
    for (const item of run.results) {
      if (!item.fullName.trim()) continue;
      const occurrence = seen.get(item.fullName) ?? 0;
      seen.set(item.fullName, occurrence + 1);
      const key = occurrence ? `${item.fullName}\u0000${occurrence}` : item.fullName;
      const signature = JSON.stringify([item.status, item.durationMs, item.message, item.stackTrace, item.location]);
      const changed = this.applied.get(key) !== signature;
      if (changed) {
        this.applied.set(key, signature);
        const path = unityTestPath(item.fullName);
        if (!path.length) continue;
        events.push({ type: "start", path });
        events.push({ type: "result", path, status: testStatus(item.status), durationMs: item.durationMs });
        if (item.location) events.push({ type: "location", path, location: locationOf(item.location, this.root) });
      }
      if (item.status !== "failed") continue;
      const path = unityTestPath(item.fullName);
      if (!path.length) continue;
      const printed = this.failureOutput.get(key) ?? new Set<string>();
      this.failureOutput.set(key, printed);
      for (const line of [
        ...(item.message ?? "").split(/\r?\n/).filter(Boolean),
        ...(item.stackTrace ?? "").split(/\r?\n/).filter(Boolean),
      ]) {
        if (printed.has(line)) continue;
        printed.add(line);
        events.push({ type: "output", path, line, failure: true });
      }
    }
    if (run.status !== "running" && !this.ended) {
      this.ended = true;
      events.push({
        type: "summary",
        passed: run.summary.passed,
        failed: run.summary.failed,
        skipped: run.summary.skipped,
        durationMs: run.durationMs,
      });
      events.push({ type: "end" });
    }
    return events;
  }
}
