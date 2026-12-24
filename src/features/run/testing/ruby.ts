/**
 * Minitest's verbose output (`-v`; Test::Unit's minitest shim prints the same): one
 * `Class#test_name = 0.00 s = .` line per test (`.` passed, `F` failed, `E` error, `S` skipped),
 * then the failure sections and the summary. Tests are reported as `[Class, test_name]`.
 *
 * ```text
 * MixedTest#test_prints = hello from test      <- the test's own output comes first,
 * 0.00 s = .                                      the result follows on a line of its own
 *
 *   1) Failure:
 *   MixedTest#test_fail [test/mixed_test.rb:5]:
 *   Expected: 4
 *     Actual: 3
 *
 * 7 runs, 5 assertions, 1 failures, 1 errors, 1 skips
 * ```
 */
import { stripAnsi } from "@/ui/ansi";
import { parseDuration, TestStdout, type TestEvent, type TestOutputParser, type TestStatus } from "./types";

// Spec descriptions keep their spaces and punctuation in both the class and the test name
// (`Stack::#push#test_0001_adds an item`).
const RESULT_RE = /^(.+) = ([\d.]+ s) = ([.FES])$/;
const STARTED_RE = /^(.+?)#(\S+) = (.*)$/;
const SPEC_STARTED_RE = /^((?:(?! = ).)+?)#(test_\d{4,}_.*?) = (.*)$/;
/**
 * How `Class#test_name` splits, most certain first: either side may have a `#` of its own. Only a numbered
 * spec has ` = ` in its name; after another test it starts what the test printed.
 */
const TEST_ID_RES = [/^(.+?)#(test_\d{4,}_.*)$/, /^(.+?)#(test_(?:(?! = ).)+)$/, /^(.+?)#(\S+)$/];
/** The result of a test that printed output first, right after that output when it had no newline (`abc0.00 s = .`). */
const LATE_RESULT_RE = /^(.*?)(\d{1,6}\.\d\d s) = ([.FES])$/;
const SECTION_RE = /^\s*\d+\) (Failure|Error|Skipped):$/;
/** Where a failure is, after the test's name in the header of its section. */
const SECTION_PLACE_RE = / \[(.+):(\d+)\]$/;
const FRAME_RE = /^\s+(\S+?):(\d+):in /;
const SUMMARY_RE = /^(\d+) runs, \d+ assertions, (\d+) failures, (\d+) errors, (\d+) skips/;
const FINISHED_RE = /^Finished in ([\d.]+s)/;
/** Gems and the standard library never locate a failure. */
const LIBRARY_RE = /[/\\](?:gems|rubygems|lib[/\\]ruby)[/\\]/;

const STATUS: Record<string, Exclude<TestStatus, "running">> = {
  ".": "passed",
  F: "failed",
  E: "failed",
  S: "skipped",
};

const testPath = (id: string): string[] | null => {
  for (const re of TEST_ID_RES) {
    const m = re.exec(id);
    if (m) return [m[1]!, m[2]!];
  }
  return null;
};

interface SectionTest {
  path: string[];
  place?: { path: string; line: number };
}

/**
 * The test a failure section is about: `Class#test_name [file:line]:`, without the place for an error.
 * Names and paths may have brackets too, and a name ends early at ` = ` once its test has printed something:
 * the longest reported test the header starts with wins, then the text before the last bracket.
 */
function sectionTest(line: string, reported: (path: string[]) => boolean): SectionTest | null {
  if (!line.endsWith(":")) return null;
  const header = line.slice(0, -1);
  const split = (end: number): SectionTest | null => {
    const path = testPath(header.slice(0, end));
    const place = SECTION_PLACE_RE.exec(header.slice(end));
    return path && { path, place: place ? { path: place[1]!, line: Number(place[2]) } : undefined };
  };
  const ends = [...header.matchAll(/ (?:\[|= )/g)].map((m) => m.index).reverse();
  for (const end of [header.length, ...ends]) {
    const test = split(end);
    if (test && reported(test.path)) return test;
  }
  const last = SECTION_PLACE_RE.test(header) ? header.lastIndexOf(" [") : header.length;
  return split(last);
}

/** Minitest names no file for a passing test: its location is searched for when the user jumps to it. */
const located = (path: string[]): TestEvent => ({
  type: "location",
  path,
  location: { path: path[1]!, className: path[0], resolve: "rubyTest" },
});

/** Starts a record of the IDE's own Minitest and RSpec reporters (`ide-run/src/ruby_reporter`); a JSON object follows. */
export const RECORD_MARK = "@@OPENIDEA@@";

interface ReporterRecord {
  /** `group`: an RSpec group begins; `printed`: what the running RSpec example prints ends here. */
  t: "group" | "start" | "printed" | "result" | "summary";
  /** Minitest: the class and the method. */
  c?: string;
  n?: string;
  /** RSpec: the descriptions of the groups, then the example's. */
  p?: string[];
  /** RSpec: the path the example started at, before RSpec named it after its matcher. */
  from?: string[];
  s?: "passed" | "failed" | "skipped";
  /** Seconds. */
  d?: number | null;
  f?: string | null;
  l?: number | null;
  m?: string;
  runs?: number;
  failures?: number;
  errors?: number;
  skips?: number;
}

function parseRecord(json: string): ReporterRecord | null {
  try {
    return JSON.parse(json) as ReporterRecord;
  } catch {
    return null;
  }
}

/** What a reporter record says: the test's real file and line, its status, time and failure text. */
function fromRecord(r: ReporterRecord): TestEvent[] {
  if (r.t === "summary") {
    const failed = (r.failures ?? 0) + (r.errors ?? 0);
    const skipped = r.skips ?? 0;
    return [
      {
        type: "summary",
        passed: Math.max(0, (r.runs ?? 0) - failed - skipped),
        failed,
        skipped,
        durationMs: typeof r.d === "number" ? Math.round(r.d * 1000 * 1000) / 1000 : undefined,
      },
    ];
  }
  const path = r.p ?? (r.c && r.n ? [r.c, r.n] : []);
  if (!path.length) return [];
  const events: TestEvent[] = [];
  if (r.from) events.push({ type: "move", from: r.from, into: path });
  if (r.t === "start") events.push({ type: "start", path });
  if (r.t === "result" && r.s) {
    events.push({
      type: "result",
      path,
      status: r.s,
      durationMs: typeof r.d === "number" ? Math.round(r.d * 1000 * 1000) / 1000 : undefined,
    });
    for (const line of (r.m ?? "").split("\n")) if (line) events.push({ type: "output", path, line, failure: true });
  }
  if (r.f && r.l) {
    events.push({ type: "location", path, location: { path: r.f, line: r.l, resolve: "path" } });
  }
  return events;
}

/**
 * The console side of the reporter: a record ends with its own newline, so what the line holds before the
 * marker (a progress dot) is all the console shows of it.
 */
export class RubyTestOutput extends TestStdout {
  constructor(feedLine: (line: string) => void) {
    const display = (line: string) => {
      const at = line.indexOf(RECORD_MARK);
      return at < 0 ? line + "\n" : line.slice(0, at);
    };
    super(feedLine, display, RECORD_MARK);
  }
}

export function rubyParser(): TestOutputParser {
  /** The reporter's records are the source of results; the text is then ignored (it would repeat them). */
  let records = false;
  /** The RSpec example that is running: what is printed is its output. */
  let printing: string[] | null = null;
  const seen = new Set<string>();
  /** The test's own location, once. */
  const locate = (path: string[]): TestEvent[] => {
    const id = path.join("\0");
    if (seen.has(id)) return [];
    seen.add(id);
    return [located(path)];
  };
  /** A test whose result line has not been printed yet: its own output came first. */
  let pending: string[] | null = null;
  /** `pending` has a result, but text before it: the test may have printed that line, with its real result to come. */
  let unsure = false;
  let section: { path: string[] | null; located: boolean; expectTest: boolean } | null = null;
  let finished: number | undefined;

  return {
    feed(line) {
      const mark = line.indexOf(RECORD_MARK);
      if (mark >= 0) {
        records = true;
        const record = parseRecord(line.slice(mark + RECORD_MARK.length));
        if (!record) return [];
        // Text before `printed` is the end of the example's output; before another record, a formatter's.
        const printed: TestEvent[] =
          printing && record.t === "printed" && mark > 0
            ? [{ type: "output", path: printing, line: stripAnsi(line.slice(0, mark)) }]
            : [];
        printing = record.t === "start" && record.p ? record.p : null;
        return [...printed, ...fromRecord(record)];
      }
      if (records) return printing ? [{ type: "output", path: printing, line: stripAnsi(line) }] : [];
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;

      if ((m = SUMMARY_RE.exec(line))) {
        section = null;
        const [runs, failures, errors, skips] = [m[1], m[2], m[3], m[4]].map(Number) as [
          number,
          number,
          number,
          number,
        ];
        events.push({
          type: "summary",
          passed: Math.max(0, runs - failures - errors - skips),
          failed: failures + errors,
          skipped: skips,
          durationMs: finished,
        });
        return events;
      }
      if ((m = FINISHED_RE.exec(line))) {
        finished = parseDuration(m[1]);
        pending = null;
        return events;
      }
      if (SECTION_RE.test(line)) {
        section = { path: null, located: false, expectTest: true };
        return events;
      }
      if (section) {
        if (section.expectTest) {
          const test = sectionTest(line, (path) => seen.has(path.join("\0")));
          section.expectTest = false;
          if (test) {
            section.path = test.path;
            events.push({ type: "output", path: test.path, line });
            if (test.place) {
              section.located = true;
              events.push({ type: "location", path: test.path, location: { ...test.place, resolve: "path" } });
            }
            return events;
          }
        }
        if (section.path) {
          events.push({ type: "output", path: section.path, line });
          const frame = FRAME_RE.exec(line);
          // An error has no `[file:line]` in its header: its first frame outside the libraries is the place.
          if (frame && !section.located && !LIBRARY_RE.test(frame[1]!)) {
            section.located = true;
            events.push({
              type: "location",
              path: section.path,
              location: { path: frame[1]!, line: Number(frame[2]), resolve: "path" },
            });
          }
        }
        return events;
      }

      const path = (m = RESULT_RE.exec(line)) && testPath(m[1]!);
      if (m && path) {
        events.push({ type: "result", path, status: STATUS[m[3]!]!, durationMs: parseDuration(m[2]) }, ...locate(path));
        pending = null;
        return events;
      }
      let printed: string | null = line;
      if ((m = SPEC_STARTED_RE.exec(line) ?? STARTED_RE.exec(line)) && /^(test|\w*_\d+)/.test(m[2]!)) {
        pending = [m[1]!, m[2]!];
        unsure = false;
        events.push({ type: "start", path: pending }, ...locate(pending));
        printed = m[3] || null;
      }
      if (!pending || printed === null) return events;
      if ((m = LATE_RESULT_RE.exec(printed))) {
        if (m[1]) events.push({ type: "output", path: pending, line: m[1] });
        events.push({ type: "result", path: pending, status: STATUS[m[3]!]!, durationMs: parseDuration(m[2]) });
        unsure = m[1] !== "";
        if (!unsure) pending = null;
        return events;
      }
      // The blank line before the summary is not the last test's.
      if (printed || !unsure) events.push({ type: "output", path: pending, line: printed });
      return events;
    },
  };
}
