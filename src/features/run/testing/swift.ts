/**
 * `swift test`: XCTest's per-test lines (`Test Case '-[Module.Class method]' passed (0.001 seconds).`)
 * and Swift Testing's JSON event stream, which `withSwiftEventStream` sends to stdout next to the
 * human-readable output. Results are rooted at the test module: `TallyTests > TallySuite > addsPrices()`.
 */
import { TestStdout, type TestEvent, type TestLocation, type TestOutputParser } from "./types";

// macOS: `-[TallyTests.TallyXCTests testAdds]`; swift-corelibs-xctest (Linux, Windows): `TallyXCTests.testAdds`.
const XC_NAME = String.raw`(?:-\[(\w+)\.(\w+) (\w+)\]|(\w+)\.(\w+))`;
const XC_CASE_RE = new RegExp(
  String.raw`^Test Case '${XC_NAME}' (started|passed|failed|skipped)\b(?: \((\d+(?:\.\d+)?) seconds\))?`,
);
const XC_ERROR_RE = new RegExp(String.raw`^(.+\.swift):(\d+): error: ${XC_NAME} : (.*)$`);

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

function streamRecord(line: string): StreamRecord | null {
  if (!line.startsWith('{"kind":')) return null;
  try {
    const r = JSON.parse(line) as StreamRecord;
    return (r.kind === "test" || r.kind === "event") && typeof r.payload === "object" ? r : null;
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

  const xctest = (line: string): TestEvent[] => {
    let m = XC_CASE_RE.exec(line);
    if (m) {
      const path = m[1] ? [m[1], m[2]!, m[3]!] : [m[4]!, m[5]!];
      const status = m[6]!;
      if (status === "started") return [{ type: "start", path }];
      const durationMs = m[7] === undefined ? undefined : Number(m[7]) * 1000;
      return [{ type: "result", path, status: status as "passed" | "failed" | "skipped", durationMs }];
    }
    m = XC_ERROR_RE.exec(line);
    if (m) {
      const path = m[3] ? [m[3], m[4]!, m[5]!] : [m[6]!, m[7]!];
      return [
        { type: "location", path, location: { path: m[1]!, line: Number(m[2]), resolve: "path" } },
        { type: "output", path, line: m[8]! },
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
      const r = streamRecord(line);
      return r ? stream(r) : xctest(line);
    },
  };
}

/** The console shows the runners' own output; the event stream's records are the tree's. */
export class SwiftTestOutput extends TestStdout {
  constructor(feedLine: (line: string) => void) {
    super(feedLine, (line) => (streamRecord(line) ? "" : line + "\n"));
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
