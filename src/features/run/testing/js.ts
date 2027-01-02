/** Jest and Vitest reporters (default + verbose). */
import { parseDuration, type TestEvent, type TestOutputParser, type TestStatus } from "./types";

const PASS_MARKS = "✓✔√";
const FAIL_MARKS = "✕×✗✖";
const SKIP_MARKS = "○↓⊘";
const TODO_MARKS = "✎";

const EXTENSION = String.raw`\.(?:[cm]?[jt]sx?|vue|svelte|astro)`;
/** A path in text that ends it: it may hold spaces and parentheses (`app/(auth)/a.test.ts`). */
const FILE = String.raw`[^\s>](?:[^>]*?[^\s>])?${EXTENSION}`;
const BARE_FILE = String.raw`[^\s>(][^\s>]*?${EXTENSION}`;
/** Vitest labels the files of a project: `|unit| src/a.test.ts`. */
const PROJECT = String.raw`(?:\|([^|]+)\| )?`;
const RUN_RE = /^\s*(?:RUN|DEV)\s+v(\d+)\./;
const JEST_FILE_RE = new RegExp(String.raw`^\s*(PASS|FAIL)\s+([^>]*\S${EXTENSION})(?:\s+\([^()]*\))?\s*$`);
const VITEST_FAIL_HEADER_RE = new RegExp(String.raw`^\s*FAIL\s+${PROJECT}(${FILE})\s+>\s+(.+?)\s*$`);
const VITEST_FAIL_FILE_RE = new RegExp(String.raw`^\s*FAIL\s+${PROJECT}(${FILE})\s+\[ .+ \]\s*$`);
/** `src/a.test.ts (2 tests | 1 failed) 9ms`, after the mark. */
const VITEST_FILE_RE = new RegExp(String.raw`^${PROJECT}(${FILE}) \(\d+ tests?(?:\s*\|[^)]*)?\)`);
const VITEST_BARE_FILE_RE = new RegExp(String.raw`^${PROJECT}(${BARE_FILE})(?=\s(?!>)|$)`);
/** Verbose: `src/a.test.ts > suite > test`, after the mark. */
const VITEST_FLAT_RE = new RegExp(String.raw`^${PROJECT}(${FILE})\s+>\s+(.+)$`);
const JEST_FAIL_HEADER_RE = /^\s*● (.+)$/;
/** Vitest: `stdout | src/a.test.ts > suite > test` heads the console output of that test, up to a blank line. */
const VITEST_CONSOLE_RE = new RegExp(String.raw`^(?:stdout|stderr) \| ${PROJECT}(${FILE})(?:\s+>\s+(.+?))?\s*$`);
const LOCATION_RE = new RegExp(String.raw`(?:\(|\s|^)(?:file:\/\/)?(${BARE_FILE}):(\d+):(\d+)`);
const JEST_LOCATION_RE = new RegExp(String.raw`\((?:file:\/\/)?([^()].*${EXTENSION}):(\d+):(\d+)\)$`);
const JEST_SUMMARY_RE = /^Tests:\s+(.+?)\s*$/;
const VITEST_SUMMARY_RE = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/;
const DURATION_SUMMARY_RE = /^\s*(?:Time:|Duration)\s+([\d.]+\s*m?s)/;
const TRAILING_DURATION_RE = /\s+\(?(\d+(?:\.\d+)?\s?m?s)\)?\s*$/;
/** Vitest 3+ adds to a duration: `5ms (retry x1) (repeat x2) 12 MB heap used`, `0ms [why it was skipped]`. */
const VITEST_NOTES_RE = /( \d+ms)(?: \(retry x\d+\))?(?: \(repeat x\d+\))?(?: \d+ MB heap used)?$/;
const VITEST_SKIP_NOTE_RE = /^(.* \d+ms) \[.*\]$/;

function markStatus(mark: string): Exclude<TestStatus, "running"> | null {
  if (PASS_MARKS.includes(mark)) return "passed";
  if (FAIL_MARKS.includes(mark)) return "failed";
  if (SKIP_MARKS.includes(mark) || TODO_MARKS.includes(mark)) return "skipped";
  return null;
}

function counts(text: string) {
  const out: { passed?: number; failed?: number; skipped?: number } = {};
  for (const m of text.matchAll(/(\d+) (passed|failed|skipped|todo|pending)/g)) {
    const n = Number(m[1]);
    if (m[2] === "passed") out.passed = n;
    else if (m[2] === "failed") out.failed = n;
    else out.skipped = (out.skipped ?? 0) + n;
  }
  return out;
}

/** `watch`: after a run's summary, the next output starts a new cycle (`reset`). */
export function jsParser(watch = false): TestOutputParser {
  const parser = runParser();
  if (!watch) return parser;
  let ended = false;
  return {
    feed(line) {
      const events = parser.feed(line);
      if (ended && events.some((e) => e.type !== "summary")) {
        ended = false;
        events.unshift({ type: "reset" });
      }
      // The counts line (`Tests: …`) ends the cycle; `Time:` / `Duration` follow it.
      if (!ended && events.some((e) => e.type === "summary" && e.durationMs === undefined)) {
        ended = true;
        events.push({ type: "end" });
      }
      return events;
    },
  };
}

/** A test file's node: its path, then the project when the run names projects. */
const fileNode = (file: string, project: string | undefined) => (project ? [file, `|${project}|`] : [file]);

/** The project of a results path, if any. */
export function vitestProject(path: readonly string[]): string | null {
  return /^\|([^|]+)\|$/.exec(path[1] ?? "")?.[1] ?? null;
}

/** Jest prints a project's display name before the path: what precedes the path's first folder. */
function jestFile(text: string): string {
  const folder = text.indexOf("/");
  return text.slice(text.lastIndexOf(" ", folder < 0 ? text.length : folder) + 1);
}

/** Console output of a Vitest test, printed before the line that tells the file's project. */
interface ConsoleBlock {
  file: string;
  title: string | undefined;
  lines: string[];
  node: string[] | null;
}

const MAX_CONSOLE_LINES = 400;

/**
 * Titles of one file. Reporters join suites and test by ` > ` (Jest: ` › `), which a title may
 * hold itself; the tree of a file's tests tells where each name ends.
 */
class Titles {
  private readonly paths = new Map<string, string[]>();
  /** Tests whose suites weren't printed. */
  private readonly lone = new Set<string>();

  constructor(
    private readonly node: string[],
    private readonly separator: string,
  ) {}

  /** The path of a test whose names are known, or the one its title was given before. */
  named(names: string[]): string[] {
    const title = names.join(this.separator);
    const path = this.paths.get(title) ?? [...this.node, ...names];
    this.paths.set(title, path);
    return path;
  }

  addLone(name: string) {
    this.lone.add(name);
  }

  titled(title: string): string[] {
    const known = this.paths.get(title);
    if (known) return known;
    const last = [...this.lone].find((name) => title.endsWith(this.separator + name));
    if (last === undefined) return this.named(title.split(this.separator));
    return this.named([...title.slice(0, -(this.separator + last).length).split(this.separator), last]);
  }
}

function runParser(): TestOutputParser {
  /** Vitest's major version; 0 for other runners. From 4 on, a file's tests are printed as a tree. */
  let vitest = 0;
  let jest = false;
  /** The node of the file whose tests the next lines are. */
  let file: string[] | null = null;
  /** Jest verbose describe blocks: indentation → name. */
  let describes: Array<{ indent: number; name: string }> = [];
  let inVerboseBlock = false;
  let failure: string[] | null = null;
  let locationFound = false;
  /** The Vitest `stdout | …` block the next lines are in, and the ones not reported yet. */
  let consoleOf: ConsoleBlock | null = null;
  let consoles: ConsoleBlock[] = [];
  const titles = new Map<string, Titles>();

  const titlesOf = (node: string[]) => {
    const key = node.join("\u0000");
    let t = titles.get(key);
    if (!t) titles.set(key, (t = new Titles(node, jest ? " › " : " > ")));
    return t;
  };

  const withoutNotes = (body: string, skipped = false) =>
    vitest < 3 ? body : body.replace(skipped ? VITEST_SKIP_NOTE_RE : VITEST_NOTES_RE, "$1");

  const startFailure = (path: string[]) => {
    failure = path;
    locationFound = false;
  };

  const locate = (line: string, events: TestEvent[]): boolean => {
    const at = failure && !locationFound ? locationIn(line, failure[0]!) : null;
    if (!at) return false;
    locationFound = true;
    events.push({ type: "location", path: failure!, location: { ...at, resolve: "path" } });
    return true;
  };

  /** The console output of `node`'s file is its tests'. */
  const claim = (node: string[]) => {
    for (const c of consoles) if (c.file === node[0]) c.node ??= node;
  };
  /** Reports the claimed console output: the file's tests have all been printed. */
  const flush = (): TestEvent[] => {
    const ready = consoles.filter((c) => c.node);
    consoles = consoles.filter((c) => !c.node);
    return ready.flatMap(({ node, title, lines }) => {
      const path = title ? titlesOf(node!).titled(title) : node!;
      return lines.map((line): TestEvent => ({ type: "output", path, line }));
    });
  };
  const flushAll = () => {
    for (const c of consoles) c.node ??= [c.file];
    return flush();
  };
  const startFile = (node: string[]): TestEvent[] => {
    const events = flush();
    claim(node);
    file = node;
    describes = [];
    failure = null;
    return events;
  };

  return {
    feed(raw) {
      const events: TestEvent[] = [];
      const line = raw.replace(/\s+$/, "");
      let m: RegExpExecArray | null;

      if (consoleOf) {
        if (!line) consoleOf = null;
        else if (consoleOf.lines.length < MAX_CONSOLE_LINES) consoleOf.lines.push(raw);
        return events;
      }
      if ((m = VITEST_CONSOLE_RE.exec(line))) {
        consoleOf = { file: m[2]!, title: m[3], lines: [], node: m[1] ? fileNode(m[2]!, m[1]) : null };
        consoles.push(consoleOf);
        return events;
      }
      if ((m = RUN_RE.exec(line))) {
        vitest = Number(m[1]);
        return events;
      }

      if ((m = JEST_FILE_RE.exec(line))) {
        jest = true;
        const node = [jestFile(m[2]!)];
        events.push(...startFile(node));
        inVerboseBlock = true;
        events.push({ type: "result", path: node, status: m[1] === "PASS" ? "passed" : "failed" });
        return events;
      }
      // Vitest separators (`⎯⎯ Failed Tests 1 ⎯⎯`, `⎯⎯[1/2]⎯`) end a failure's details.
      if (line.trimStart().startsWith("⎯")) {
        failure = null;
        return flush();
      }
      if ((m = VITEST_FAIL_HEADER_RE.exec(line))) {
        events.push(...flush());
        const path = titlesOf(fileNode(m[2]!, m[1])).titled(m[3]!);
        events.push({ type: "result", path, status: "failed" });
        startFailure(path);
        return events;
      }
      if ((m = VITEST_FAIL_FILE_RE.exec(line))) {
        const node = fileNode(m[2]!, m[1]);
        events.push(...flush(), { type: "result", path: node, status: "failed" });
        startFailure(node);
        return events;
      }
      if ((m = JEST_SUMMARY_RE.exec(line))) {
        events.push({ type: "summary", ...counts(m[1]!) });
        failure = null;
        return events;
      }
      if ((m = VITEST_SUMMARY_RE.exec(line))) {
        events.push(...flushAll(), { type: "summary", ...counts(m[1]!) });
        failure = null;
        return events;
      }
      if ((m = DURATION_SUMMARY_RE.exec(line))) {
        events.push({ type: "summary", durationMs: parseDuration(m[1]) });
        return events;
      }

      const trimmed = line.trimStart();
      const indent = line.length - trimmed.length;
      const mark = trimmed[0] ?? "";
      const status = trimmed[1] === " " ? markStatus(mark) : null;

      // Vitest: ` ❯ src/a.test.ts:5:13` (failure location) or ` ❯ src/a.test.ts (2 tests | 1 failed)`.
      if (mark === "❯" || mark === "→") {
        const body = withoutNotes(trimmed.slice(2));
        if (locate(body, events)) return events;
        if ((m = VITEST_FILE_RE.exec(body))) {
          const node = fileNode(m[2]!, m[1]);
          events.push(...startFile(node));
          events.push({ type: "result", path: node, status: "failed", durationMs: trailingDuration(body) });
          return events;
        }
        // Vitest default reporter: `   ❯ Cart (4)` opens a suite with failed tests; its tests follow, indented.
        const suite = /^(.+?) \(\d+\)$/.exec(body);
        if (suite && file && !failure) {
          while (describes.length && describes[describes.length - 1]!.indent >= indent) describes.pop();
          describes.push({ indent, name: suite[1]! });
          return events;
        }
        if (failure) events.push({ type: "output", path: failure, line: raw });
        return events;
      }

      if (status) {
        let body = withoutNotes(trimmed.slice(2), status === "skipped");
        const durationMs = trailingDuration(body);
        body = body.replace(TRAILING_DURATION_RE, "");
        // Vitest file line: `✓ src/a.test.ts (3 tests) 5ms`. A test's title may look like one: they are indented more.
        const fileLine = indent <= 1 ? (VITEST_FILE_RE.exec(body) ?? VITEST_BARE_FILE_RE.exec(body)) : null;
        if (fileLine) {
          const node = fileNode(fileLine[2]!, fileLine[1]);
          events.push(...startFile(node), { type: "result", path: node, status, durationMs });
          return events;
        }
        if (indent <= 1 && (m = VITEST_FLAT_RE.exec(body))) {
          // Vitest verbose (flat): `✓ src/a.test.ts > suite > test 2ms`.
          const node = fileNode(m[2]!, m[1]);
          claim(node);
          events.push(...flush(), { type: "result", path: titlesOf(node).titled(m[3]!), status, durationMs });
          return events;
        }
        while (describes.length && describes[describes.length - 1]!.indent >= indent) describes.pop();
        if (file && vitest >= 4) {
          // Tree reporter: `✓ suite (2)`. A test that ran ends with its duration.
          const suite = durationMs === undefined ? /^(.+) \(\d+\)$/.exec(body) : null;
          if (suite) {
            describes.push({ indent, name: suite[1]! });
            return events;
          }
          // Vitest 4's default reporter leaves suites out; a failed test's details name them.
          if (indent > 3 && !describes.length) {
            titlesOf(file).addLone(body);
            if (status === "failed") return events;
          }
        }
        const tree = jest || vitest >= 4 || describes.length > 0;
        const separator = vitest ? " > " : /\s+(?:>|›)\s+/;
        const names = [...describes.map((d) => d.name), ...(tree ? [body] : body.split(separator))];
        const path = file ? titlesOf(file).named(names) : names;
        events.push({ type: "result", path, status, durationMs });
        return events;
      }

      if ((m = JEST_FAIL_HEADER_RE.exec(line))) {
        if (m[1] === "Console" || m[1]!.startsWith("Test suite failed to run")) {
          if (file) startFailure(file);
        } else {
          const path = file ? titlesOf(file).titled(m[1]!) : m[1]!.split(" › ");
          events.push({ type: "result", path, status: "failed" });
          startFailure(path);
        }
        inVerboseBlock = false;
        return events;
      }

      if (inVerboseBlock && file && trimmed && indent > 0 && !failure) {
        // Jest verbose describe header (indented, no mark).
        while (describes.length && describes[describes.length - 1]!.indent >= indent) describes.pop();
        describes.push({ indent, name: trimmed });
        return events;
      }
      if (inVerboseBlock && !trimmed) inVerboseBlock = false;

      if (failure) {
        events.push({ type: "output", path: failure, line: raw });
        if (!line.includes("node_modules") && /\bat\b/.test(line)) locate(line, events);
      }
      return events;
    },
    end: flushAll,
  };
}

/** The place a stack line names. `file` is the failing test's: its path may hold spaces. */
function locationIn(line: string, file: string): { path: string; line: number; col: number } | null {
  const own = line.indexOf(`${file}:`);
  const at =
    own === 0 || /[\s(]/.test(line[own - 1] ?? "") ? /^:(\d+):(\d+)/.exec(line.slice(own + file.length)) : null;
  if (own >= 0 && at) return { path: file, line: Number(at[1]), col: Number(at[2]) };
  const m = JEST_LOCATION_RE.exec(line) ?? LOCATION_RE.exec(line);
  // Jest misprints absolute paths with parentheses: `/p/app/(auth)../../../login.test.js`.
  if (!m || m[1]!.includes(")../")) return null;
  return { path: m[1]!, line: Number(m[2]), col: Number(m[3]) };
}

function trailingDuration(body: string): number | undefined {
  const m = TRAILING_DURATION_RE.exec(body);
  return m ? parseDuration(m[1]) : undefined;
}
