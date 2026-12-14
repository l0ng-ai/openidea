/**
 * Scala tests run through sbt, which reports through three test frameworks into one stream:
 * ScalaTest's stdout reporter (`[info]` lines, `- name` per test), MUnit's console (`==> X` /
 * `==> i` per test, `Test run …` per suite) and junit-interface's JUnit bridge (`Test <class>.<method>
 * failed: …`, failures only at the default verbosity). sbt's own `Failed: Total …` line aggregates
 * the whole run. Lines arrive with ANSI escapes already stripped; the sbt log-level prefix is not.
 */
import { jvmFrameTarget } from "../links";
import { type TestEvent, type TestLocation, type TestOutputParser } from "./types";

/** Strips a sbt log-level prefix (`[info] `, `[error] `, …); MUnit writes its own lines without one. */
const PREFIX_RE = /^\[(?:info|warn|error|success|debug)\] ?/;

// ScalaTest's stdout reporter: a suite header (`CalcSpec:`), one `- name` line per test, and a
// summary. The suite name is the simple class name; the failure site is printed as `(File.scala:13)`.
const ST_SUITE_RE = /^[\w$]+:$/;
const ST_TESTS_RE = /^Tests: succeeded (\d+), failed (\d+), canceled (\d+), ignored (\d+), pending (\d+)$/;
const ST_POS_RE = /\(([\w.$-]+\.(?:scala|java|kt)):(\d+)\)\s*$/;
const ST_FAILED_RE = /\*\*\* FAILED \*\*\*/;
const ST_MARKER_RE = /\s+!!! (\w+) !!!/;
// The reporter's closing lines after the last test (`Run completed in …`, the counts, the verdict).
const ST_BOILERPLATE_RE =
  /^(?:Run completed in |Total number of tests run:|Suites: completed|All tests passed\.|\*\*\* \d+ TESTS? FAILED \*\*\*)/;

// MUnit's console: a suite's run (`Test run <suite> started` / `finished: <counts>`), and a line
// per failing (`==> X`) and ignored/skipped (`==> i`, `==> s`) test. A passing test gets a
// `  + name` line in debug log mode or in the compact reporter used by older MUnit releases.
const MUNIT_HEADER_RE = /^([\w$]+(?:\.[\w$]+)*):$/;
const MUNIT_START_RE = /^Test run (.+) started$/;
const MUNIT_FINISHED_RE = /^Test run (.+) finished: (\d+) failed, (\d+) ignored, (\d+) total(?: ([\d.]+)s)?$/;
const MUNIT_FAIL_RE = /^==> X (.+?) +([\d.]+)s (.*)$/;
const MUNIT_SKIP_RE = /^==> ([is]) (.+?)(?: (?:ignored|PENDING))?(?: ([\d.]+)s)?$/;
const MUNIT_PASS_RE = /^ {2}\+ (.+?) ([\d.]+)s$/;
const MUNIT_POS_RE = /(?:^|:\s+)((?:[A-Za-z]:)?[^:\r\n]+\.(?:scala|java|kt)):(\d+)(?:\s|$)/;

// junit-interface: a failure (`Test <class>.<method> failed: <message>, took <N> sec`) and its
// stack, or an ignored test. Passing tests print nothing at the default verbosity.
const JUNIT_FAIL_RE = /^Test (.+?) failed: (.*)$/;
const JUNIT_IGNORE_RE = /^Test (.+?) ignored$/;
const JUNIT_TOOK_RE = /,\s*took\s+([\d.]+) sec\s*$/;

// sbt's aggregate summary, printed after the run (its `Total` counts run tests, not ignored).
const SBT_SUMMARY_RE =
  /^(?:Passed|Failed): Total (\d+), Failed (\d+), Errors (\d+), Passed (\d+)(?:, Ignored (\d+))?(?:, Skipped (\d+))?$/;

/** The project code frame of a JVM stack trace line, past library frames; null when there is none. */
function frameLocation(line: string): TestLocation | null {
  if (!/^\s*at\s+/.test(line)) return null;
  const m = /([\w$]+(?:\.[\w$]+)*)\.([\w$<>-]+)\(([\w$.-]+\.(?:java|kt|kts|scala|groovy)):(\d+)\)/.exec(line);
  if (!m) return null;
  if (
    /^\s*at\s+(?:\S*\/)?(?:org\.junit|junit\.|org\.opentest4j|org\.testng|org\.scalatest|munit|kotlin\.|jdk\.internal|java\.|javax\.|sun\.|org\.gradle|scala\.)/.test(
      line,
    )
  )
    return null;
  return jvmFrameTarget(m[1]!, m[3]!, Number(m[4]));
}

export function scalaParser(): TestOutputParser {
  /** The test a failure's following lines belong to, until the next test or summary line. */
  let failure: string[] | null = null;
  let located = false;
  /** The suite MUnit is running, to name the tests its `==> X` / `+` lines report. */
  let munitSuite: string | null = null;
  /** The ScalaTest suite its `- name` lines belong to (its header prints the simple class name). */
  let scalaSuite: string | null = null;

  function munitPath(full: string) {
    if (munitSuite && full.startsWith(`${munitSuite}.`)) return [munitSuite, full.slice(munitSuite.length + 1)];
    // A compact run can start with a failure or ignore, before the suite header.
    const dot = full.lastIndexOf(".");
    return dot < 0 ? [full] : [full.slice(0, dot), full.slice(dot + 1)];
  }

  return {
    feed(line) {
      const content = line.replace(PREFIX_RE, "");
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;

      // MUnit's suite boundaries and per-test lines.
      if ((m = MUNIT_START_RE.exec(content)) || (m = MUNIT_HEADER_RE.exec(line))) {
        munitSuite = m[1]!;
        failure = null;
        return events;
      }
      if ((m = MUNIT_FINISHED_RE.exec(content))) {
        const path = [m[1]!];
        const failed = Number(m[2]);
        const ignored = Number(m[3]);
        const total = Number(m[4]);
        const durationMs = m[5] ? Number(m[5]) * 1000 : undefined;
        events.push({
          type: "result",
          path,
          status: failed > 0 ? "failed" : ignored === total && total > 0 ? "skipped" : "passed",
          ...(durationMs === undefined ? {} : { durationMs }),
        });
        munitSuite = null;
        failure = null;
        return events;
      }
      if ((m = MUNIT_FAIL_RE.exec(content))) {
        const path = munitPath(m[1]!);
        events.push({ type: "result", path, status: "failed", durationMs: Number(m[2]) * 1000 });
        failure = path;
        events.push({ type: "output", path, line: m[3]!, failure: true });
        const pos = MUNIT_POS_RE.exec(m[3]!);
        located = !!pos;
        if (pos)
          events.push({ type: "location", path, location: { path: pos[1]!, line: Number(pos[2]), resolve: "path" } });
        return events;
      }
      if ((m = MUNIT_SKIP_RE.exec(content))) {
        const path = munitPath(m[2]!);
        events.push({
          type: "result",
          path,
          status: "skipped",
          ...(m[3] ? { durationMs: Number(m[3]) * 1000 } : {}),
        });
        failure = null;
        return events;
      }
      if ((m = MUNIT_PASS_RE.exec(content)) && munitSuite) {
        events.push({ type: "result", path: [munitSuite, m[1]!], status: "passed", durationMs: Number(m[2]) * 1000 });
        failure = null;
        return events;
      }

      // junit-interface's failure and ignored lines.
      if ((m = JUNIT_FAIL_RE.exec(content))) {
        const dot = m[1]!.lastIndexOf(".");
        const path = dot < 0 ? [m[1]!] : [m[1]!.slice(0, dot), m[1]!.slice(dot + 1)];
        const took = JUNIT_TOOK_RE.exec(m[2]!);
        events.push({
          type: "result",
          path,
          status: "failed",
          ...(took ? { durationMs: Number(took[1]) * 1000 } : {}),
        });
        // The failure's own message (past the `, took … sec` suffix) is the first detail line.
        const message = m[2]!.replace(JUNIT_TOOK_RE, "").trim();
        if (message) events.push({ type: "output", path, line: message, failure: true });
        failure = path;
        located = false;
        return events;
      }
      if ((m = JUNIT_IGNORE_RE.exec(content))) {
        const dot = m[1]!.lastIndexOf(".");
        const path = dot < 0 ? [m[1]!] : [m[1]!.slice(0, dot), m[1]!.slice(dot + 1)];
        events.push({ type: "result", path, status: "skipped" });
        failure = null;
        return events;
      }

      // ScalaTest's per-test lines and suite header. Its reporter logs through sbt (`[info] …`);
      // the prefix keeps a raw MUnit diff line (`- item`) from reading as a test.
      if (scalaSuite && content.startsWith("- ") && line.startsWith("[info]")) {
        const name = content.slice(2);
        const failed = ST_FAILED_RE.test(content);
        const marker = ST_MARKER_RE.exec(content);
        const test = (failed ? name.replace(ST_FAILED_RE, "") : marker ? name.replace(ST_MARKER_RE, "") : name).trim();
        const path = [scalaSuite, test];
        const status = failed ? "failed" : marker ? "skipped" : "passed";
        events.push({ type: "result", path, status });
        failure = failed ? path : null;
        located = false;
        return events;
      }
      if (ST_SUITE_RE.test(content) && line.startsWith("[info]")) {
        scalaSuite = content.slice(0, -1);
        failure = null;
        return events;
      }
      if ((m = ST_TESTS_RE.exec(content))) {
        const canceled = Number(m[3]);
        const ignored = Number(m[4]);
        const pending = Number(m[5]);
        events.push({
          type: "summary",
          passed: Number(m[1]),
          failed: Number(m[2]),
          skipped: ignored + canceled + pending,
        });
        failure = null;
        return events;
      }

      // ScalaTest's reporter boilerplate after the last test: not the failure's own output.
      if (ST_BOILERPLATE_RE.test(content)) {
        scalaSuite = null;
        failure = null;
        return events;
      }

      // sbt's aggregate summary.
      if ((m = SBT_SUMMARY_RE.exec(content))) {
        munitSuite = scalaSuite = null;
        events.push({
          type: "summary",
          passed: Number(m[4]),
          failed: Number(m[2]) + Number(m[3]),
          skipped: Number(m[5] ?? 0) + Number(m[6] ?? 0),
        });
        failure = null;
        return events;
      }

      // A failure's details: everything that is not another test or summary line.
      if (failure) {
        events.push({ type: "output", path: failure, line: content, failure: true });
        if (!located) {
          // A JVM stack frame names the class; ScalaTest prints a bare `(File.scala:13)`.
          const pos = /^\s*at\s+/.test(content) ? null : ST_POS_RE.exec(content);
          const location =
            frameLocation(content) ?? (pos ? { path: pos[1]!, line: Number(pos[2]), resolve: "name" as const } : null);
          if (location) {
            located = true;
            events.push({ type: "location", path: failure, location });
          }
        }
      }
      return events;
    },
  };
}
