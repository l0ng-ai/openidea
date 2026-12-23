/** `zig test` (the runner's progress lines) and `zig build test` (failure blocks from the build runner). */
import type { TestEvent, TestOutputParser } from "./types";

// `1/3 tally.test.total adds the prices...OK` — the status lands here when the test printed nothing.
const PROGRESS_RE = /^(\d+)\/(\d+)\s+(.+?)\.\.\.(.*)$/;
// `…/src/tally.zig:22:5: 0x… in test.total of nothing is zero (test)` — error-return trace frames.
const FRAME_RE = /^\s*(.+\.zig):(\d+):(\d+): 0x[0-9a-fA-F]+ in /;
// Any frame with a position, a C one too: the next line is its source.
const POSITION_RE = /^\s*.+:\d+:\d+: 0x[0-9a-fA-F]+ in /;
const SUMMARY_RE = /^(\d+) passed(?:; (\d+) skipped)?(?:; (\d+) failed)?\.?$/;
const BUILD_SUMMARY_RE = /^Build Summary: .*?(\d+)\/\d+ tests passed(?: \((\d+) failed\))?/;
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
  let block: Awaiting | null = null;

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
  };
  /** The runner has moved on: the last status was the test's result. */
  const settle = (events: TestEvent[], test: Running) => {
    if (!test.status) return;
    if (test.held !== null) print(events, test.path, test.status.output);
    events.push({ type: "result", path: test.path, status: test.status.status });
    if (test.status.status === "failed") location(events, test.path, test.frames);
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
  /** A failed test's error-return trace: indented source lines and frames, up to the next unindented line. */
  const traced = (events: TestEvent[], text: Awaiting, line: string): boolean => {
    const m = FRAME_RE.exec(line);
    if (m) {
      text.frames.push({ path: m[1]!, line: Number(m[2]), col: Number(m[3]) });
      return true;
    }
    if (line === "" || /^\s/.test(line)) {
      if (line.trim()) events.push({ type: "output", path: text.path, line: line.trim() });
      return true;
    }
    location(events, text.path, text.frames);
    return false;
  };

  return {
    feed(line) {
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;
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
          status: null,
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
        block = { path: pathOf(stem, name), frames: [] };
        events.push({ type: "result", path: block.path, status: "failed" });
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
        location(events, block.path, block.frames);
        block = null;
      }
      return events;
    },
  };
}
