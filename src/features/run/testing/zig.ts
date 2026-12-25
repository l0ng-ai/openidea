/** `zig test` (the runner's progress lines) and `zig build test` (failure blocks from the build runner). */
import { MAX_LINE_LENGTH } from "../console";
import type { Comparison } from "./comparison";
import type { TestEvent, TestOutputParser } from "./types";
import { MAX_LINES, zigComparison } from "./zigComparison";

// `1/3 tally.test.total adds the prices...OK` — the status lands here when the test printed nothing.
const PROGRESS_RE = /^(\d+)\/(\d+)\s+(.+?)\.\.\.(.*)$/;
// `…/src/tally.zig:22:5: 0x… in test.total of nothing is zero (test)` — error-return trace frames.
const FRAME_RE = /^\s*(.+\.zig):(\d+):(\d+): 0x[0-9a-fA-F]+ in /;
// Any frame with a position, a C one too: the next line is its source.
const POSITION_RE = /^\s*.+:\d+:\d+: 0x[0-9a-fA-F]+ in /;
const SUMMARY_RE = /^(\d+) passed(?:; (\d+) skipped)?(?:; (\d+) failed)?\.?$/;
const BUILD_SUMMARY_RE = /^Build Summary: .*?(\d+)\/\d+ tests passed(?: \((\d+) failed\))?/;
// The frame of a test itself, a doctest or an unnamed one too.
const TEST_FRAME_RE = / in (decltest\..+|test\..+|test_\d+) \([^()]*\)$/;
// The build runner's indent of a failed test's output.
const BLOCK_INDENT_RE = /^ {7}/;
const STEP_RE = /^\s*\+- run [^()]*?(\d+) pass(?:, (\d+) skip)?(?:, (\d+) fail)? \(\d+ total\)/;
// The runner's last line, after the last test's status.
const END_RE = /^(?:All (\d+) tests passed|(\d+) passed; (\d+) skipped; (\d+) failed)\.$/;
// `[SafeAllocator] (err): leaked [addr: …` — printed after the status of a test that leaked.
const LEAK_RE = /^\[\w+\] \(err\): .*\bleaked\b/;
const BARE_STATUS_RE = /^(?:OK|SKIP|FAIL \(.*\))$/;
const FAILED_RE = /^error: '(.+)' failed:$/;
// Frames inside the toolchain's standard library (`<zig>/lib/std/…`; stage3 builds `/lib/zig/std/…`).
const STD_LIB_RE = /\/lib\/(?:zig\/)?std\//;

interface Frame {
  path: string;
  line: number;
  col: number;
}

interface Awaiting {
  path: string[];
  frames: Frame[];
  /** The lines as printed, for the assertion's values. */
  printed: string[];
}

/** A `zig build` failure block. */
interface Block extends Awaiting {
  fullName: string;
  /** The previous line was a stack frame, so this one is its source line. */
  afterFrame: boolean;
  comparison: Comparison | null;
}

interface Status {
  status: "passed" | "skipped" | "failed";
  /** What the test printed before the status on its line. */
  output: string;
}

interface Running extends Awaiting {
  index: number;
  total: number;
  /** The last line that ended like a status: the test's own print, unless the runner moves on after it. */
  status: Status | null;
  /** That line's index in `printed`. */
  statusAt: number;
  /** That line, until it is known whether it belongs to the output. */
  held: string | null;
  /** A stack trace followed the status. */
  tracing: boolean;
  /** The previous line was a stack frame, so this one is its source line. */
  afterFrame: boolean;
  /** A trace came right after `FAIL (…)`: a late line of stdout must not replace the failure. */
  confirmed: boolean;
  /** Frames from here on are where leaked memory was allocated. */
  leaked: boolean;
}

/** `tally.test.total adds the prices` → module `tally`, name `total adds the prices` (the last `.test.` wins). */
function splitName(full: string): { stem: string | null; name: string } {
  const at = full.lastIndexOf(".test.");
  return at < 0 ? { stem: null, name: full } : { stem: full.slice(0, at), name: full.slice(at + 6) };
}

/**
 * The runner writes the status right after whatever the test printed, on the same line
 * (`…boomOK`) or, when the print ended in a newline, alone on the next one. A test can print
 * a line that ends the same way, so only the last one before the next test counts.
 */
function statusOf(text: string): Status | null {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed.endsWith("OK")) return { status: "passed", output: trimmed.slice(0, -2) };
  if (trimmed.endsWith("SKIP")) return { status: "skipped", output: trimmed.slice(0, -4) };
  const failed = /^(.*)FAIL \(.*\)$/.exec(trimmed);
  return failed ? { status: "failed", output: failed[1]! } : null;
}

export function zigParser(): TestOutputParser {
  let pending: Running | null = null;
  let block: Block | null = null;
  // The console cut this line, so the values in it and before it can't be put together.
  let longLine = false;

  const pathOf = (stem: string | null, name: string) => (stem ? [stem, name] : [name]);
  const location = (events: TestEvent[], path: string[], frames: Frame[]) => {
    // The error originates in the first non-library frame; the outermost is the fallback.
    const frame = frames.find((f) => !STD_LIB_RE.test(f.path)) ?? frames[frames.length - 1];
    if (frame)
      events.push({
        type: "location",
        path,
        location: { path: frame.path, line: frame.line, col: frame.col, resolve: "path" },
      });
  };
  const failed = (events: TestEvent[], path: string[], comparison: Comparison | null) =>
    events.push({ type: "result", path, status: "failed", ...(comparison ? { comparison } : {}) });
  /** Keeps `line` for the assertion's values; returns how many lines before it were dropped. */
  const remember = (test: Awaiting, line: string): number => {
    const dropped = longLine ? test.printed.length : test.printed.length < 2 * MAX_LINES ? 0 : MAX_LINES;
    if (dropped) test.printed.splice(0, dropped);
    if (!longLine) test.printed.push(line);
    return dropped;
  };
  const print = (events: TestEvent[], path: string[], line: string) => {
    if (line) events.push({ type: "output", path, line });
  };
  /** A line of the running test: its output, its status, or the trace after the status. */
  const running = (events: TestEvent[], test: Running, line: string) => {
    const source = test.afterFrame;
    test.afterFrame = false;
    const status = test.confirmed || (source && !BARE_STATUS_RE.test(line)) ? null : statusOf(line);
    const frame = POSITION_RE.test(line);
    const leak = test.status !== null && LEAK_RE.test(line);
    if (test.status && test.held !== null) {
      print(events, test.path, frame || leak ? test.status.output : test.held);
      test.held = null;
      test.confirmed = frame && test.status.status === "failed";
    }
    if (leak) test.leaked = true;
    if (status) {
      test.status = status;
      test.statusAt = test.printed.length;
      test.held = line;
      test.tracing = false;
      test.leaked = false;
    } else if (frame) {
      const m = FRAME_RE.exec(line);
      if (m && !test.leaked) test.frames.push({ path: m[1]!, line: Number(m[2]), col: Number(m[3]) });
      test.afterFrame = true;
      test.tracing = test.status !== null;
    } else if (test.tracing) {
      print(events, test.path, line.trim());
    } else {
      events.push({ type: "output", path: test.path, line });
    }
    test.statusAt = Math.max(0, test.statusAt - remember(test, line));
  };
  /** The runner has moved on: the last status was the test's result. */
  const settle = (events: TestEvent[], test: Running) => {
    if (!test.status) return;
    if (test.held !== null) print(events, test.path, test.status.output);
    if (test.status.status !== "failed") {
      events.push({ type: "result", path: test.path, status: test.status.status });
      return;
    }
    failed(events, test.path, zigComparison(test.printed.slice(0, test.statusAt), test.printed[test.statusAt] ?? ""));
    location(events, test.path, test.frames);
  };
  /** The output ended or another test binary began: a printed `OK` is no result, as when the test panics after it. */
  const cutShort = (events: TestEvent[], test: Running) => {
    if (test.status?.status === "failed" && (test.held !== null || test.confirmed)) settle(events, test);
    else if (test.held !== null) print(events, test.path, test.held);
  };
  const isEnd = (test: Running, line: string) => {
    const m = test.index === test.total ? END_RE.exec(line) : null;
    return !!m && Number(m[1] ?? Number(m[2]) + Number(m[3]) + Number(m[4])) === test.total;
  };
  /** The block has ended: its assertion's values and where it failed. */
  const closeBlock = (events: TestEvent[], test: Block) => {
    if (test.comparison) failed(events, test.path, test.comparison);
    location(events, test.path, test.frames);
  };
  /** A failed test's output and error-return trace: indented source lines and frames, up to the next unindented line. */
  const traced = (events: TestEvent[], test: Block, line: string): boolean => {
    const source = test.afterFrame;
    test.afterFrame = false;
    const m = FRAME_RE.exec(line);
    if (m) {
      test.frames.push({ path: m[1]!, line: Number(m[2]), col: Number(m[3]) });
      test.afterFrame = true;
      // The build runner may put the end of one test's output into the next test's block.
      const name = TEST_FRAME_RE.exec(line)?.[1];
      if (name !== undefined && test.fullName !== name && !test.fullName.endsWith(`.${name}`)) {
        test.comparison = null;
        test.printed = [];
      }
      return true;
    }
    if (line === "" || /^\s/.test(line)) {
      if (source) {
        // Under the first frame: `return error.TestExpectedEqual;`.
        test.comparison = zigComparison(test.printed, line) ?? test.comparison;
        test.printed = [];
      } else {
        remember(test, line.replace(BLOCK_INDENT_RE, ""));
      }
      if (line.trim()) events.push({ type: "output", path: test.path, line: line.trim() });
      return true;
    }
    closeBlock(events, test);
    return false;
  };

  return {
    feed(line) {
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;
      longLine = line.length >= MAX_LINE_LENGTH;
      // Inside a `zig build` failure block: indented (or blank) lines are the test's captured output.
      if (block) {
        if (traced(events, block, line)) return events;
        block = null;
      }
      if ((m = PROGRESS_RE.exec(line))) {
        const index = Number(m[1]);
        const total = Number(m[2]);
        if (pending) (total === pending.total && index > pending.index ? settle : cutShort)(events, pending);
        const { stem, name } = splitName(m[3]!);
        pending = {
          path: pathOf(stem, name),
          frames: [],
          index,
          total,
          printed: [],
          status: null,
          statusAt: 0,
          held: null,
          tracing: false,
          afterFrame: false,
          confirmed: false,
          leaked: false,
        };
        events.push({ type: "start", path: pending.path });
        if (m[4]) running(events, pending, m[4]);
        return events;
      }
      if ((m = FAILED_RE.exec(line))) {
        const { stem, name } = splitName(m[1]!);
        block = {
          path: pathOf(stem, name),
          fullName: m[1]!,
          frames: [],
          printed: [],
          afterFrame: false,
          comparison: null,
        };
        failed(events, block.path, null);
        return events;
      }
      if (pending?.status && isEnd(pending, line)) {
        settle(events, pending);
        pending = null;
      } else if (pending && BUILD_SUMMARY_RE.test(line)) {
        cutShort(events, pending);
        pending = null;
      }
      if (pending) {
        running(events, pending, line);
        return events;
      }
      if ((m = SUMMARY_RE.exec(line))) {
        events.push({ type: "summary", passed: Number(m[1]), skipped: Number(m[2] ?? 0), failed: Number(m[3] ?? 0) });
      } else if ((m = BUILD_SUMMARY_RE.exec(line))) {
        events.push({ type: "summary", passed: Number(m[1]), failed: Number(m[2] ?? 0) });
      } else if ((m = STEP_RE.exec(line))) {
        events.push({ type: "summary", passed: Number(m[1]), skipped: Number(m[2] ?? 0), failed: Number(m[3] ?? 0) });
      }
      return events;
    },
    end() {
      const events: TestEvent[] = [];
      if (pending) {
        cutShort(events, pending);
        pending = null;
      }
      if (block) {
        closeBlock(events, block);
        block = null;
      }
      return events;
    },
  };
}
