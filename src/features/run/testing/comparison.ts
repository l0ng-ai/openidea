/**
 * Expected / actual values of an assertion failure, reported by the runner or read from a
 * test's captured output, for the test tree's "Show Diff" (as in IDEA's comparison failure diff).
 */
import { tx } from "@/platform/i18n";
import { cppComparison } from "./cppComparison";
import { jsComparison } from "./jsComparison";
import type { TestNode } from "./results";
import { unittestComparison } from "./unittestComparison";

export interface Comparison {
  expected: string;
  actual: string;
  /** Side labels when the framework doesn't say which side is expected (Rust `left` / `right`, C++). */
  labels?: { expected: string; actual: string };
}

/** The values the runner reported with the failure, else the ones its output shows. */
export function nodeComparison(node: TestNode): Comparison | null {
  return node.comparison ?? cppComparison(node.output) ?? parseComparison(node.output);
}

/**
 * A failure's `Expected:` / `Actual:` output lines, as IDEA prints them under the message: a
 * multi-line value goes on as it is written, a line each.
 */
export function comparisonLines(expected: string | null | undefined, actual: string | null | undefined): string[] {
  return [
    ...(expected == null ? [] : tx`Expected: ${expected}`.split("\n")),
    ...(actual == null ? [] : tx`Actual: ${actual}`.split("\n")),
  ];
}

/** Strips the quotes / angle brackets frameworks wrap values in (`<1>`, `"a"` stays as written). */
const unwrap = (s: string) => s.trim().replace(/^<([\s\S]*)>$/, "$1");

/**
 * The value `text` starts with, without the bracket closing it: `List<A>>` → `List<A>`. The frameworks
 * end the message with that bracket, so it is the first one that ends a line and leaves the value's own
 * brackets paired. A value with an unpaired one (`x < y`) ends with the line of the first closing bracket.
 * Stack frames and the next failure come after the value, unless it holds such a line itself.
 */
function untilClosing(text: string, open: "<" | "[", close: ">" | "]"): string | null {
  const after = text.search(/\n(?:\s*at [^\s(]+\(|.*\bexpected:? ?[<[])/i);
  const output = after >= 0 && text.lastIndexOf(close, after) >= 0 ? text.slice(0, after) : text;
  const endsLine = (at: number) => /^\.?\s*(?:\n|$)/.test(output.slice(at + 1));
  let depth = 0;
  // `->` and `=>` in a value pair with nothing, `-->` pairs with `<!--`.
  for (const m of output.matchAll(/-->|[-=]>|[<>[\]]/g)) {
    const at = m.index + m[0].length - 1;
    if (output[at] === open) depth++;
    else if (output[at] === close) {
      if (depth === 0 && endsLine(at)) return output.slice(0, at);
      if (m[0].length !== 2 && --depth < 0) break;
    }
  }
  const first = output.indexOf(close);
  if (first < 0) return null;
  const lineEnd = output.indexOf("\n", first);
  const last = output.lastIndexOf(close, lineEnd < 0 ? output.length : lineEnd);
  return output.slice(0, endsLine(last) && !output.slice(first, last).includes(open) ? last : first);
}

/**
 * The two sides of the unified diff Minitest prints in place of long or multi-line values. It has only
 * the changed lines and those around them: the `@@` line before each further part stays on both sides.
 */
function minitestDiff(lines: readonly string[]): Comparison | null {
  let at = lines.findIndex((l, i) => l === "--- expected" && lines[i + 1] === "+++ actual") + 2;
  if (at < 2) return null;
  const expected: string[] = [];
  const actual: string[] = [];
  for (let hunk; (hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[at] ?? ""));) {
    if (expected.length || actual.length) {
      expected.push(lines[at]!);
      actual.push(lines[at]!);
    }
    at++;
    let left = Number(hunk[1] ?? 1);
    let right = Number(hunk[2] ?? 1);
    while (left > 0 || right > 0) {
      const line = lines[at++] ?? "";
      // Anything else stands for lines left out of a long output.
      if (!/^[ +-]/.test(line)) return null;
      if (line[0] !== "+" && left--) expected.push(line.slice(1));
      if (line[0] !== "-" && right--) actual.push(line.slice(1));
    }
  }
  return expected.length || actual.length ? { expected: expected.join("\n"), actual: actual.join("\n") } : null;
}

const EXPECTED_LINE = /^\s*Expected:\s+(\S.*)$/;
const ACTUAL_LINE = /^\s*(Actual|But was):\s+(\S.*)$/;

/**
 * xUnit and Minitest: `Expected: x`, then `Actual: y`; NUnit and MSTest's strings: `But was:  y`.
 * Skips what isn't a value: a condition (`Not 1`, `greater than 5`), or an object printed on several lines.
 */
function labelledPair(lines: readonly string[]): Comparison | null {
  for (let i = 1; i < lines.length; i++) {
    const [, label, actual] = ACTUAL_LINE.exec(lines[i]!) ?? [];
    const expected = label && EXPECTED_LINE.exec(lines[i - 1]!)?.[1];
    if (!expected) continue;
    const condition = label === "Actual" ? /^Not / : /^(?!null$)[a-z]|^String /;
    if (condition.test(expected) || /^<[^>]*$/.test(actual!)) continue;
    return { expected, actual: actual! };
  }
  return null;
}

export function parseComparison(output: readonly string[]): Comparison | null {
  // First, as the values it prints may hold lines the others look for.
  const unittest = unittestComparison(output);
  if (unittest) return unittest;
  // Output lines reach the parsers with ANSI escapes already stripped.
  const lines = output;
  const text = lines.join("\n");
  let m: RegExpExecArray | null;
  // Before the others: its lines may hold what they look for.
  const diff = minitestDiff(lines);
  if (diff) return diff;
  // Jest / Vitest / Playwright, for values over several lines.
  const js = jsComparison(lines);
  if (js !== undefined) return js;
  // JUnit / opentest4j / AssertJ / Hamcrest-style: `expected: <x> but was: <y>`.
  if ((m = /expected:\s*(<[\s\S]*?>|\S[^\n]*?)\s*but was:\s*(<?)/.exec(text))) {
    const rest = text.slice(m.index + m[0].length);
    const actual = m[2] ? untilClosing(rest, "<", ">") : null;
    return { expected: unwrap(m[1]!), actual: actual ?? unwrap(m[2] + /^[^\n]*/.exec(rest)![0]) };
  }
  // TestNG `Assert.assertEquals`: `expected [x] but found [y]`.
  if ((m = /expected \[([\s\S]*?)\] but found \[/.exec(text))) {
    const actual = untilClosing(text.slice(m.index + m[0].length), "[", "]");
    if (actual !== null) return { expected: m[1]!, actual };
  }
  // MSTest: `Assert.AreEqual failed. Expected:<x>. Actual:<y>.`, then the source of both or a message.
  if ((m = /Expected:<([\s\S]*?)>\. Actual:</.exec(text))) {
    const rest = text.slice(m.index + m[0].length);
    const end = rest.indexOf(">. 'expected' expression: ");
    const actual = end >= 0 ? rest.slice(0, end) : untilClosing(rest, "<", ">");
    if (actual !== null) return { expected: m[1]!, actual };
  }
  // kotlin.test: `Expected <x>, actual <y>.`
  if ((m = /Expected <([\s\S]*?)>, actual </.exec(text))) {
    const actual = untilClosing(text.slice(m.index + m[0].length), "<", ">");
    if (actual !== null) return { expected: m[1]!, actual };
  }
  // Rust `assert_eq!`: `  left: x` / ` right: y` (the macro doesn't say which one is expected).
  const left = lines.findIndex((l) => /^\s*left:\s/.test(l));
  if (left >= 0 && /^\s*right:\s/.test(lines[left + 1] ?? ""))
    return {
      expected: lines[left]!.replace(/^\s*left:\s*/, ""),
      actual: lines[left + 1]!.replace(/^\s*right:\s*/, ""),
      labels: { expected: "Left", actual: "Right" },
    };
  // Jest / Vitest: `Expected: x` then `Received: y`.
  const exp = lines.findIndex((l, i) => /^\s*Expected:\s/.test(l) && !ACTUAL_LINE.test(lines[i + 1] ?? ""));
  const rec = exp >= 0 ? lines.findIndex((l, i) => i > exp && /^\s*Received:\s/.test(l)) : -1;
  if (exp >= 0 && rec >= 0)
    return {
      expected: lines[exp]!.replace(/^\s*Expected:\s*/, ""),
      actual: lines[rec]!.replace(/^\s*Received:\s*/, ""),
    };
  // Go testify: `expected: x` then `actual  : y`.
  const gexp = lines.findIndex((l) => /^\s*(?:Error:\s+Not equal:\s*)?expected:\s/.test(l));
  const gact = gexp >= 0 ? lines.findIndex((l, i) => i > gexp && /^\s*actual\s*:\s/.test(l)) : -1;
  if (gexp >= 0 && gact >= 0)
    return {
      expected: lines[gexp]!.replace(/^.*?expected:\s*/, ""),
      actual: lines[gact]!.replace(/^\s*actual\s*:\s*/, ""),
    };
  // doctest: `Expected:` and `Got:` blocks, each line indented four spaces.
  const want = lines.indexOf("Expected:");
  const got = want >= 0 ? lines.indexOf("Got:", want + 1) : -1;
  if (want >= 0 && got > want) {
    const block = (from: number, to: number) =>
      lines
        .slice(from, to)
        .map((l) => l.replace(/^ {4}/, ""))
        .join("\n");
    const end = lines.findIndex((l, i) => i > got && !l.startsWith("    "));
    return { expected: block(want + 1, got), actual: block(got + 1, end < 0 ? lines.length : end) };
  }
  // pytest: `assert actual == expected`.
  if ((m = /^(?:E\s+)?(?:AssertionError:\s*)?assert\s+(.+?)\s+==\s+(.+)$/m.exec(text)))
    return { expected: m[2]!.trim(), actual: m[1]!.trim() };
  return labelledPair(lines);
}
