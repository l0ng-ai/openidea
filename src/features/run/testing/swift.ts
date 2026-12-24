/**
 * `swift test`: XCTest's per-test lines (`Test Case '-[Module.Class method]' passed (0.001 seconds).`)
 * and Swift Testing's JSON event stream, which `withSwiftEventStream` sends to stdout next to the
 * human-readable output. Results are rooted at the test module: `TallyTests > TallySuite > addsPrices()`.
 */
import type { Comparison } from "./comparison";
import {
  expectationComparison,
  expectationMessageComparison,
  isXctestEquality,
  xctestEquality,
  type SwiftExpression,
} from "./swiftComparison";
import { TestStdout, type TestEvent, type TestLocation, type TestOutputParser } from "./types";

// macOS: `-[TallyTests.TallyXCTests testAdds]`; swift-corelibs-xctest (Linux, Windows): `TallyXCTests.testAdds`.
const XC_NAME = String.raw`(?:-\[(\w+)\.(\w+) (\w+)\]|(\w+)\.(\w+))`;
// Text the code under test printed without a newline can stand before either line.
const XC_CASE_RE = new RegExp(
  String.raw`Test Case '${XC_NAME}' (?:started(?:\.| at \S+ \S+)|(passed|failed|skipped) \((\d+(?:\.\d+)?) seconds\)\.?)$`,
);
const XC_ERROR_RE = new RegExp(
  String.raw`^(?:(?![^/]*\b[A-Za-z]:/)[^/]*(?=/))?(.+\.swift):(\d+): error: ${XC_NAME} : (.*)$`,
);
/**
 * A record of the event stream, anywhere in a line: a record and its newline are written apart from each
 * other and from the text of tests running in parallel, so text can stand before and after it.
 */
const RECORD_RE =
  /\{"kind":"(?:test|event)","payload":\{(?:(?!\{"kind":"(?:test|event)",).)*?"version":(?:\d+|"[^"]*")\}/g;

/** How many lines to hold for the end of an XCTest message, as the test may print any number after it. */
const MAX_MESSAGE_LINES = 10_000;

/** A Swift Testing event stream record (ABI version 0), as far as the tree reads it. */
interface StreamRecord {
  kind: "test" | "event";
  version: number;
  payload: {
    kind: string;
    id?: string;
    testID?: string;
    sourceLocation?: { _filePath?: string; filePath?: string; line: number; column: number };
    instant?: { absolute: number };
    issue?: { isKnown?: boolean; _expression?: SwiftExpression };
    messages?: { symbol?: string; text: string }[];
  };
}

/** The event stream records in `line`, the rest of it, and whether the line ends with a record. */
function splitRecords(line: string): {
  records: StreamRecord[];
  /** The text before each record and after the last one. */
  around: string[];
  text: string;
  recordLast: boolean;
} {
  const records: StreamRecord[] = [];
  const around: string[] = [];
  let recordLast = false;
  let end = 0;
  const text = line.replace(RECORD_RE, (json, at: number) => {
    try {
      const record = JSON.parse(json) as StreamRecord;
      const { kind, id, testID, instant } = record.payload;
      // JSON the tests print can look similar.
      if (!kind || !(id || testID || instant)) return json;
      records.push(record);
      around.push(line.slice(end, at));
      end = at + json.length;
      recordLast = end === line.length;
      return "";
    } catch {
      return json;
    }
  });
  around.push(line.slice(end));
  return { records, around, text, recordLast };
}

const EVENT_START = '{"kind":"event","payload":{';
const EVENT_END_RE = /"testID":("(?:[^"\\]|\\.)*")\},"version":(?:\d+|"[^"]*")\}/;
const EVENT_KIND_RE = /"kind":"(testStarted|testSkipped|testCancelled|issueRecorded|testEnded)"/;
const MESSAGE_RE = /"symbol":"(\w+)","text":("(?:[^"\\\n]|\\.)*")/g;
/** Longest broken record (with the text inside it) to wait for the end of. */
const MAX_BROKEN = 1 << 20;

/**
 * Reads the events that other output broke in two: SwiftPM forwards the test process's stdout and stderr
 * as they come, so the runner's own lines can land inside a long record. Where they start is not
 * marked, so the fields are read one by one, and the one with the text inside is lost.
 */
function brokenEvents() {
  /** The lines since the start of a record without an end. */
  let open: string[] = [];
  let length = 0;
  const reset = () => {
    open = [];
    length = 0;
  };
  const add = (part: string): StreamRecord[] => {
    open.push(part);
    length += part.length;
    const end = EVENT_END_RE.exec(part);
    if (end) {
      const record = brokenEvent(open.join("\n"), end[1]!);
      reset();
      return record ? [record] : [];
    }
    if (length > MAX_BROKEN) reset();
    return [];
  };
  return {
    reset,
    feed(text: string): StreamRecord[] {
      const [rest, ...starts] = text.split(EVENT_START);
      const records = open.length > 0 ? add(rest!) : [];
      for (const start of starts) {
        reset();
        records.push(...add(EVENT_START + start));
      }
      return records;
    },
  };
}

function brokenEvent(json: string, testID: string): StreamRecord | null {
  // The text inside can be JSON too: the record's own fields come before a guess.
  const kind = EVENT_KIND_RE.exec(json)?.[1] ?? (json.includes('"issue":{') ? "issueRecorded" : null);
  const id = parseString(testID);
  if (!kind || id === null) return null;
  const absolute = /"instant":\{"absolute":([\d.]+),/.exec(json)?.[1];
  const messages = [...json.matchAll(MESSAGE_RE)].flatMap((m) => {
    const text = parseString(m[2]!);
    return text === null ? [] : [{ symbol: m[1], text }];
  });
  const has = (symbol: string) => messages.some((m) => m.symbol === symbol);
  const isKnown = !has("fail") && (has("passWithKnownIssue") || json.includes('"isKnown":true'));
  return {
    kind: "event",
    version: 0,
    payload: {
      kind,
      testID: id,
      instant: absolute ? { absolute: Number(absolute) } : undefined,
      issue: { isKnown },
      messages,
    },
  };
}

/** The value of a JSON string, or null with other text inside that JSON doesn't allow. */
function parseString(json: string): string | null {
  try {
    return JSON.parse(json) as string;
  } catch {
    return null;
  }
}

/**
 * `TallyTests.TallySuite/addsPrices()/TallySwiftTests.swift:5:6` → `[TallyTests, TallySuite, addsPrices()]`:
 * the module, the enclosing types and the function, without the trailing source location.
 */
export function swiftTestPath(id: string): string[] {
  const parts = id.split("/");
  if (parts.length > 1 && /:\d+:\d+$/.test(parts[parts.length - 1]!)) parts.pop();
  const dot = parts[0]!.indexOf(".");
  return dot < 0 ? parts : [parts[0]!.slice(0, dot), parts[0]!.slice(dot + 1), ...parts.slice(1)];
}

export function swiftParser(): TestOutputParser {
  const suites = new Set<string>();
  const locations = new Map<string, TestLocation>();
  const started = new Map<string, number>();
  const failed = new Set<string>();
  /** The tests that called `Test.cancel()`. */
  const cancelled = new Set<string>();
  const broken = brokenEvents();
  /** The XCTest test between its `started` line and its result. */
  let running: string | null = null;
  /** The values of the first failed equality of each unfinished test, by its path. */
  const comparisons = new Map<string, Comparison>();
  /** The message of a failed `XCTAssertEqual` and the lines after it, which may be its values', up to XCTest's next line. */
  let message: { path: string[]; lines: string[] } | null = null;

  const compared = (path: string[], comparison: Comparison | null) => {
    const key = path.join("\0");
    if (comparison && !comparisons.has(key)) comparisons.set(key, comparison);
  };
  const takeComparison = (path: string[]): { comparison?: Comparison } => {
    const key = path.join("\0");
    const comparison = comparisons.get(key);
    comparisons.delete(key);
    return comparison ? { comparison } : {};
  };

  /** The lines of `message` after its first, without what the test printed next. */
  const endMessage = (): TestEvent[] => {
    if (!message) return [];
    const { path, lines } = message;
    message = null;
    const equality = xctestEquality(lines.join("\n"));
    if (!equality) return [];
    compared(path, equality.comparison);
    return lines.slice(1, equality.lines).map((line) => ({ type: "output", path, line }));
  };

  const xctest = (line: string): TestEvent[] => {
    const error = XC_ERROR_RE.exec(line);
    if (error) {
      const rest = endMessage();
      const path = error[3] ? [error[3], error[4]!, error[5]!] : [error[6]!, error[7]!];
      const text = error[8]!;
      if (isXctestEquality(text)) message = { path, lines: [text] };
      return [
        ...rest,
        { type: "location", path, location: { path: error[1]!, line: Number(error[2]), resolve: "path" } },
        { type: "output", path, line: text },
      ];
    }
    const m = XC_CASE_RE.exec(line);
    if (m) {
      const path = m[1] ? [m[1], m[2]!, m[3]!] : [m[4]!, m[5]!];
      const name = path.join(".");
      // XCTest runs one test at a time: after other text, only its result or, between tests, a start is not a quote.
      if (m.index === 0 || running === (m[6] ? name : null)) {
        const rest = endMessage();
        running = m[6] ? null : name;
        if (!m[6]) return [...rest, { type: "start", path }];
        const status = m[6] as "passed" | "failed" | "skipped";
        return [...rest, { type: "result", path, status, durationMs: Number(m[7]) * 1000, ...takeComparison(path) }];
      }
    }
    // Cut short, a value could seem to end where it doesn't.
    if (message && message.lines.push(line) > MAX_MESSAGE_LINES) message = null;
    return [];
  };

  const stream = (r: StreamRecord): TestEvent[] => {
    const p = r.payload;
    if (r.kind === "test") {
      if (!p.id) return [];
      if (p.kind === "suite") suites.add(p.id);
      const loc = p.sourceLocation;
      const file = loc?._filePath ?? loc?.filePath;
      if (loc && file) locations.set(p.id, { path: file, line: loc.line, col: loc.column, resolve: "path" });
      return [];
    }
    const id = p.testID;
    // Suites finish through their tests; their own events only repeat them.
    if (!id || suites.has(id)) return [];
    const path = swiftTestPath(id);
    const location = locations.get(id);
    const located: TestEvent[] = location ? [{ type: "location", path, location }] : [];
    switch (p.kind) {
      case "testStarted":
        if (p.instant) started.set(id, p.instant.absolute);
        return [{ type: "start", path }, ...located];
      case "testSkipped":
        return [...located, { type: "result", path, status: "skipped" }];
      case "testCancelled":
        cancelled.add(id);
        // Cancelled by a trait's `provideScope`, a test has no other events.
        return started.has(id) ? [] : [...located, { type: "result", path, status: "skipped" }];
      case "issueRecorded":
        if (p.issue?.isKnown) return [];
        failed.add(id);
        compared(
          path,
          p.issue?._expression
            ? expectationComparison(p.issue._expression)
            : expectationMessageComparison(p.messages?.[0]?.text),
        );
        return (p.messages ?? []).map((m) => ({ type: "output", path, line: m.text }));
      case "testEnded": {
        const from = started.get(id);
        const durationMs = from !== undefined && p.instant ? (p.instant.absolute - from) * 1000 : undefined;
        let status: "passed" | "failed" | "skipped" = "passed";
        const says = (symbol: string) => p.messages?.some((m) => m.symbol === symbol);
        // Some toolchains repeat the outcome here: the issue's own record can be lost.
        if (failed.has(id) || says("fail")) status = "failed";
        // A parameterized test with cancelled cases still passes, so the outcome comes before `testCancelled`.
        else if (says("skip") || (cancelled.has(id) && !p.messages?.length)) status = "skipped";
        return [{ type: "result", path, status, durationMs, ...takeComparison(path) }];
      }
      default:
        return [];
    }
  };

  return {
    feed(line) {
      const { records, around, text } = splitRecords(line);
      const events = around.flatMap((part, i) => {
        const read = broken.feed(part);
        const record = records[i];
        if (!record) return read.flatMap(stream);
        broken.reset();
        return [...read, record].flatMap(stream);
      });
      // A line of nothing but records is no part of a message.
      return [...events, ...(records.length && !text ? [] : xctest(text))];
    },
    end: endMessage,
  };
}

/** The console shows the runners' own output; the event stream's records are the tree's. */
export class SwiftTestOutput extends TestStdout {
  constructor(feedLine: (line: string) => void) {
    super(feedLine, (line) => {
      const { text, recordLast } = splitRecords(line);
      // The newline after a record is the record's, not the text's.
      return recordLast ? text : text + "\n";
    });
  }
}

/**
 * `swift test` with Swift Testing's event stream on stdout (`/dev/stdout`: not on Windows, where only
 * XCTest results reach the tree). Swift 6.0's SwiftPM knows only the `--experimental-` spelling, which
 * later toolchains still accept next to `--event-stream-output-path`.
 */
export function withSwiftEventStream(args: string[], windows: boolean): string[] {
  const chosen = args.some((a) => a === "--event-stream-output-path" || a === "--experimental-event-stream-output");
  if (windows || chosen) return args;
  return [...args, "--experimental-event-stream-output", "/dev/stdout", "--experimental-event-stream-version", "0"];
}
