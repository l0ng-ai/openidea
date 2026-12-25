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
// A scope (`describe("…")`, `"…" when {`) is a bare line. Its tests have the same indentation, the
// scopes inside it two spaces more.
const ST_SUITE_RE = /^[\w$]+:$/;
const ST_TEST_RE = /^((?: {2})*)- (.*)$/;
const ST_TESTS_RE = /^Tests: succeeded (\d+), failed (\d+), canceled (\d+), ignored (\d+), pending (\d+)$/;
const ST_POS_RE = /\(([\p{L}\p{N}_.$-]+\.(?:scala|java|kt)):(\d+)\)\s*$/u;
/** A stack frame, or the `...` a shortened stack ends in. */
const ST_STACK_RE = /^\s*(?:at \S+\(.*\)|\.\.\.)$/;
/** What follows a stack for the exception's cause: its class, and a message of its own. */
const ST_CAUSE_RE = /^ *Cause: [\w$]+\./;
/** What the tested code logs with Play's default pattern: `[info] application - message`. */
const APP_LOG_RE = /^[a-z][\w.$]* - /;
const ST_FAILED_RE = /\*\*\* FAILED \*\*\*/;
const ST_MARKER_RE = /\s+(?:!!! (\w+) !!!|\(pending\)$)/;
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

interface Failure {
  path: string[];
  located: boolean;
}

/** A line of ScalaTest's reporter that may name a scope, or be a detail of the failure before it. */
interface ScalaLine {
  indent: number;
  text: string;
  /** The notes printed under it. */
  notes: string[];
  failure: Failure | null;
}

export function scalaParser(): TestOutputParser {
  /** The test a failure's following lines belong to, until the next test or summary line. */
  let failure: Failure | null = null;
  /** The suite MUnit is running, to name the tests its `==> X` / `+` lines report. */
  let munitSuite: string | null = null;
  /** The ScalaTest suite its `- name` lines belong to (its header prints the simple class name). */
  let scalaSuite: string | null = null;
  /** The ScalaTest scopes, outermost first. */
  let scopes: ScalaLine[] = [];
  /**
   * The ScalaTest lines since the last test that may name scopes, each deeper than the one before.
   * Only a test after them tells its scopes from the end of the previous test's failure.
   */
  let recent: ScalaLine[] = [];
  /** `recent` before an `info("…")` of several lines, until the line that ends it. */
  let beforeNote: ScalaLine[] | null = null;
  /** The indentation of the last ScalaTest test if it failed or was canceled. */
  let failedAt: number | null = null;
  /** The message of that test is being printed: a place or a stack ends it. */
  let inMessage = false;
  /** The last ScalaTest line was a stack's: a `Cause: …` with a message of its own can follow. */
  let afterStack = false;

  function munitPath(full: string) {
    if (munitSuite && full.startsWith(`${munitSuite}.`)) return [munitSuite, full.slice(munitSuite.length + 1)];
    // A compact run can start with a failure or ignore, before the suite header.
    const dot = full.lastIndexOf(".");
    return dot < 0 ? [full] : [full.slice(0, dot), full.slice(dot + 1)];
  }

  function failureLine(of: Failure, text: string): TestEvent[] {
    const events: TestEvent[] = [{ type: "output", path: of.path, line: text, failure: true }];
    if (!of.located) {
      // A JVM stack frame names the class; ScalaTest prints a bare `(File.scala:13)`.
      const pos = /^\s*at\s+/.test(text) ? null : ST_POS_RE.exec(text);
      const location =
        frameLocation(text) ?? (pos ? { path: pos[1]!, line: Number(pos[2]), resolve: "name" as const } : null);
      if (location) {
        of.located = true;
        events.push({ type: "location", path: of.path, location });
      }
    }
    return events;
  }

  /** The recent lines at `indent` or deeper name no scope: they are details of the failure before them. */
  function flushRecent(indent = 0): TestEvent[] {
    const lines = recent.filter((l) => l.indent >= indent);
    recent = recent.filter((l) => l.indent < indent);
    return lines.flatMap((l) => {
      const of = l.failure;
      l.failure = null;
      return of ? [l.text, ...l.notes].flatMap((text) => failureLine(of, text)) : [];
    });
  }

  /** Whether an `- item` line is a test, and not a line of the last failure's message. */
  function isTest(content: string, indent: number): boolean {
    if (failedAt === null || indent <= failedAt || ST_FAILED_RE.test(content)) return true;
    // Deeper than the failed test, it needs a scope of its own depth.
    return !inMessage && recent.some((l) => l.indent === indent);
  }

  return {
    end: () => flushRecent(),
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
        events.push({ type: "output", path, line: m[3]!, failure: true });
        const pos = MUNIT_POS_RE.exec(m[3]!);
        failure = { path, located: !!pos };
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
        failure = { path, located: false };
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
      const reported = scalaSuite !== null && line.startsWith("[info]");
      const indent = content.search(/\S|$/);
      if (reported && (m = ST_TEST_RE.exec(content)) && isTest(content, indent)) {
        events.push(...flushRecent(indent + 1));
        if (recent.length) scopes = [...scopes.filter((s) => s.indent < recent[0]!.indent), ...recent];
        recent = [];
        const failed = ST_FAILED_RE.test(content);
        const marker = ST_MARKER_RE.exec(content);
        const test = m[2]!.replace(failed ? ST_FAILED_RE : ST_MARKER_RE, "").trim();
        const path = [scalaSuite!, ...scopes.filter((s) => s.indent <= indent).map((s) => s.text.trim()), test];
        events.push({ type: "result", path, status: failed ? "failed" : marker ? "skipped" : "passed" });
        failure = failed ? { path, located: false } : null;
        inMessage = failed || marker?.[1] === "CANCELED";
        failedAt = inMessage ? indent : null;
        afterStack = false;
        beforeNote = null;
        return events;
      }
      if (ST_SUITE_RE.test(content) && line.startsWith("[info]")) {
        events.push(...flushRecent());
        scalaSuite = content.slice(0, -1);
        scopes = [];
        failedAt = beforeNote = null;
        inMessage = afterStack = false;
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
        events.push(...flushRecent());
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

      if (reported) {
        const stack = ST_STACK_RE.test(content);
        const place = ST_POS_RE.test(content);
        const note = !inMessage && /^ *\+ /.test(content);
        const last = recent.at(-1);
        // The reporter ends an `info` with a space; a scope can be named `+ operator`.
        if (note && content.endsWith(" ")) {
          if (last) {
            last.notes.push(content);
            return events;
          }
        } else if (beforeNote && content.endsWith(" ")) {
          recent = beforeNote;
          beforeNote = null;
        } else if (failedAt !== null && afterStack && ST_CAUSE_RE.test(content)) {
          events.push(...flushRecent());
          inMessage = true;
        } else if (inMessage || stack || ST_TEST_RE.test(content)) {
          events.push(...flushRecent());
          if (stack || place) inMessage = false;
        } else if (content.trim() && !APP_LOG_RE.test(content)) {
          if (note) beforeNote = recent;
          events.push(...flushRecent(indent));
          recent.push({ indent, text: content, notes: [], failure });
          return events;
        }
        afterStack = stack;
      }

      // A failure's details: everything that is not another test or summary line.
      if (failure) events.push(...failureLine(failure, content));
      return events;
    },
  };
}
