/**
 * The two sides of the diff Jest, Vitest and Playwright print for values that take several lines,
 * where `Expected: x` / `Received: y` lines would not do.
 */
import type { Comparison } from "./comparison";

/**
 * `- Expected  - 2` over `+ Received  + 1`; the counts of changed lines are Jest's and Playwright's.
 * Some matchers say what they compare: `- Expected message  - 1`.
 */
const EXPECTED_RE = /^(\s*)- (?:Expected|Snapshot|Expected \w+(?=\s+- \d))(?:\s+- (\d+))?\s*$/;
const RECEIVED_RE = /^\s*\+ (?:Received|Received \w+(?=\s+\+ \d))(?:\s+\+ (\d+))?\s*$/;
/** Values on one line each: `Expected: 1`, `Expected substring: "a"`, then `Received…: …`. */
const EXPECTED_LINE_RE = /^\s*(?:Expected|Snapshot)(?: \w+)?:\s/;
const RECEIVED_LINE_RE = /^\s*Received(?: \w+)?:\s/;
/**
 * `@@ -47,11 +47,12 @@`: the next lines are 11 of the expected value and 12 of the received one. A long
 * diff has only such parts; the line before each further one stays on both sides.
 */
const HUNK_RE = /^@@ -\d+,(\d+) \+\d+,(\d+) @@$/;
/** The source excerpt after a diff, with a caret line under the failing one: `> 2 | expect(…)`, Vitest's `2| expect(…)`. */
const EXCERPT_RE = /^\s+(?:>\s*)?\d*\s*\|/;
const VITEST_EXCERPT_RE = /^\s+(?:\d+|\s)\|/;
const CARET_RE = /^\s+\|\s*\^/;
const STACK_RE = /^ +at .*[:(]/;
/** What Vitest prints after a value: the stack, the error's other properties, its cause, the next error. */
const VITEST_AFTER_RE = /^(?: ❯ |⎯|Serialized Error: |Caused by: |\w*Error: )/;
/** Stands for the rest of a long output, or of a long diff in Vitest. */
export const OMITTED_RE = /^(?:… .+ …|\.\.\. Diff result is truncated)$/;
/** Jest's mark for an empty first or last line. */
const EMPTY_LINE = "↵";

/**
 * The first failure's values, if it printed them as a diff: `null` when a part of the diff is missing,
 * `undefined` when there is no diff or an earlier failure printed its values another way.
 */
export function jsComparison(lines: readonly string[]): Comparison | null | undefined {
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const next = lines[at + 1] ?? "";
    if (EXPECTED_LINE_RE.test(line) && RECEIVED_LINE_RE.test(next)) return undefined;
    if (line === "- Expected:" && lines.includes("+ Received:", at)) return wholeValues(lines, at);
    if (EXPECTED_RE.test(line) && RECEIVED_RE.test(next) && !lines[at + 2]?.trim()) return diffSides(lines, at);
  }
  return undefined;
}

/** Vitest, when the values have no line in common: `- Expected:` and `+ Received:`, each over its value. */
function wholeValues(lines: readonly string[], at: number): Comparison | null {
  const received = lines.indexOf("+ Received:", at);
  let end = received + 1;
  while (end < lines.length && !VITEST_AFTER_RE.test(lines[end]!) && !excerptAt(lines, end, VITEST_EXCERPT_RE)) end++;
  if (lines.slice(at, end).some((l) => OMITTED_RE.test(l))) return null;
  return { expected: joined(lines.slice(at + 1, received)), actual: joined(lines.slice(received + 1, end)) };
}

function diffSides(lines: readonly string[], at: number): Comparison | null {
  const [, indent = "", minus] = EXPECTED_RE.exec(lines[at]!)!;
  const [, plus] = RECEIVED_RE.exec(lines[at + 1]!)!;
  // Vitest prints neither the counts nor an indent.
  const excerpt = indent || minus ? EXCERPT_RE : VITEST_EXCERPT_RE;
  const expected: string[] = [];
  const actual: string[] = [];
  let removed = 0;
  let added = 0;
  /** How long the sides are at the end of the part under the last `@@` line. */
  let part: { expected: number; actual: number } | null = null;
  const complete = () => removed + added > 0 && removed >= Number(minus ?? 0) && added >= Number(plus ?? 0);

  for (let i = at + 3; i < lines.length; i++) {
    const line = lines[i]!;
    const text = line.startsWith(indent) ? line.slice(indent.length) : line.trim() ? null : "";
    const inPart: boolean = part !== null && (expected.length < part.expected || actual.length < part.actual);
    const hunk: RegExpExecArray | null = text !== null && !inPart ? HUNK_RE.exec(text) : null;
    if (hunk) {
      if (part) {
        expected.push(hunk[0]);
        actual.push(hunk[0]);
      }
      part = { expected: expected.length + Number(hunk[1]), actual: actual.length + Number(hunk[2]) };
      continue;
    }
    if (OMITTED_RE.test(line)) return null;
    if (text === null || (part && !inPart)) break;
    // All the changes are read: the stack may follow at once, as in `error.stack`.
    if (minus && !inPart && complete() && stackAt(lines, i)) break;
    // An empty line is an unchanged one, or the end of the diff. Only an indented diff has stack lines like its own.
    const after = lines[i + 1] ?? "";
    if (!text.trim() && !inPart && complete() && (excerptAt(lines, i + 1, excerpt) || (indent && STACK_RE.test(after))))
      break;
    const mark = text.trim() ? /^(?: {2}|[-+](?: |$))/.exec(text)?.[0][0] : " ";
    if (!mark) break;
    const value = text.slice(2) === EMPTY_LINE ? "" : text.slice(2);
    if (mark !== "+") expected.push(value);
    if (mark !== "-") actual.push(value);
    if (mark === "-") removed++;
    if (mark === "+") added++;
  }
  // Cut off: the end of the output is missing.
  if (!complete() || (part && (expected.length < part.expected || actual.length < part.actual))) return null;
  // The empty lines both sides end with separate the diff from what follows.
  while (expected.length && actual.length && !expected.at(-1) && !actual.at(-1)) {
    expected.pop();
    actual.pop();
  }
  return { expected: expected.join("\n"), actual: actual.join("\n") };
}

function excerptAt(lines: readonly string[], from: number, excerpt: RegExp): boolean {
  if (CARET_RE.test(lines[from] ?? "")) return false;
  for (let i = from; i < lines.length && excerpt.test(lines[i]!); i++) if (CARET_RE.test(lines[i]!)) return true;
  return false;
}

/** Whether only stack lines go on from here, up to an empty line. */
function stackAt(lines: readonly string[], from: number): boolean {
  let end = from;
  while (end < lines.length && STACK_RE.test(lines[end]!)) end++;
  return end > from && !lines[end]?.trim();
}

const joined = (lines: readonly string[]) => lines.join("\n").replace(/\n+$/, "");
