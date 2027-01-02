/** `cargo test` (libtest) and `cargo nextest` output. */
import { parseDuration, type TestEvent, type TestLocation, type TestOutputParser } from "./types";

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
/**
 * With `--nocapture --test-threads=1` the test prints between its name and its status, which then ends the last line
 * it printed: `test a ... hello`, `ok`. A panic goes to stderr and breaks the line as well.
 */
const STARTED_RE = /^test ([^\s/\\]+(?:\s+- should panic)?|\S.* \(line \d+\).*?)\s* \.\.\.(?: (.*))?$/;
const STATUS_RE = /^(.*?)(ok|FAILED(?: \(time limit exceeded\))?|ignored|bench: .+)(?:\s+<([\d.]+s)>)?$/;
/**
 * With `--nocapture` alone, a result comes right after what another test printed without a line break. Only a name in
 * a module tells it from other text: `latest news ... ok`.
 */
const GLUED_RE = /test (\S+::\S+(?: - should panic)?) \.\.\. (ok|FAILED|ignored)(?:, .*)?(?:\s+<([\d.]+s)>)?$/;
const BINARY_START_RE = /^running (\d+) tests?(?: \(shuffle seed: \d+\))?$/;
const FAILURES_RE = /^failures(?: \(time limit exceeded\))?:/;
const FAILURE_HEADER_RE = /^---- (.+?) (?:stdout|stderr) ----$/;
// Rust ≥ 1.73: `thread 'x' panicked at src/lib.rs:10:5:`; older: `panicked at 'msg', src/lib.rs:10:5`.
const PANIC_RE = /panicked at (?:'.*', |".*", )?([^\s:'"][^:'"]*):(\d+):(\d+)/;
const SUMMARY_RE =
  /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;(?: (\d+) measured;)?.*?(?:finished in ([\d.]+s))?$/;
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
  /** How many tests libtest announced, until it sums them up. */
  let running = 0;
  /** cargo started the next binary, whose `running N tests` is not a test's own output. */
  let announced = false;
  /**
   * The test that prints without capture. Its status is the last line before the next test that is one, or else that
   * ends like one; `held` is that line and the blank ones after it, until another line shows that the test printed it.
   */
  let open: {
    name: string;
    path: string[];
    status: RegExpExecArray | null;
    held: string[];
    location?: TestLocation;
    /** `location` is of a panic in the test's own thread. */
    own?: boolean;
  } | null = null;
  /** Paths of the running binary's tests by the names its `failures:` list has. */
  const named = new Map<string, string[]>();
  /** Inside a `failures:` list, which names every failed test. */
  let listing = false;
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
    const plain = name.replace(MODE_RE, "").trimEnd();
    const parts = plain.split("::");
    const path = suite ? [suite, ...parts] : parts;
    named.set(plain, path);
    return path;
  };

  /** `src/lib.rs (crate)`: the file alone is the same in every crate. The executable's hash tells equal ones apart. */
  const rootOf = (file: string, executable: string) => {
    const exe = EXECUTABLE_RE.exec(executable);
    if (!exe) return file;
    const used = new Set(roots.values());
    const root = `${file} (${exe[1]})`;
    return used.has(root) ? `${file} (${exe[1]}-${exe[2]})` : root;
  };

  const resultOf = (path: string[], outcome: string, duration: string | undefined) => {
    const status = outcome.startsWith("FAILED") ? "failed" : outcome === "ignored" ? "skipped" : "passed";
    return { type: "result" as const, path, status, durationMs: parseDuration(duration) } satisfies TestEvent;
  };

  const countOf = (summary: RegExpExecArray) => summary.slice(1, 5).reduce((sum, count) => sum + Number(count ?? 0), 0);

  const locationOf = (line: string): TestLocation | undefined => {
    const p = PANIC_RE.exec(line);
    return p ? { path: p[1]!, line: Number(p[2]), col: Number(p[3]), resolve: "path" } : undefined;
  };

  const outputOf = (path: string[], lines: string[]) =>
    lines.map((line): TestEvent => ({ type: "output", path, line }));

  /** A line printed while a test is open. */
  const printed = (test: NonNullable<typeof open>, line: string): TestEvent[] => {
    const location = locationOf(line);
    const own = line.startsWith(`thread '${test.name}'`);
    if (location && (own || !test.own)) Object.assign(test, { location, own });
    const found = STATUS_RE.exec(line);
    // With other text it may be another test's line. A failure read as a pass shows in the `failures:` list.
    const passes = test.status?.[1] === "" && test.status[2] === "ok";
    const status = found?.[1] && passes ? null : found;
    if (!status && !line && test.held.length) {
      test.held.push(line);
      return [];
    }
    const lines = test.held;
    test.held = status ? [line] : [];
    if (status) test.status = status;
    else lines.push(line);
    return outputOf(test.path, lines);
  };

  /** What follows an open test begins: its last status is final. */
  const close = (): TestEvent[] => {
    const test = open;
    open = null;
    if (!test?.status) return [];
    const [line, before, outcome, duration] = test.status;
    const result = resultOf(test.path, outcome!, duration);
    const last = outcome!.startsWith("bench") ? line : before!;
    const events = [...outputOf(test.path, test.held.length && last ? [last] : []), result];
    if (test.location && result.status === "failed")
      events.push({ type: "location", path: test.path, location: test.location });
    return events;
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
        announced = true;
      } else if ((m = FAILED_TARGET_RE.exec(line))) {
        failure = null;
        if (binary && suite) {
          const into = `${binary.file} (${m[1]})`;
          events.push({ type: "move", from: [suite], into: [into] });
          for (const [name, path] of named) if (path[0] === suite) named.set(name, [into, ...path.slice(1)]);
          if (open) open.path = named.get(open.name) ?? open.path;
          roots.set(binary.executable, into);
          suite = into;
        }
      } else if ((m = DOCTESTS_RE.exec(line))) {
        suite = `Doc-tests ${m[1]}`;
        binary = null;
        failure = null;
        announced = true;
      } else if ((m = TEST_RE.exec(line))) {
        if (open?.status) events.push(...close());
        const path = pathOf(m[1]!);
        events.push(resultOf(path, m[2]!, m[3]));
        if (m[2]!.startsWith("bench")) events.push({ type: "output", path, line });
      } else if (!failure && (!open || announced) && (m = BINARY_START_RE.exec(line))) {
        // An open test ended the binary before: it has no status.
        if (open) events.push(...outputOf(open.path, open.held));
        open = null;
        running = Number(m[1]);
        announced = false;
        listing = false;
        named.clear();
      } else if (running && !failure && (!open || open.status) && (m = STARTED_RE.exec(line))) {
        events.push(...close());
        const path = pathOf(m[1]!);
        open = { name: m[1]!.replace(MODE_RE, "").trimEnd(), path, status: null, held: [] };
        events.push({ type: "start", path });
        if (m[2]) events.push(...printed(open, m[2]));
      } else if (running && !failure && (!open || open.status) && (m = GLUED_RE.exec(line))) {
        events.push(...close());
        events.push(resultOf(pathOf(m[1]!), m[2]!, m[3]));
      } else if ((m = FAILURE_HEADER_RE.exec(line))) {
        events.push(...close());
        failure = named.get(m[1]!) ?? pathOf(m[1]!);
        listing = false;
      } else if ((m = SUMMARY_RE.exec(line)) && (!open || open.status || countOf(m) === running)) {
        events.push(...close());
        failure = null;
        running = 0;
        listing = false;
        totals.passed += Number(m[1]);
        totals.failed += Number(m[2]);
        totals.skipped += Number(m[3]);
        totals.durationMs += parseDuration(m[5]) ?? 0;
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
      } else if (open?.status && line === "successes:") {
        events.push(...close());
      } else if (FAILURES_RE.test(line)) {
        if (open && !open.status) events.push(...printed(open, line));
        else events.push(...close());
        failure = null;
        listing = true;
      } else if (listing && !failure && named.has(line.trim())) {
        // Another status was read for it when the test printed one itself, or none in the output of other tests.
        events.push({ type: "result", path: named.get(line.trim())!, status: "failed" });
      } else if (failure) {
        events.push({ type: "output", path: failure, line });
        const location = locationOf(line);
        if (location) events.push({ type: "location", path: failure, location });
      } else if (open) {
        events.push(...printed(open, line));
      }
      return events;
    },
    clearOutput() {
      if (open) open.held = [];
    },
    end: () => (open ? outputOf(open.path, open.held) : []),
  };
}
