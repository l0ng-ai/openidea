/** pytest: verbose lines, `-rA` / short summary lines, progress dots and failure sections. */
import { formatArgs, parseArgs } from "@/platform/commandLine";
import type { RunConfig } from "@/platform/ipc";
import { commandName } from "../commandName";
import { parseDuration, type TestEvent, type TestLocation, type TestOutputParser, type TestStatus } from "./types";

// For command lines without a configuration form, an option's value can itself be a test path.
const VALUE_OPTIONS = new Set(
  (
    "-c -k -m -o -p -r -W -n --config-file --override-ini --rootdir --confcutdir --ignore --ignore-glob --deselect " +
    "--pythonwarnings --lfnf --last-failed-no-failures --pastebin --debug --cache-show " +
    "--basetemp --junitxml --junit-xml --junitprefix --junit-prefix --log-file --log-level --log-format " +
    "--log-date-format --log-cli-level --log-cli-format --log-cli-date-format --log-file-level --log-file-format " +
    "--log-file-date-format --log-file-mode --log-auto-indent --log-disable --capture --maxfail --import-mode " +
    "--tb --show-capture --color --code-highlight --verbosity --durations --durations-min --assert --pdbcls " +
    "--doctest-glob --doctest-report --cov --cov-config --cov-report --cov-fail-under --dist --numprocesses"
  ).split(" "),
);

/** Replace pytest's positional targets, leaving the launcher and the saved configuration intact. */
export function pytestSelection(
  config: RunConfig,
  targets: string[],
  rerun = false,
): Pick<RunConfig, "args" | "params"> {
  const { command, args } = config;
  const params = config.kind === "pytest" ? config.params : undefined;
  const direct = commandName(command) === "pytest";
  const runner =
    params?.runnerArgs !== undefined
      ? parseArgs(params.runnerArgs).length
      : direct
        ? 0
        : args.findIndex((a) => commandName(a) === "pytest") + 1;
  if (!runner && !direct && config.kind !== "pytest") return { args: [...args, ...targets] };

  // The form already separates the target and options, including third-party plugin options.
  const rest = params?.options !== undefined ? parseArgs(params.options) : args.slice(runner);
  const options: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    if (rerun && arg === "-k") {
      i++;
      continue;
    }
    if (rerun && arg.startsWith("-k=")) continue;
    if (params?.options === undefined && !arg.startsWith("-")) continue;
    options.push(arg);
    if (VALUE_OPTIONS.has(arg) && i + 1 < rest.length) options.push(rest[++i]!);
  }
  return {
    args: [...args.slice(0, runner), ...options, ...targets],
    ...(params && { params: { ...params, target: formatArgs(targets), options: formatArgs(options) } }),
  };
}

type Outcome = "PASSED" | "FAILED" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS";

const OUTCOME = String.raw`(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)`;
/** `-vv` adds the file an inherited test is declared in. */
const INHERITED = String.raw`(?: <- \S+\.py)?`;
const INHERITED_RE = new RegExp(`${INHERITED}$`);
// `tests/test_x.py::TestC::test_y[1] PASSED   [ 50%]`; a case's `[id]` may hold spaces and outcome words.
const VERBOSE_RE = new RegExp(String.raw`^(\S+\.py::(?:[^[]+?|[^[]+\[.*?\]))${INHERITED}\s+${OUTCOME}(?:\s|$)`);
// `[gw0] [ 50%] PASSED tests/test_x.py::test_add` (xdist)
const XDIST_RE = new RegExp(String.raw`^\[gw\d+\]\s+(?:\[\s*\d+%\]\s+)?${OUTCOME}\s+(\S+\.py::.+?)${INHERITED}\s*$`);
// Short summary: `FAILED tests/test_x.py::test_sub - msg`
const SHORT_SUMMARY_RE = new RegExp(String.raw`^${OUTCOME}\s+(\S+\.py::.+?)\s*$`);
/** What tells a test's subtests apart: `[msg]`, `(i=1)`, `[msg] (i=1)` or `(<subtest>)`. */
const SUBTEST = String.raw`([[(].*?[\])])`;
// `test_x.py::test_y SUBFAILED[msg] (i=1)   [ 50%]`; the pytest-subtests plugin (pytest < 9): `… [msg] (i=1) SUBFAIL`.
// With `-s`, what the test printed may come before the word: that line isn't read.
const VERBOSE_SUBTEST_RE = new RegExp(
  String.raw`^(\S+\.py::[^[\s]+(?:\[.*?\])?)${INHERITED}\s+(?:SUBFAILED${SUBTEST}(?:\s+(?:\[[\s\d/]+%?\]|[\d.]+[a-z]+))?\s*$|SUB(?:PASSED|SKIPPED|XFAIL)[[(]|` +
    String.raw`${SUBTEST} SUB(PASS|FAIL|SKIP|XFAIL|XPASS)(?:\s|$))`,
);
// xdist and the short summary put the id last: `SUBFAILED[msg] (i=1) test_x.py::test_y - msg`
const FAILED_SUBTEST_RE = new RegExp(
  String.raw`^(\[gw\d+\]\s+(?:\[\s*\d+%\]\s+)?)?(?:SUBFAILED${SUBTEST}|${SUBTEST} SUBFAIL) (\S+\.py::.+?)\s*$`,
);
// Short summary of a file that can't be collected: `ERROR tests/test_x.py - msg`
const COLLECT_ERROR_RE = /^ERROR (\S+\.py)(?: - .*)?$/;
// `tests/test_x.py .F.s                                   [100%]`; `R` is a rerun, `u`, `,`, `-`, `y` and `Y` are subtests.
// `run.py -x` is a command.
const PROGRESS_RE = /^(\S+\.py) (?!-\w)([.FEsxXRu,yY-]+)\s*(?:\[\s*\d+%\])?$/;
const SECTION_RE = /^(_+) (.+) (_+)$/;
const LOCATION_RE = /^(\S+\.py):(\d+): /;
const SUMMARY_RE = /^=+ (.*\b(?:passed|failed|error|errors|skipped|deselected|xfailed|xpassed|no tests ran)\b.*?) =+$/;
const BANNER_RE = /^=+ (.*) =+$/;

/** The banner over the sections of the tests with an outcome. */
const BANNERS = new Map<string, Outcome>([
  ["ERRORS", "ERROR"],
  ["FAILURES", "FAILED"],
  ["PASSES", "PASSED"],
  ["XFAILURES", "XFAIL"],
  ["XPASSES", "XPASS"],
]);

const isFailure = (outcome: Outcome) => outcome === "FAILED" || outcome === "ERROR";

function status(outcome: Outcome): Exclude<TestStatus, "running"> {
  switch (outcome) {
    case "PASSED":
    case "XFAIL":
      return "passed";
    case "SKIPPED":
      return "skipped";
    default:
      return "failed";
  }
}

/**
 * `file.py::Class::test[id]` → `[file.py, Class, test, [id]]`: a parametrized case is a child of its
 * test. The id is kept whole (it may hold `::`, `.` or `[`); test names never contain `[`.
 */
const split = (nodeid: string) => {
  const file = nodeid.indexOf("::");
  const open = nodeid.indexOf("[", file + 2);
  const parts = (open < 0 ? nodeid : nodeid.slice(0, open)).split("::").filter(Boolean);
  if (open >= 0 && parts.length > 1) parts.push(nodeid.slice(open));
  return parts;
};

const isCase = (part: string | undefined) => !!part?.startsWith("[");

/** pytest node id of a test path: a case's `[id]` follows its test without `::`. */
export function pytestNodeId(path: readonly string[]): string {
  return isCase(path[path.length - 1]) && path.length > 2
    ? `${path.slice(0, -1).join("::")}${path[path.length - 1]}`
    : path.join("::");
}

/**
 * Where a test is declared, for a test that has no failure line to go to (and for the node
 * grouping a test's cases): its `def` in the file.
 */
function declarations(path: string[], status: TestStatus): TestEvent[] {
  if (path.length < 2) return [];
  const test = path.slice(1).filter((p) => !isCase(p));
  const at = (p: string[]): TestEvent => ({
    type: "location",
    path: p,
    location: { path: path[0]!, resolve: "path", test },
  });
  const out: TestEvent[] = [];
  if (isCase(path[path.length - 1])) out.push(at(path.slice(0, -1)));
  // A failure's own line comes with its section.
  if (status !== "failed") out.push(at(path));
  return out;
}

export function pytestParser(): TestOutputParser {
  /** Tests in the order pytest reported them: as they ran, and in the short summary. */
  let live = new ReportedTests();
  let summary = new ReportedTests();
  /** The outcome whose sections the last banner opened. */
  let banner: Outcome | null = null;
  let section: Section | null = null;
  let shortSummary = false;
  /** Sections wait for the end of the run: without `-v`, ids come after them, in the short summary. */
  let sections: Section[] = [];
  const titles = new Set<string>();

  const add = (to: ReportedTests, outcome: Outcome, path: string[], subtest?: string): TestEvent[] => {
    to.add(outcome, path, subtest);
    const result = status(outcome);
    return [{ type: "result", path, status: result }, ...declarations(path, result)];
  };

  /** The id in `id - message`: the message, and a case's `[id]`, may hold ` - ` too. */
  const summaryId = (text: string, subtest?: string) => {
    const ends = [...text.matchAll(/ - |$/g)].map((m) => text.slice(0, m.index)).reverse();
    return (
      ends.find((id) => live.ids.has(id)) ??
      ends.find((id) => id.includes("[") && titles.has(titleOf(split(id), subtest))) ??
      ends.reverse().find((id) => !id.includes("[", id.indexOf("::")) || id.endsWith("]")) ??
      text
    );
  };

  /** Gives each section to a reported test of its outcome and title. */
  const resolve = (): TestEvent[] => {
    const events: TestEvent[] = [];
    const unresolved: Section[] = [];
    for (const group of groupBy(sections, (s) => `${s.outcome} ${s.title}`)) {
      const { outcome, title, collecting } = group[0]!;
      const reported = summary.outcomes.has(outcome) ? summary : live;
      const candidates = collecting
        ? summary.titled(outcome, "").filter((p) => isCollected(p, title))
        : reported.titled(outcome, title);
      const owners = ownersOf(group, candidates);
      group.forEach((s, i) => {
        const path = owners[i];
        if (!path) return unresolved.push(s);
        reported.remove(outcome, collecting ? "" : title, path);
        // The test's output says which of its subtests failed.
        if (!collecting && title !== titleOf(path)) events.push({ type: "output", path, line: title });
        events.push(...sectionEvents(s, path));
      });
    }
    sections = unresolved;
    return events;
  };

  return {
    feed(line) {
      const events: TestEvent[] = [];
      let m: RegExpExecArray | null;
      // A failed subtest fails its test: pytest itself reports a `TestCase` method as passed.
      if (line.includes(".py::")) {
        if ((m = VERBOSE_SUBTEST_RE.exec(line))) {
          const subtest = m[2] ?? (m[4] === "FAIL" ? m[3] : undefined);
          return subtest ? add(live, "FAILED", split(m[1]!), subtest) : [];
        }
        if ((m = FAILED_SUBTEST_RE.exec(line))) {
          const subtest = m[2] ?? m[3]!;
          if (m[1]) return add(live, "FAILED", split(m[4]!.replace(INHERITED_RE, "")), subtest);
          section = null;
          return add(summary, "FAILED", split(summaryId(m[4]!, subtest)), subtest);
        }
        if ((m = VERBOSE_RE.exec(line))) return add(live, m[2] as Outcome, split(m[1]!));
        if ((m = XDIST_RE.exec(line))) return add(live, m[1] as Outcome, split(m[2]!));
        if ((m = SHORT_SUMMARY_RE.exec(line))) {
          section = null;
          return add(summary, m[1] as Outcome, split(summaryId(m[2]!)));
        }
      }
      if (shortSummary && line.startsWith("ERROR ") && (m = COLLECT_ERROR_RE.exec(line))) {
        return add(summary, "ERROR", [m[1]!]);
      }
      if (!section && line.includes(".py") && (m = PROGRESS_RE.exec(line))) {
        const tests = m[2]!.replace(/[Ru,yY-]/g, "");
        const failed = /[FE]/.test(tests);
        // `u` is a failed subtest, or with `verbosity_subtests` a passed one too: the short summary tells.
        if (!failed && (!tests || m[2]!.includes("u"))) return events;
        const allSkipped = /^[sx]+$/.test(tests);
        events.push({
          type: "result",
          path: [m[1]!],
          status: failed ? "failed" : allSkipped ? "skipped" : "passed",
        });
        return events;
      }
      if (line.startsWith("=") && (m = SUMMARY_RE.exec(line))) {
        section = null;
        shortSummary = false;
        events.push(...resolve());
        const counts: { passed?: number; failed?: number; skipped?: number } = {};
        for (const c of m[1]!.matchAll(/(\d+) (passed|failed|errors?|skipped|xfailed|xpassed)/g)) {
          const n = Number(c[1]);
          if (c[2] === "passed" || c[2] === "xfailed") counts.passed = (counts.passed ?? 0) + n;
          else if (c[2] === "skipped") counts.skipped = n;
          else counts.failed = (counts.failed ?? 0) + n;
        }
        // pytest counts a failed subtest as a failed test, and its test by the test's own outcome.
        const { subtestOf } = summary.subtestOf.length ? summary : live;
        counts.failed &&= counts.failed - subtestOf.length;
        for (const id of new Set(subtestOf)) {
          const own = summary.own.get(id) ?? live.own.get(id);
          if (own && isFailure(own)) continue;
          counts.failed = (counts.failed ?? 0) + 1;
          if (own === "SKIPPED") counts.skipped &&= counts.skipped - 1;
          else counts.passed &&= counts.passed - 1;
        }
        const d = / in ([\d.]+s)/.exec(m[1]!);
        events.push({
          type: "summary",
          ...counts,
          durationMs: parseDuration(d?.[1]),
        });
        return events;
      }
      const title = banner && line.startsWith("_") ? sectionTitle(line) : null;
      if (banner && title) {
        shortSummary = false;
        section = {
          outcome: banner,
          title: title.replace(/^ERROR (?:at \w+ of|collecting) /, "").replace(/^\[doctest\] /, ""),
          collecting: title.startsWith("ERROR collecting "),
          lines: [],
        };
        sections.push(section);
        titles.add(section.title);
        return events;
      }
      if (line.startsWith("=") && (m = BANNER_RE.exec(line))) {
        // A runner that repeats pytest (`ptw`) starts over; a test that runs pytest prints its banner in a section.
        if (m[1] === "test session starts" && !section) {
          live = new ReportedTests();
          summary = new ReportedTests();
        }
        section = null;
        shortSummary = m[1] === "short test summary info";
        banner = BANNERS.get(m[1]!) ?? banner;
        return events;
      }
      if (section) {
        section.lines.push(line);
        const loc = line.includes(".py:") ? LOCATION_RE.exec(line) : null;
        if (loc) section.location ??= { path: loc[1]!, line: Number(loc[2]), resolve: "path" };
      }
      return events;
    },
    end() {
      const events = resolve();
      // Failures that never got a node id: report them under their title.
      for (const s of sections.splice(0)) {
        if (!isFailure(s.outcome)) continue;
        const path = s.collecting ? [s.title] : titleParts(s.title);
        events.push({ type: "result", path, status: "failed" }, ...sectionEvents(s, path));
      }
      return events;
    },
  };
}

/** Reported tests by outcome and section title, each list in report order. */
class ReportedTests {
  readonly ids = new Set<string>();
  readonly outcomes = new Set<Outcome>();
  /** Each test's last outcome, without its subtests. */
  readonly own = new Map<string, Outcome>();
  /** The test of each failed subtest. */
  readonly subtestOf: string[] = [];
  private readonly byTitle = new Map<string, string[][]>();

  add(outcome: Outcome, path: string[], subtest?: string) {
    const id = pytestNodeId(path);
    this.ids.add(id);
    this.outcomes.add(outcome);
    if (subtest) this.subtestOf.push(id);
    else this.own.set(id, outcome);
    const key = `${outcome} ${titleOf(path, subtest)}`;
    const paths = this.byTitle.get(key);
    if (paths) paths.push(path);
    else this.byTitle.set(key, [path]);
  }

  titled(outcome: Outcome, title: string): readonly string[][] {
    return this.byTitle.get(`${outcome} ${title}`) ?? [];
  }

  remove(outcome: Outcome, title: string, path: string[]) {
    const key = `${outcome} ${title}`;
    const paths = this.byTitle.get(key) ?? [];
    this.byTitle.set(
      key,
      paths.filter((p) => p !== path),
    );
  }
}

/** A test's details (traceback, captured output) under its title. */
interface Section {
  outcome: Outcome;
  /** `test_name`, `TestClass.test_name` or either with a case id (`test_name[1.5]`) or a subtest; the file when `collecting`. */
  title: string;
  collecting: boolean;
  lines: string[];
  location?: TestLocation;
}

/** The title of a section heading: it is underlined to the terminal's width, by one `_` at each end when it is longer. */
function sectionTitle(line: string): string | null {
  const m = SECTION_RE.exec(line);
  // `_ _ _ _` separates a traceback's frames.
  if (!m || !/[^_ ]/.test(m[2]!)) return null;
  const fill = m[1]!.length;
  if (fill < 3 && m[2]!.length < 30) return null;
  return m[3]!.length === fill || m[3]!.length === fill + 1 ? m[2]! : null;
}

/** The title pytest gives the section of the test at `path`, or of one of its subtests. */
function titleOf(path: readonly string[], subtest?: string): string {
  const last = path[path.length - 1];
  const title = isCase(last) ? `${path.slice(1, -1).join(".")}${last}` : path.slice(1).join(".");
  return subtest ? `${title} ${subtest}` : title;
}

function titleParts(title: string): string[] {
  const open = title.indexOf("[");
  const parts = (open < 0 ? title : title.slice(0, open)).split(".").filter(Boolean);
  if (open >= 0) parts.push(title.slice(open));
  return parts;
}

/** A collection error's title is relative to the root directory, ids to the working directory. */
const isCollected = (path: readonly string[], title: string) =>
  path.length === 1 && (`/${path[0]}`.endsWith(`/${title}`) || `/${title}`.endsWith(`/${path[0]}`));

const slashed = (path: string) => path.replace(/\\/g, "/");

/** The test each of the sections with one title belongs to: pytest prints both in the order the tests ran. */
function ownersOf(group: readonly Section[], candidates: readonly string[][]): Array<string[] | undefined> {
  const left = [...candidates];
  const take = (i: number) => (i < 0 ? undefined : left.splice(i, 1)[0]);
  if (candidates.length >= group.length) {
    // Only passing tests with captured output have a section: with one missing, the rest can't be told apart.
    if (!isFailure(group[0]!.outcome) && candidates.length > group.length) return [];
    return group.map(() => take(0));
  }
  // With `-s`, an id whose test printed before its outcome isn't seen: the traceback names the file.
  return group.map((s) => take(left.findIndex((p) => !!s.location && slashed(s.location.path) === p[0])));
}

function sectionEvents(section: Section, path: string[]): TestEvent[] {
  const events: TestEvent[] = section.lines.map((line) => ({ type: "output", path, line }));
  // A line in what a passing test printed isn't where it failed.
  if (section.location && isFailure(section.outcome))
    events.push({ type: "location", path, location: section.location });
  return events;
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return [...groups.values()];
}
