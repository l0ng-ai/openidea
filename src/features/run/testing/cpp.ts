/**
 * C / C++ test runners, as CLion's Google Test, Catch and Doctest configurations, and CTest:
 * their console output (Catch2 v3: its TeamCity reporter) turned into test tree events.
 */
import { catch2Comparison } from "./cppComparison";
import { phpunitParser } from "./phpunit";
import { serviceMessage } from "./teamcity";
import type { TestEvent, TestLocation, TestOutputParser } from "./types";

export type CppFramework = "gtest" | "catch2" | "doctest" | "ctest";

export const CPP_FRAMEWORKS: ReadonlySet<string> = new Set<CppFramework>(["gtest", "catch2", "doctest", "ctest"]);

/** `path:line` (GCC, Clang) or `path(line)` (MSVC) at the start of a line, then `rest`. */
const SOURCE_AT =
  /^((?:[A-Za-z]:)?[^:()]*?\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|ipp|tpp|inl|cu|m|mm))(?::(\d+)|\((\d+)\))/;

function sourceAt(line: string): { path: string; line: number; rest: string } | null {
  const m = SOURCE_AT.exec(line.trim());
  if (!m) return null;
  return { path: m[1]!, line: Number(m[2] ?? m[3]), rest: line.trim().slice(m[0].length) };
}

const location = (path: string[], at: { path: string; line: number }): TestEvent => ({
  type: "location",
  path,
  location: { path: at.path, line: at.line, resolve: "path" } satisfies TestLocation,
});

// ----------------------------------------------------------------- GoogleTest

const GTEST_RUN = /\[ RUN {6}\] (.+)$/;
/** Before a suite's tests; the line after them ends in a time instead. A typed suite's name can hold spaces and commas. */
const GTEST_SUITE = /^\[-{10}\] \d+ tests? from (?!.* \(\d+ ms total\)$)(.+?)(?:, where .*)?$/;
/** After a suite's tests, and after what its tear-down printed without a newline. */
const GTEST_SUITE_END = /\[-{10}\] \d+ tests? from (.+) \(\d+ ms total\)$/;
/** Around a suite's tests, and at the end of the run. */
const GTEST_RULE = /^\[(?:-{10}|={10})\] /;
const GTEST_VERDICT = /\[(?: {7}OK| {2}FAILED | {2}SKIPPED) \] /g;
const GTEST_DONE = /^\[ +(OK|FAILED|SKIPPED) +\] (.+?)(?:, where .*?)?(?: \((\d+) ms\))?$/;
/** What the summary calls a suite that failed outside its tests, and its leaf in the results tree. */
const GTEST_SUITE_HOOKS = "SetUpTestSuite or TearDownTestSuite";
const GTEST_SUITE_FAILED = new RegExp(`^\\[ {2}FAILED {2}\\] (.+): ${GTEST_SUITE_HOOKS}$`);
/** `t.cpp:3: Failure`, MSVC's `t.cpp(3): error: …`, or an exception, which has no source line. */
const GTEST_FAILURE = /(?::\d+|\(\d+\)|\bunknown file): (?:Failure|error)\b/;

/** `Suite.Name` (`Prefix/Suite.Name/0` for value-parameterized tests) → `[Suite, Name]`. */
function gtestPath(full: string): string[] {
  const dot = full.indexOf(".");
  return dot > 0 ? [full.slice(0, dot), full.slice(dot + 1)] : [full];
}

/** The verdict on the test `name` in `line`, and where it starts: after what the test printed without a newline. */
function gtestVerdict(line: string, name: string): { at: number; done: RegExpExecArray } | null {
  for (const { index } of line.matchAll(GTEST_VERDICT)) {
    const done = GTEST_DONE.exec(line.slice(index));
    if (done?.[2] === name) return { at: index, done };
  }
  return null;
}

/**
 * GoogleTest's console output: `[ RUN      ] Suite.Name`, its output, then `[       OK ]`,
 * `[  FAILED  ]` or `[  SKIPPED ]`. The summary that lists the failed tests again adds no output.
 * What a suite's set-up and tear-down print goes to the suite, their failure to a leaf of its own.
 */
export function gtestParser(): TestOutputParser {
  let current: { name: string; path: string[]; located: boolean } | null = null;
  // A verdict after other text on its line may be printed by the test itself, so a later one replaces it.
  let pending: TestEvent | null = null;
  // Tests with such a verdict: `[  FAILED  ]` after it, at the latest in the summary, still fails them.
  const unsure = new Map<string, string[]>();
  /** The suite whose tests run: before its first test, and after a failure printed since the last one. */
  let suite: { name: string; opening: boolean; failing: boolean } | null = null;
  // What such suites printed from the failure on, until the summary tells whether they failed.
  const failures = new Map<string, string[]>();
  /** The test that starts in `line`: after other text only one of `suite`, whose set-up printed without a newline. */
  const started = (line: string): { name: string; path: string[]; before: string } | null => {
    const run = GTEST_RUN.exec(line);
    if (!run) return null;
    const path = gtestPath(run[1]!);
    if (run.index > 0 && (current || !suite?.opening || path[0] !== suite.name)) return null;
    return { name: run[1]!, path, before: line.slice(0, run.index) };
  };
  const settle = (): TestEvent[] => {
    if (!pending) return [];
    const result = pending;
    current = pending = null;
    return [result];
  };
  /** The events of a line printed between `open`'s tests. */
  const hookOutput = (open: NonNullable<typeof suite>, line: string): TestEvent[] => {
    const path = [open.name];
    const end = GTEST_SUITE_END.exec(line);
    if (end?.[1] === open.name) {
      suite = null;
      return [{ type: "output", path, line: line.slice(0, end.index) }];
    }
    open.failing ||= GTEST_FAILURE.test(line);
    if (!open.failing) return [{ type: "output", path, line }];
    const lines = failures.get(open.name);
    if (lines) lines.push(line);
    else failures.set(open.name, [line]);
    return [];
  };
  const hooksFailed = (name: string): TestEvent[] => {
    const path = [name, GTEST_SUITE_HOOKS];
    const lines = failures.get(name) ?? [];
    failures.delete(name);
    const at = lines.map((l) => (GTEST_FAILURE.test(l) ? sourceAt(l) : null)).find((a) => a);
    return [
      ...lines.map((line): TestEvent => ({ type: "output", path, line })),
      ...(at ? [location(path, at)] : []),
      { type: "result", path, status: "failed" },
    ];
  };
  return {
    feed(line) {
      const run = started(line);
      if (run) {
        const { name, path, before } = run;
        const events = settle();
        if (suite && before) events.push(...hookOutput(suite, before));
        current = { name, path, located: false };
        if (suite) suite = { name: path[0]!, opening: false, failing: false };
        return [...events, { type: "start", path }];
      }
      if ((pending || !current) && GTEST_RULE.test(line)) {
        const name = GTEST_SUITE.exec(line)?.[1];
        suite = name ? { name, opening: true, failing: false } : null;
        return settle();
      }
      if (!current) {
        const late = GTEST_DONE.exec(line);
        const failed = late?.[1] === "FAILED" ? unsure.get(late[2]!) : undefined;
        if (failed) return [{ type: "result", path: failed, status: "failed" }];
        const hooks = GTEST_SUITE_FAILED.exec(line);
        if (hooks) return hooksFailed(hooks[1]!);
        return suite ? hookOutput(suite, line) : [];
      }
      const { name, path } = current;
      const verdict = gtestVerdict(line, name);
      if (verdict) {
        const { at, done } = verdict;
        const status = done[1] === "FAILED" ? "failed" : done[1] === "SKIPPED" ? "skipped" : "passed";
        pending = { type: "result", path, status, ...(done[3] ? { durationMs: Number(done[3]) } : {}) };
        if (at === 0) return settle();
        if (status !== "failed") unsure.set(name, path);
        return [{ type: "output", path, line: line.slice(0, at) }];
      }
      const events: TestEvent[] = [{ type: "output", path, line }];
      const at = sourceAt(line);
      if (at && !current.located && /^:\s*(error: )?(Failure|Skipped|error)\b/.test(at.rest)) {
        current.located = true;
        events.push(location(path, at));
      }
      return events;
    },
    end() {
      const events = [...failures].flatMap(([name, lines]) =>
        lines.map((line): TestEvent => ({ type: "output", path: [name], line })),
      );
      failures.clear();
      // A crash ends the test without a verdict.
      if (current) events.push({ type: "result", path: current.path, status: "failed" });
      current = pending = suite = null;
      return events;
    },
  };
}

// ----------------------------------------------------------------- Catch2

/** Catch2 v3's `--reporter teamcity`: the failure message carries the assertion's `file:line`. */
export function catch2Parser(): TestOutputParser {
  const inner = phpunitParser();
  // A test goes on after a failed `CHECK`: the first values are kept, as for the other frameworks.
  const compared = new Set<string>();
  return {
    feed(line) {
      const events = inner.feed(line);
      const message = serviceMessage(line);
      if (message?.kind !== "testFailed" && message?.kind !== "testIgnored") return events;
      const result = events.find((e) => e.type === "result");
      const comparison = message.kind === "testFailed" ? catch2Comparison(message.attrs.message ?? "") : null;
      if (result && comparison && !compared.has(message.attrs.name ?? "")) {
        compared.add(message.attrs.name ?? "");
        result.comparison = comparison;
      }
      if (!result || events.some((e) => e.type === "location")) return events;
      // The test case's own line comes first, the failed assertion's last.
      const places = (message.attrs.message ?? "")
        .split("\n")
        .map((l) => sourceAt(l))
        .filter((at): at is NonNullable<typeof at> => !!at && !at.rest.trim());
      const at = places.at(-1);
      if (!at) return events;
      const index = events.indexOf(result);
      return [...events.slice(0, index), location(result.path, at), ...events.slice(index)];
    },
  };
}

// ----------------------------------------------------------------- doctest

const DOCTEST_RULE = /^={20,}$/;
const DOCTEST_DURATION = /^(\d+(?:\.\d+)?) s: (.+)$/;

/**
 * doctest's console output with `--duration=true`: a block per test case (`TEST SUITE:`,
 * `TEST CASE:`) holding its failed assertions, then `<seconds> s: <name>` once it ends.
 * Without durations, the tests seen are reported when the run ends.
 */
export function doctestParser(): TestOutputParser {
  const paths = new Map<string, string[]>();
  const failed = new Set<string>();
  const finished = new Set<string>();
  let block: { at: { path: string; line: number } | null; suite: string | null; name: string | null } | null = null;
  // Inside `values: CHECK( … )`, where an empty line belongs to a value.
  let inValues = false;

  const result = (name: string, durationMs?: number): TestEvent[] => {
    const path = paths.get(name);
    if (!path || finished.has(name)) return [];
    finished.add(name);
    const status = failed.has(name) ? "failed" : "passed";
    return [{ type: "result", path, status, ...(durationMs !== undefined ? { durationMs } : {}) }];
  };

  return {
    feed(line) {
      if (DOCTEST_RULE.test(line)) {
        block = { at: null, suite: null, name: null };
        inValues = false;
        return [];
      }
      if (line.startsWith("[doctest]")) {
        block = null;
        return [];
      }
      const duration = DOCTEST_DURATION.exec(line);
      if (duration) {
        block = null;
        return result(duration[2]!, Math.round(Number(duration[1]) * 1_000_000) / 1000);
      }
      if (!block) return [];
      if (!block.name) {
        const at = sourceAt(line);
        if (at && /^:?\s*$/.test(at.rest)) block.at = at;
        else if (line.startsWith("TEST SUITE: ")) block.suite = line.slice("TEST SUITE: ".length).trim();
        else if (line.startsWith("TEST CASE:")) {
          const name = line.slice("TEST CASE:".length).trim();
          block.name = name;
          if (!paths.has(name)) {
            const path = block.suite ? [block.suite, name] : [name];
            paths.set(name, path);
            return [{ type: "start", path }, ...(block.at ? [location(path, block.at)] : [])];
          }
        }
        return [];
      }
      const path = paths.get(block.name)!;
      if (line.startsWith("  values: ")) inValues = true;
      if (line.endsWith(" )")) inValues = false;
      if (!line.trim() && !inValues) return [];
      const events: TestEvent[] = [{ type: "output", path, line }];
      const at = sourceAt(line);
      if (at && /^:\s*(FATAL )?ERROR:/.test(at.rest)) {
        if (!failed.has(block.name)) events.push(location(path, at));
        failed.add(block.name);
      }
      return events;
    },
    end() {
      return [...paths.keys()].flatMap((name) => result(name));
    },
  };
}

// ----------------------------------------------------------------- CTest

const CTEST_START = /^\s*Start\s+\d+: (.+?)\s*$/;
const CTEST_RESULT = /^\s*\d+\/\d+ Test\s+#\d+: (.+?) \.+\s*(\**)\s*(.+?)\s+(\d+(?:\.\d+)?) sec\s*$/;

/**
 * CTest's progress lines (`1/3 Test #1: name ....   Passed    0.01 sec`), each test a leaf; with
 * `--output-on-failure`, the output printed after a failed test goes to that test.
 */
export function ctestParser(): TestOutputParser {
  let failedOutput: string[] | null = null;
  return {
    feed(line) {
      const start = CTEST_START.exec(line);
      if (start) {
        failedOutput = null;
        return [{ type: "start", path: [start[1]!] }];
      }
      const done = CTEST_RESULT.exec(line);
      if (done) {
        const path = [done[1]!];
        const verdict = done[3]!;
        // `Not Run (Disabled)` and `Skipped` (`SKIP_RETURN_CODE`) are skips; `Not Run` alone is a missing executable.
        const status = /^Passed\b/.test(verdict)
          ? "passed"
          : /^(Skipped|Not Run \(Disabled\))/.test(verdict)
            ? "skipped"
            : "failed";
        failedOutput = status === "failed" ? path : null;
        return [
          ...(status === "failed" ? [{ type: "output" as const, path, line: verdict }] : []),
          { type: "result", path, status, durationMs: Math.round(Number(done[4]) * 1000) },
        ];
      }
      if (/^\d+% tests passed/.test(line) || /^Total Test time/.test(line)) failedOutput = null;
      return failedOutput ? [{ type: "output", path: failedOutput, line }] : [];
    },
  };
}

export function cppTestParser(framework: CppFramework): TestOutputParser {
  switch (framework) {
    case "gtest":
      return gtestParser();
    case "catch2":
      return catch2Parser();
    case "doctest":
      return doctestParser();
    case "ctest":
      return ctestParser();
  }
}

// ----------------------------------------------------------------- launching

/** Arguments that make a test executable report what the parser reads. */
export function cppReportingArgs(framework: CppFramework, args: readonly string[]): string[] {
  if (framework === "catch2" && !args.some((a) => a === "-r" || a === "--reporter" || a.startsWith("--reporter=")))
    return [...args, "--reporter", "teamcity"];
  if (framework === "doctest" && !args.some((a) => /^--?(dt-)?(d|duration)(=|$)/.test(a)))
    return [...args, "--duration=true"];
  return [...args];
}

/** A test declared in C / C++ source, as the gutter shows it. */
export interface CppTestDeclaration {
  /** 0-based line. */
  line: number;
  /** `[Suite, Name]` (GoogleTest), `[name]` (Catch2, doctest). */
  path: string[];
  macro: string;
}

/** The string literals of a test name: a long one is wrapped into several that the compiler joins. */
const NAME = String.raw`((?:"(?:[^"\\\n]|\\.)*"\s*)+)`;
/** A fixture class: `Fix`, `Fix<int>` or, with a comma, `(Fix<int, char>)`. */
const FIXTURE = String.raw`(?:[^"(),]+|\s*\([^"()]*\)\s*)`;
/** GoogleTest's macros, those that take a name first, and those that take a fixture before it. */
const TEST_DECL = new RegExp(
  String.raw`^[ \t]*(?:` +
    [
      String.raw`(TEST|TEST_F|TEST_P|TYPED_TEST|TYPED_TEST_P)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)`,
      String.raw`((?:DOCTEST_)?TEST_CASE(?:_TEMPLATE(?:_DEFINE)?)?|SCENARIO|TEMPLATE_(?:PRODUCT_|LIST_)?TEST_CASE(?:_SIG)?)\s*\(\s*${NAME}`,
      String.raw`((?:DOCTEST_)?TEST_CASE_FIXTURE|TEST_CASE_METHOD|TEST_CASE_PERSISTENT_FIXTURE|SCENARIO_METHOD|TEMPLATE_(?:PRODUCT_|LIST_)?TEST_CASE_METHOD(?:_SIG)?)\s*\(${FIXTURE},\s*${NAME}`,
    ].join("|") +
    ")",
  "gm",
);

/** The text of adjacent string literals. */
const joinLiterals = (source: string) =>
  [...source.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1")).join("");

/** `TEST(Suite, Name)` and the like, and `TEST_CASE("name")`, in `content`; their arguments may be wrapped. */
export function cppTestDeclarations(content: string): CppTestDeclaration[] {
  const out: CppTestDeclaration[] = [];
  let line = 0;
  let from = 0;
  for (const m of content.matchAll(TEST_DECL)) {
    line += content.slice(from, m.index).split("\n").length - 1;
    from = m.index;
    if (m[1]) {
      out.push({ line, path: [m[2]!, m[3]!], macro: m[1] });
      continue;
    }
    const macro = (m[4] ?? m[6])!;
    const name = joinLiterals((m[5] ?? m[7])!);
    out.push({ line, path: [macro.startsWith("SCENARIO") ? `Scenario: ${name}` : name], macro });
  }
  return out;
}

/** Escapes the characters a Catch2 test spec, a doctest filter or a regexp would read as syntax. */
const escapeSpec = (name: string, special: RegExp) => name.replace(special, "\\$&");

/** Arguments that run only `test` of a `framework` executable. */
export function cppTestFilter(framework: CppFramework, test: CppTestDeclaration): string[] {
  const [first, second] = test.path;
  switch (framework) {
    case "gtest": {
      if (!second) return [];
      // Value-parameterized: `Prefix/Suite.Name/Param`; typed: `Suite/Type.Name`; type-parameterized:
      // `Prefix/Suite/Type.Name`.
      const pattern =
        test.macro === "TEST_P"
          ? `*${first}.${second}/*`
          : test.macro === "TYPED_TEST_P"
            ? `*/${first}/*.${second}`
            : test.macro === "TYPED_TEST"
              ? `${first}/*.${second}`
              : `${first}.${second}`;
      return [`--gtest_filter=${pattern}`];
    }
    case "catch2": {
      const spec = escapeSpec(first!, /[\\,[\]*"~]/g);
      // TEMPLATE_TEST_CASE("name", …, int, float) registers `name - int`, `name - float`.
      return [test.macro.startsWith("TEMPLATE_") ? `${spec} - *` : spec];
    }
    case "doctest": {
      const spec = escapeSpec(first!, /[\\,*?]/g);
      // TEST_CASE_TEMPLATE("name", T, int, float) registers `name<int>`, `name<float>`.
      return [`--test-case=${test.macro.includes("TEST_CASE_TEMPLATE") ? `${spec}<*` : spec}`];
    }
    case "ctest":
      return [];
  }
}

/** Regexp source over the full names (`Suite.Name`, `name`) of the tests a parameterized, typed or template `test` registers. */
export function cppTestInstances({ macro, path }: CppTestDeclaration): string | undefined {
  const [first, second] = path.map((name) => escapeSpec(name, /[.*+?^${}()|[\]\\]/g));
  // The instantiation's prefix is optional: `INSTANTIATE_TEST_SUITE_P(, Suite, …)`.
  if (macro === "TEST_P") return `^(?:\\w+/)?${first}\\.${second}/\\w+$`;
  if (macro === "TYPED_TEST") return `^${first}/[^/]+\\.${second}$`;
  if (macro === "TYPED_TEST_P") return `^(?:\\w+/)?${first}/[^/]+\\.${second}$`;
  if (macro.startsWith("TEMPLATE_")) return `^${first} - .+$`;
  // Before 2.4.9, doctest leaves out a type without `TYPE_TO_STRING`: `name<>`.
  if (macro.includes("TEST_CASE_TEMPLATE")) return `^${first}<.*>$`;
  return undefined;
}
