/**
 * PHPUnit (and Pest, which runs on it) through `--teamcity`: one `##teamcity[…]` service message per
 * suite and test event, with the exact `Class::method` names and failure details. Tests are reported as
 * `[...suites, test]`: the configured suite (`Unit`), the class, then the method (with its data set).
 */
import { comparisonLines } from "./comparison";
import { serviceMessage } from "./teamcity";
import type { TestEvent, TestOutputParser } from "./types";

/** `php_qn:///app/tests/FooTest.php::\App\FooTest::testBar` → the file. */
function hintFile(hint: string | undefined): string | null {
  const m = /^(?:php|pest)_qn:\/\/(.+?\.php)(?:::|$)/.exec(hint ?? "");
  return m ? m[1]! : null;
}

/** First stack frame inside the project (not `vendor/`): `/app/tests/FooTest.php:12`. */
function failureLocation(details: string): { path: string; line: number } | null {
  for (const line of details.split("\n")) {
    const frame = line.trim();
    // Pest's "at " permits spaces even in the first directory. Exclude prose before a path.
    if (!frame.startsWith("at ") && (/^[^/\\\s]+\s/.test(frame) || /\s[/\\]/.test(frame))) continue;
    const m = /^(?:at )?((?:[A-Za-z]:)?[^:]+\.php):(\d+)$/.exec(frame);
    if (m && !/(?:^|[/\\])vendor[/\\]/.test(m[1]!)) return { path: m[1]!, line: Number(m[2]) };
  }
  return null;
}

export function phpunitParser(): TestOutputParser {
  /** Open suites, outermost first (the data-provider suite `Class::method` is one of them). */
  const suites: string[] = [];
  const open = new Map<string, { path: string[]; file: string | null; done: boolean }>();

  /** A data-provider suite is named `Class::method`; its data sets belong under the method (the class is open already). */
  const suitePath = (): string[] =>
    suites.map((s) => {
      const at = s.lastIndexOf("::");
      return at > 0 ? s.slice(at + 2) : s;
    });

  return {
    feed(line) {
      const message = serviceMessage(line);
      if (!message) return [];
      const { kind, attrs: a } = message;
      const name = a.name ?? "";
      const events: TestEvent[] = [];
      switch (kind) {
        case "testSuiteStarted":
          suites.push(name);
          break;
        case "testSuiteFinished":
          if (suites[suites.length - 1] === name) suites.pop();
          break;
        case "testStarted": {
          const path = [...suitePath(), name];
          open.set(name, { path, file: hintFile(a.locationHint), done: false });
          events.push({ type: "start", path });
          break;
        }
        case "testFailed":
        case "testIgnored": {
          const test = open.get(name);
          if (!test) break;
          const details = a.details ?? "";
          // `type='comparisonFailure'`: IDEA offers the diff when both values are there.
          const comparison =
            kind === "testFailed" && a.expected !== undefined && a.actual !== undefined
              ? { expected: a.expected, actual: a.actual }
              : undefined;
          const values = comparison ? comparisonLines(comparison.expected, comparison.actual).join("\n") : "";
          const text = [a.message, values, details].filter(Boolean).join("\n");
          for (const l of text.split("\n")) events.push({ type: "output", path: test.path, line: l });
          const at = failureLocation(details) ?? (test.file ? { path: test.file, line: undefined } : null);
          if (at) {
            events.push({
              type: "location",
              path: test.path,
              location: { path: at.path, ...(at.line ? { line: at.line } : {}), resolve: "path" },
            });
          }
          events.push({
            type: "result",
            path: test.path,
            status: kind === "testIgnored" ? "skipped" : "failed",
            ...(comparison ? { comparison } : {}),
          });
          test.done = true;
          break;
        }
        case "testFinished": {
          const test = open.get(name);
          if (!test) break;
          open.delete(name);
          // A failed or ignored test already has its result; the finish only reports a pass.
          if (!test.done) {
            events.push({
              type: "result",
              path: test.path,
              status: "passed",
              ...(a.duration ? { durationMs: Number(a.duration) } : {}),
            });
          }
          break;
        }
      }
      return events;
    },
  };
}

// ----------------------------------------------------------------- command lines

/** PHPUnit 13.4 options with required values. Keep in sync with PHPUNIT_VALUE_OPTIONS in mcp/run/targets.rs. */
const VALUE_OPTIONS = new Set([
  "-c",
  "-d",
  "--atleast-version",
  "--bootstrap",
  "--cache-directory",
  "--columns",
  "--configuration",
  "--coverage-clover",
  "--coverage-cobertura",
  "--coverage-crap4j",
  "--coverage-filter",
  "--coverage-html",
  "--coverage-jsonl",
  "--coverage-openclover",
  "--coverage-php",
  "--coverage-xml",
  "--covers",
  "--default-time-limit",
  "--diff-context",
  "--exclude-filter",
  "--exclude-group",
  "--exclude-testsuite",
  "--extension",
  "--filter",
  "--generate-baseline",
  "--group",
  "--include-path",
  "--list-tests-xml",
  "--log-events-text",
  "--log-events-verbose-text",
  "--log-junit",
  "--log-otr",
  "--log-teamcity",
  "--order-by",
  "--random-order-seed",
  "--repeat",
  "--requires-php-extension",
  "--retry",
  "--run-test-id",
  "--test-files-file",
  "--test-id-filter-file",
  "--test-suffix",
  "--testdox-html",
  "--testdox-text",
  "--testsuite",
  "--timeout",
  "--use-baseline",
  "--uses",
]);

const RUNNER = /(^|[/\\])(phpunit|pest)(\.phar|\.bat)?$/;
const PHP = /(^|[/\\])php[\d.]*(\.exe)?$/i;

/**
 * Number of arguments up to and including the runner (`-d memory_limit=1G vendor/bin/phpunit` under `php`);
 * PHPUnit's own options follow. Keep in sync with phpunit_runner_len in mcp/run/targets.rs.
 */
function runnerLength(command: string, args: readonly string[]): number {
  if (RUNNER.test(command)) return 0;
  let i = 0;
  // PHP's `-d` and `-c` take a value, which may be attached (`-dmemory_limit=1G`).
  if (PHP.test(command)) while (args[i]?.startsWith("-")) i += args[i] === "-d" || args[i] === "-c" ? 2 : 1;
  return RUNNER.test(args[i] ?? "") ? i + 1 : 0;
}

/** Splits the arguments after the runner into options and positional targets. */
function splitArgs(rest: readonly string[], dropFilter: boolean): { options: string[]; targets: string[] } {
  const options: string[] = [];
  const targets: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("-")) targets.push(arg);
    else if (VALUE_OPTIONS.has(arg) && i + 1 < rest.length) {
      if (!(dropFilter && arg === "--filter")) options.push(arg, rest[i + 1]!);
      i++;
    } else if (!(dropFilter && arg.startsWith("--filter="))) options.push(arg);
  }
  return { options, targets };
}

/**
 * `args` running `target` (a file or directory) and/or a `--filter` pattern in place of the command's own.
 * PHPUnit stops parsing options at the first path, so everything is placed before it.
 */
export function phpunitArgs(
  command: string,
  args: readonly string[],
  run: { target?: string; filter?: string },
): string[] {
  const n = runnerLength(command, args);
  const { options, targets } = splitArgs(args.slice(n), run.filter !== undefined);
  return [
    ...args.slice(0, n),
    ...options,
    ...(run.filter === undefined ? [] : ["--filter", run.filter]),
    ...(run.target === undefined ? targets : [run.target]),
  ];
}

/** Options that choose what PHPUnit prints; the ones writing a report to a file go along with `--teamcity`. */
const OUTPUT_OPTIONS = new Set(["--teamcity", "--testdox", "--no-output"]);

/** `--log-teamcity` to a stream (`php://stdout`, `/dev/stderr`) already prints the service messages. */
const TEAMCITY_TO_STREAM = /^--log-teamcity[= ](php:\/\/|\/dev\/)/;

/** `--teamcity` ahead of any path, unless the run already picked a result format. */
export function withTeamcity(command: string, args: readonly string[]): string[] {
  const chosen = args.some(
    (a, i) => OUTPUT_OPTIONS.has(a) || TEAMCITY_TO_STREAM.test(a) || TEAMCITY_TO_STREAM.test(`${a} ${args[i + 1]}`),
  );
  if (chosen) return [...args];
  const n = runnerLength(command, args);
  return [...args.slice(0, n), "--teamcity", ...args.slice(n)];
}

const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const CLASS_NAME = /^\\?[A-Z]\w*(?:\\\w+)*$/;

const isTestName = (name: string, parent: string) =>
  /^[a-z_]\w*$/.test(name) || !CLASS_NAME.test(name) || (CLASS_NAME.test(parent) && parent.includes("\\"));

/**
 * `--filter` pattern selecting the tests at `paths` (`[suite, class, method]`, a data set under its method).
 * PHPUnit matches `Class::method with data set …`; a class or suite node selects by its name.
 */
export function phpunitFilter(paths: readonly (readonly string[])[], kind?: "test" | "suite" | "leaf"): string {
  const parts = new Set<string>();
  for (const path of paths) {
    const last = path[path.length - 1] ?? "";
    const dataSet = / with data set .*$/.test(last);
    const method = last.replace(/ with data set .*$/, "");
    // A data set sits under a node named after its method (the data-provider suite).
    const cls = path[path.length - (dataSet ? 3 : 2)];
    // A setUpBeforeClass failure appears as a leaf named after its class.
    const ambiguous = kind === undefined || (kind === "leaf" && !dataSet && method === cls);
    if (cls && (ambiguous ? isTestName(method, cls) : kind !== "suite"))
      parts.add(`${escapePattern(cls)}::${escapePattern(method)}( with data set .*)?`);
    else parts.add(`${escapePattern(last)}::.*`);
  }
  return `/(${[...parts].join("|")})$/`;
}

export function pestFilter(describes: readonly string[], name?: string): string {
  const prefix = describes.map((d) => `\`${d}\` → `).join("");
  return name === undefined
    ? `/::${escapePattern(prefix)}/`
    : `/::${escapePattern(prefix + name)}( with data set .*)?$/`;
}
