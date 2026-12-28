/** `cargo test` (libtest) and `cargo nextest` output. */
import { parseDuration, type TestEvent, type TestOutputParser } from "./types";

// `     Running unittests src/lib.rs (target/debug/deps/app-1a2b3c4d5e6f7a8b)`
const RUNNING_RE = /^\s+Running (?:unittests )?(.+?) \((.+)\)$/;
const EXECUTABLE_RE = /([^\\/]+)-([0-9a-f]+)(?:\.\w+)?$/;
const DOCTESTS_RE = /^\s*Doc-tests (\S+)/;
/** In a workspace, after a binary with failures; a package alone has no `-p`. */
const FAILED_TARGET_RE = /^error: (?:test|bench) failed, to rerun pass [`'](-p \S+ --[a-z]+(?: \S+)?)[`']/;
/** What libtest appends to the name of a test that isn't run plainly; `compile` ones are doctests. */
const MODE_RE = / - (?:should panic|compile fail|compile)$/;
/** A benchmark ends with its measurement: `bench:         176.28 ns/iter (+/- 7.05)`. */
const TEST_RE = /^test (.+?) \.\.\. (ok|FAILED|ignored|bench: .+)(?:,.*)?(?:\s+<([\d.]+s)>)?$/;
const FAILURE_HEADER_RE = /^---- (.+?) (?:stdout|stderr) ----$/;
// Rust ≥ 1.73: `thread 'x' panicked at src/lib.rs:10:5:`; older: `panicked at 'msg', src/lib.rs:10:5`.
const PANIC_RE = /panicked at (?:'.*', |".*", )?([^\s:'"][^:'"]*):(\d+):(\d+)/;
const SUMMARY_RE =
  /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;.*?(?:finished in ([\d.]+s))?$/;
/**
 * Status, duration, stress iteration, counter, binary id, test name. The status of a last attempt that failed is
 * worded as that of one about to be retried; only its counter has digits (`(3/8)`, not `(───)`).
 */
const NEXTEST_RE =
  /^\s*(TRY \d+ [A-Z+]+(?: \d+)?|SKIP|PASS|LEAK|TIMEOUT-PASS|SLOW(?: \+ LEAK|\+TMPASS)?|FLAKY \d+\/\d+|FAIL(?: \+ LEAK)?|LEAK-FAIL|XFAIL|TIMEOUT|SIG[A-Z\d]+|ABORT(?: SIG \d+)?|FLKY-FL \d+\/\d+)\s+\[\s*([\d.]+s)?\]\s+(?:\[\s*\d+(?:\/\d+)?\]\s+)?(?:\(([^)]*)\)\s+)?(\S+)\s+(.+)$/;
const NEXTEST_PASSED_RE = /^(?:(?:TRY \d+ )?PASS|LEAK|TIMEOUT-PASS|SLOW.*|FLAKY.*)$/;
/** Follows the `TRY 2 PASS` of a test with `flaky-result = "fail"`. */
const NEXTEST_FLAKY_FAIL_RE = /^\s*- test configured to fail if flaky$/;
/** `8 tests run`, `3/8 tests run` after a failure that stopped the run; a stress run counts iterations instead. */
const NEXTEST_SUMMARY_RE = /^\s*Summary \[\s*([\d.]+s)\]\s+\d+(?:\/\d+)? (?:tests? run: (.+)|stress run .+)$/;

export function cargoParser(): TestOutputParser {
  let suite: string | null = null;
  let failure: string[] | null = null;
  const totals = { passed: 0, failed: 0, skipped: 0, durationMs: 0 };

  /** The test binary running now, and the root of each one that ran. */
  let binary: { file: string; executable: string } | null = null;
  const roots = new Map<string, string>();
  /** nextest printed its summary: the results it repeats below are final. */
  let summarized = false;
  /** The test of nextest's last result line. */
  let reported: string[] | null = null;

  const pathOf = (name: string) => {
    // `cargo bench` pads the names to one width, before the mode.
    const parts = name.replace(MODE_RE, "").trimEnd().split("::");
    return suite ? [suite, ...parts] : parts;
  };

  /** `src/lib.rs (crate)`: the file alone is the same in every crate. The executable's hash tells equal ones apart. */
  const rootOf = (file: string, executable: string) => {
    const exe = EXECUTABLE_RE.exec(executable);
    if (!exe) return file;
    const used = new Set(roots.values());
    const root = `${file} (${exe[1]})`;
    return used.has(root) ? `${file} (${exe[1]}-${exe[2]})` : root;
  };

  return {
    feed(line) {
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;
      if ((m = RUNNING_RE.exec(line))) {
        binary = { file: m[1]!, executable: m[2]! };
        suite = roots.get(binary.executable) ?? rootOf(binary.file, binary.executable);
        roots.set(binary.executable, suite);
        failure = null;
      } else if ((m = FAILED_TARGET_RE.exec(line))) {
        failure = null;
        if (binary && suite) {
          const into = `${binary.file} (${m[1]})`;
          events.push({ type: "move", from: [suite], into: [into] });
          roots.set(binary.executable, into);
          suite = into;
        }
      } else if ((m = DOCTESTS_RE.exec(line))) {
        suite = `Doc-tests ${m[1]}`;
        binary = null;
        failure = null;
      } else if ((m = TEST_RE.exec(line))) {
        const benchmark = m[2]!.startsWith("bench");
        const status = m[2] === "ok" || benchmark ? "passed" : m[2] === "FAILED" ? "failed" : "skipped";
        const path = pathOf(m[1]!);
        events.push({ type: "result", path, status, durationMs: parseDuration(m[3]) });
        if (benchmark) events.push({ type: "output", path, line });
      } else if ((m = FAILURE_HEADER_RE.exec(line))) {
        failure = pathOf(m[1]!);
      } else if ((m = SUMMARY_RE.exec(line))) {
        failure = null;
        totals.passed += Number(m[1]);
        totals.failed += Number(m[2]);
        totals.skipped += Number(m[3]);
        totals.durationMs += parseDuration(m[4]) ?? 0;
        events.push({ type: "summary", ...totals });
      } else if ((m = NEXTEST_RE.exec(line))) {
        const status = m[1] === "SKIP" ? "skipped" : NEXTEST_PASSED_RE.test(m[1]!) ? "passed" : "failed";
        const willRetry = m[1]!.startsWith("TRY") && status === "failed" && !summarized && !/\d/.test(m[3] ?? "");
        reported = [m[4]!, ...m[5]!.split("::")];
        if (!willRetry) events.push({ type: "result", path: reported, status, durationMs: parseDuration(m[2]) });
      } else if (reported && NEXTEST_FLAKY_FAIL_RE.test(line)) {
        events.push({ type: "result", path: reported, status: "failed" });
      } else if ((m = NEXTEST_SUMMARY_RE.exec(line))) {
        summarized = true;
        const durationMs = parseDuration(m[1]);
        const counts = m[2];
        if (counts) {
          const count = (outcome: string) => Number(new RegExp(`(\\d+) ${outcome}`).exec(counts)?.[1] ?? 0);
          const failed = count("failed") + count("exec failed") + count("timed out");
          events.push({ type: "summary", durationMs, passed: count("passed"), failed, skipped: count("skipped") });
        } else {
          events.push({ type: "summary", durationMs });
        }
      } else if (failure) {
        if (line === "failures:" || line.startsWith("failures:")) {
          failure = null;
        } else {
          events.push({ type: "output", path: failure, line });
          const p = PANIC_RE.exec(line);
          if (p) {
            events.push({
              type: "location",
              path: failure,
              location: { path: p[1]!, line: Number(p[2]), col: Number(p[3]), resolve: "path" },
            });
          }
        }
      }
      return events;
    },
  };
}
