/** Unity Test Runner results: maps backend test snapshots to the shared test-results tree. */
import type { UnityTestCase, UnityTestRun } from "@/platform/ipc";
import type { TestEvent, TestLocation, TestStatus } from "./types";

function testStatus(status: UnityTestCase["status"]): Exclude<TestStatus, "running"> {
  if (status === "passed") return "passed";
  if (status === "failed") return "failed";
  return "skipped";
}

/** String and character arguments, which may hold dots and brackets. NUnit doesn't escape a quote in a class's ones. */
const LITERALS = /"[^]*?"(?=[,)])|'(?:\\.[\da-f]{0,4}|[^\\])'(?=[,)])/gi;
/** The classes of a full name up to the last one with constructor arguments: `Game.LevelTests("a.b")`. */
const FIXTURE_ARGUMENTS = /^(?:[^(\s]*\((?:[^()]|\([^()]*\))*\)(?=[.+]))+/;

/** `Namespace.Class.Method` → `[Namespace.Class, Method]`, matching C# test targets. */
export function unityTestPath(fullName: string): string[] {
  const trimmed = fullName.trim();
  if (!trimmed) return [];
  const masked = trimmed.replace(LITERALS, (literal) => "_".repeat(literal.length));
  const start = FIXTURE_ARGUMENTS.exec(masked)?.[0].length ?? 0;
  const paren = masked.indexOf("(", start);
  const dot = masked.slice(0, paren < 0 ? undefined : paren).lastIndexOf(".");
  return dot > 0 ? [trimmed.slice(0, dot), trimmed.slice(dot + 1)] : [trimmed];
}

/**
 * Test name filter selecting `paths`, or null without any. The Editor takes one filter per run and matches
 * the names that contain it, so several tests share what their class names begin with: the class itself, a
 * namespace. Other tests that match run too. The configuration's own filter (`current`) stays when it selects
 * them all and is narrower, or when only a few letters are shared. An empty filter runs the whole suite.
 */
export function unityTestFilterForPaths(paths: readonly (readonly string[])[], current = ""): string | null {
  const names = paths.filter((path) => path.length).map((path) => path.join("."));
  if (names.length <= 1) return names[0] ?? null;
  const classes = paths.filter((path) => path.length).map((path) => path[0]!);
  const shared = classes
    .reduce((prefix, name) => {
      let end = 0;
      while (end < prefix.length && prefix[end] === name[end]) end++;
      return prefix.slice(0, end);
    })
    // Half of an emoji in a string argument.
    .replace(/[\ud800-\udbff]$/, "");
  const partOfName = !/[.+(]/.test(shared) && classes.some((name) => name !== shared);
  const holds = (filter: string) => names.every((name) => name.toLowerCase().includes(filter.toLowerCase()));
  const own = current.trim();
  return own && (partOfName || own.toLowerCase().includes(shared.toLowerCase())) && holds(own) ? own : shared;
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
  private readonly failureOutput = new Map<string, string[]>();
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
      const printed = this.failureOutput.get(key) ?? [];
      this.failureOutput.set(key, printed);
      // Lines of earlier snapshots; a line repeated within one is printed as often as it is there.
      const before = [...printed];
      for (const line of [
        ...(item.message ?? "").split(/\r?\n/).filter(Boolean),
        ...(item.stackTrace ?? "").split(/\r?\n/).filter(Boolean),
      ]) {
        const at = before.indexOf(line);
        if (at >= 0) {
          before.splice(at, 1);
          continue;
        }
        printed.push(line);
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
