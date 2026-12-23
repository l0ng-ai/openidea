/**
 * Expected / actual values of an assertion failure, reported by the runner or read from a
 * test's captured output, for the test tree's "Show Diff" (as in IDEA's comparison failure diff).
 */
import { tx } from "@/platform/i18n";
import type { TestNode } from "./results";
import { unittestComparison } from "./unittestComparison";

export interface Comparison {
  expected: string;
  actual: string;
  /** Side labels when the framework doesn't say which side is expected (Rust `left` / `right`). */
  labels?: { expected: string; actual: string };
}

/** The values the runner reported with the failure, else the ones its output shows. */
export function nodeComparison(node: TestNode): Comparison | null {
  return node.comparison ?? parseComparison(node.output);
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

export function parseComparison(output: readonly string[]): Comparison | null {
  // First, as the values it prints may hold lines the others look for.
  const unittest = unittestComparison(output);
  if (unittest) return unittest;
  // Output lines reach the parsers with ANSI escapes already stripped.
  const lines = output;
  const text = lines.join("\n");
  let m: RegExpExecArray | null;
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
  const exp = lines.findIndex((l) => /^\s*Expected:\s/.test(l));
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
  return null;
}
