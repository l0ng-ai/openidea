/**
 * IDEA's Import Tests from File: a results tree from the XML that Export Test Results
 * (ours or IDEA's, `<testrun>`) writes, or from a JUnit XML report (`<testsuites>`, `<testsuite>`).
 */
import type { TestCaseReport } from "@/bindings";
import { stripAnsi } from "@/ui/ansi";
import { jvmFailureSite, testReportEvents } from "./store";
import { nodeStatus, TestResults, type TestNode, type TestStatus } from "./testing";
import { parseComparison } from "./testing/comparison";
import { XML_INVALID } from "./testing/export";
import type { TestLocation } from "./testing/types";

export interface ImportedTests {
  results: TestResults;
  /** The run's name, when the file has one. */
  name: string | null;
  /** Lines printed by a suite as a whole that belong to no group of the tree. */
  output: string[];
}

/** Stand for ESC and the BEL that ends some of its sequences, which XML can't hold, until the text is read. */
const ESC = "\uE01B";
const BEL = "\uE007";

/**
 * Reports carry what tests printed, control characters included, raw or as `&#27;`. No XML parser
 * accepts them. In CDATA a reference is plain text.
 */
function parseableXml(xml: string): string {
  return xml
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>|&#(?:x([\da-f]+)|(\d+));/gi, (all, hex?: string, decimal?: string) => {
      if (!hex && !decimal) return all;
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      if (code === 0x1b) return ESC;
      if (code === 0x07) return BEL;
      if (code > 0xffff) return all;
      // Xalan writes an emoji as two references, a surrogate each.
      const char = String.fromCharCode(code);
      return (code >= 0xd800 && code <= 0xdfff) || !char.replace(XML_INVALID, "") ? char : all;
    })
    .replaceAll("\u001b", ESC)
    .replaceAll("\u0007", BEL)
    .replace(XML_INVALID, "")
    .replace(/\p{Surrogate}/gu, "")
    .trimStart();
}

const plain = (text: string) =>
  (text.includes(ESC) ? stripAnsi(text.replaceAll(ESC, "\u001b").replaceAll(BEL, "\u0007")) : text)
    .replaceAll("\u0007", "")
    .replaceAll(BEL, "");
const attr = (e: Element, name: string) => {
  const value = e.getAttribute(name);
  return value === null ? null : plain(value);
};

/** One tree for the JUnit XML reports of a build: Surefire, Gradle and others write a file per test class. */
export interface JunitTree extends ImportedTests {
  unique: ReturnType<typeof uniquePaths>;
  /** Keys of the paths that hold tests, and of the tests' own. No path is both: only leaves are counted. */
  groups: Set<string>;
  tests: Set<string>;
}

export function junitTree(): JunitTree {
  const groups = new Set<string>();
  return { results: new TestResults(), name: null, output: [], unique: uniquePaths(groups), groups, tests: new Set() };
}

const pathKey = (path: readonly string[]) => JSON.stringify(path);

/** The path of a group of tests, numbered where a test has it already. */
function groupPath({ groups, tests }: JunitTree, names: readonly string[]): string[] {
  let path: string[] = [];
  for (const name of names) {
    let next = [...path, name];
    for (let n = 1; tests.has(pathKey(next)); n++) next = [...path, `${name} #${n}`];
    path = next;
    groups.add(pathKey(path));
  }
  return path;
}

/** Null for a file that isn't a test report. A JUnit one is added to `junit`, which is then the result. */
export function parseTestReport(xml: string, junit = junitTree()): ImportedTests | null {
  const doc = new DOMParser().parseFromString(parseableXml(xml), "application/xml");
  const root = doc.documentElement;
  if (!root || doc.querySelector("parsererror")) return null;
  const exported = root.localName === "testrun";
  if (!exported && !/^testsuites?$/.test(root.localName)) return null;
  if (!exported) {
    readJunit(root, junit);
    junit.results.finish(null);
    return junit;
  }
  const results = new TestResults();
  readTestRun(root, results);
  results.finish(null);
  return { results, name: attr(root, "name"), output: [] };
}

const childrenNamed = (e: Element, ...names: string[]) =>
  Array.from(e.children).filter((c) => names.includes(c.localName));

const textOf = (elements: readonly Element[]) => plain(elements.map((e) => e.textContent ?? "").join(""));

/** Adds to a node's output whole: unlike a run's, there is no console that still has what a cap leaves out. */
function addOutput(node: TestNode, text: string) {
  for (const line of text.split(/\r?\n/)) node.output.push(line);
}

const fileLocation = (file: string, line: number | undefined): TestLocation => ({
  path: file.replace(/\\/g, "/"),
  line,
  resolve: "path",
});

/** Sibling tests may share a name (repeated or parameterized ones), tree paths may not: later ones are numbered. */
function uniquePaths(taken: ReadonlySet<string> = new Set()): (parent: readonly string[], name: string) => string[] {
  const used = new Map<string, number>();
  return (parent, name) => {
    const first = pathKey([...parent, name]);
    let n = used.get(first) ?? 0;
    let path = [...parent, name];
    while (used.has(pathKey(path)) || taken.has(pathKey(path))) path = [...parent, `${name} #${++n}`];
    used.set(first, Math.max(n, 1));
    used.set(pathKey(path), 1);
    return path;
  };
}

const TESTRUN_STATUS: Partial<Record<string, TestStatus>> = {
  passed: "passed",
  failed: "failed",
  error: "failed",
  ignored: "skipped",
  terminated: "skipped",
};

function readTestRun(root: Element, results: TestResults) {
  const unique = uniquePaths();
  let failedSuites = 0;
  const visit = (parent: Element, parentPath: string[]) => {
    for (const e of childrenNamed(parent, "suite", "test")) {
      const name = attr(e, "name") ?? "";
      const path = unique(parentPath, name);
      const node = results.node(path);
      node.name = name;
      const status = TESTRUN_STATUS[e.getAttribute("status") ?? ""];
      // A suite's result is that of its tests, unless it failed itself (set-up, tear-down).
      if (status && (e.localName === "test" || status === "failed")) node.own = status;
      node.durationMs = numberOf(e.getAttribute("duration"));
      const url = e.getAttribute("locationUrl") ?? "";
      const [, file, line] = /^file:\/\/(.+?)(?::(\d+))?$/.exec(url) ?? [];
      if (file) node.location = fileLocation(file, numberOf(line ?? null));
      const output = textOf(childrenNamed(e, "output")).replace(/\r?\n$/, "");
      if (output) addOutput(node, output);
      // IDEA names the class (`java:test://com.acme.OrderTest/pay`); our tree has it above the test.
      const className = /^java:\w+:\/\/([^/]+)/.exec(url)?.[1] ?? parentPath.at(-1);
      if (status === "failed" && !file && className) node.location = jvmFailureSite(className, output) ?? undefined;
      const [diff] = childrenNamed(e, "diff");
      if (diff) {
        const comparison = { expected: attr(diff, "expected") ?? "", actual: attr(diff, "actual") ?? "" };
        // The output may tell more: Rust's sides are Left and Right.
        const printed = parseComparison(node.output);
        if (printed?.expected !== comparison.expected || printed.actual !== comparison.actual)
          node.comparison = comparison;
      }
      visit(e, path);
      // Its set-up or tear-down failed though its tests did not: a failure no test counts.
      if (node.own === "failed" && node.children.length && !node.children.some((c) => nodeStatus(c) === "failed"))
        failedSuites++;
    }
  };
  visit(root, []);
  // A runner's own totals can exceed the tests it listed.
  const count = (name: string) =>
    numberOf(
      childrenNamed(root, "count")
        .find((c) => c.getAttribute("name") === name)
        ?.getAttribute("value") ?? null,
    );
  const failed = count("failed");
  results.apply([
    {
      type: "summary",
      passed: count("passed"),
      failed: failedSuites ? Math.max(failed ?? 0, results.counts().failed + failedSuites) : failed,
      skipped: count("ignored"),
      durationMs: numberOf(root.getAttribute("duration")),
    },
  ]);
}

function readJunit(root: Element, tree: JunitTree) {
  const { results, output, unique, tests } = tree;
  const visit = (suite: Element, parentPath: string[]) => {
    const suiteName = (suite.localName === "testsuite" && attr(suite, "name")) || "";
    const suitePath = suiteName ? [...parentPath, suiteName] : parentPath;
    /** The groups of this suite's own tests, by path. */
    const groups = new Map<string, string[]>();
    for (const e of childrenNamed(suite, "testsuite", "testcase")) {
      if (e.localName === "testsuite") {
        visit(e, suitePath);
        continue;
      }
      const className = attr(e, "classname") || "";
      // node:test writes "test" for every class, jest-junit the test's own name: the suites say more.
      const named = className && className !== "test" && className !== attr(e, "name");
      const group = named || !suitePath.length ? [className || "Tests"] : suitePath;
      const at = groupPath(tree, group);
      groups.set(JSON.stringify(group), at);
      const report = readCase(e, className || group.at(-1)!);
      const path = unique(at, report.name);
      tests.add(pathKey(path));
      // `failure`: lines no cap leaves out (`addOutput`).
      results.apply(testReportEvents([report]).map((event) => ({ ...event, path, failure: true })));
      const node = results.node(path);
      node.name = report.name;
      if (report.status === "skipped" && report.message) addOutput(node, report.message);
      const file = e.getAttribute("file");
      if (file) node.location ??= fileLocation(file, numberOf(e.getAttribute("line")));
    }
    // Gradle and others write what the tests printed once, for the whole suite.
    const printed = printedBy(suite);
    if (!printed) return;
    const group =
      groups.size === 1
        ? [...groups.values()][0]
        : (groups.get(JSON.stringify(suitePath)) ?? groups.get(JSON.stringify([suiteName])));
    if (group) addOutput(results.node(group), printed);
    else for (const line of printed.split("\n")) output.push(line);
  };
  visit(root, []);
}

function readCase(e: Element, className: string): TestCaseReport {
  const failures = childrenNamed(e, "failure", "error");
  const [skipped] = childrenNamed(e, "skipped");
  // GoogleTest marks a disabled test only here.
  const notRun = /^(notrun|disabled|skipped)$/i.test(e.getAttribute("status") ?? "");
  const seconds = numberOf(e.getAttribute("time")?.replace(/,/g, "") ?? null);
  return {
    className,
    name: attr(e, "name") || className,
    status: failures.length ? "failed" : skipped || notRun ? "skipped" : "passed",
    durationMs: seconds === undefined ? null : seconds * 1000,
    message: (!failures.length && skipped && failureText(skipped)) || null,
    output: failures.map(failureText).filter(Boolean).join("\n") || null,
    stdout: printedBy(e) || null,
  };
}

/** A failure's message and details, which often begin with the message (`java.lang.AssertionError: message`). */
function failureText(failure: Element): string {
  const message = trimLines(attr(failure, "message") ?? "");
  const details = trimLines(textOf([failure]));
  const head = details.split("\n").slice(0, message.split("\n").length).join("\n");
  return head === message || head.endsWith(`: ${message}`) ? details : [message, details].filter(Boolean).join("\n");
}

const printedBy = (e: Element) =>
  childrenNamed(e, "system-out", "system-err")
    .map((o) => trimLines(textOf([o])))
    .filter((text) => text.trim())
    .join("\n");

const trimLines = (text: string) => text.replace(/\r\n/g, "\n").replace(/^\n+|\s+$/g, "");

function numberOf(value: string | null): number | undefined {
  const n = value ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}
