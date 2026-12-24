/**
 * `swift test`: XCTest's per-test lines (`Test Case '-[Module.Class method]' passed (0.001 seconds).`)
 * and Swift Testing's JSON event stream, which `withSwiftEventStream` sends to stdout next to the
 * human-readable output. Results are rooted at the test module: `TallyTests > TallySuite > addsPrices()`.
 */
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
    issue?: { isKnown?: boolean };
    messages?: { text: string }[];
  };
}

/** The event stream records in `line`, the rest of it, and whether the line ends with a record. */
function splitRecords(line: string): { records: StreamRecord[]; text: string; recordLast: boolean } {
  const records: StreamRecord[] = [];
  let recordLast = false;
  const text = line.replace(RECORD_RE, (json, at: number) => {
    try {
      const record = JSON.parse(json) as StreamRecord;
      const { kind, id, testID, instant } = record.payload;
      // JSON the tests print can look similar.
      if (!kind || !(id || testID || instant)) return json;
      records.push(record);
      recordLast = at + json.length === line.length;
      return "";
    } catch {
      return json;
    }
  });
  return { records, text, recordLast };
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
  /** The XCTest test between its `started` line and its result. */
  let running: string | null = null;

  const xctest = (line: string): TestEvent[] => {
    const error = XC_ERROR_RE.exec(line);
    if (error) {
      const path = error[3] ? [error[3], error[4]!, error[5]!] : [error[6]!, error[7]!];
      return [
        { type: "location", path, location: { path: error[1]!, line: Number(error[2]), resolve: "path" } },
        { type: "output", path, line: error[8]! },
      ];
    }
    const m = XC_CASE_RE.exec(line);
    if (m) {
      const path = m[1] ? [m[1], m[2]!, m[3]!] : [m[4]!, m[5]!];
      const name = path.join(".");
      // XCTest runs one test at a time: after other text, only its result or, between tests, a start is not a quote.
      if (m.index > 0 && running !== (m[6] ? name : null)) return [];
      running = m[6] ? null : name;
      if (!m[6]) return [{ type: "start", path }];
      return [
        { type: "result", path, status: m[6] as "passed" | "failed" | "skipped", durationMs: Number(m[7]) * 1000 },
      ];
    }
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
      case "issueRecorded":
        if (p.issue?.isKnown) return [];
        failed.add(id);
        return (p.messages ?? []).map((m) => ({ type: "output", path, line: m.text }));
      case "testEnded": {
        const from = started.get(id);
        const durationMs = from !== undefined && p.instant ? (p.instant.absolute - from) * 1000 : undefined;
        return [{ type: "result", path, status: failed.has(id) ? "failed" : "passed", durationMs }];
      }
      default:
        return [];
    }
  };

  return {
    feed(line) {
      const { records, text } = splitRecords(line);
      return [...records.flatMap(stream), ...xctest(text)];
    },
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
