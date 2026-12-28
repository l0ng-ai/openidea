/**
 * The two values of a failed C++ equality assertion, as GoogleTest, Catch2 (its TeamCity reporter) and
 * doctest print them. None of them says which one is expected.
 */
import type { Comparison } from "./comparison";

type Values = [left: string, right: string];

/** How many ends of a value to try, as any amount of the test's own output may follow. */
const MAX_TRIES = 100;

const QUOTED_RE = /^"[\s\S]*"$/;
const isQuoted = (s: string) => s.length > 1 && QUOTED_RE.test(s);

/** `text` without its string and character literals. */
function outsideLiterals(text: string): string {
  const out: string[] = [];
  // Once a quote isn't closed, no later one is: the text is searched for its end only once.
  const unclosed = new Set<string>();
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const quote = text[i]!;
    if ((quote !== '"' && quote !== "'") || unclosed.has(quote)) continue;
    let end = i + 1;
    while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
    if (end >= text.length) {
      unclosed.add(quote);
      continue;
    }
    out.push(text.slice(from, i));
    from = end + 1;
    i = end;
  }
  return out.join("") + text.slice(from);
}

/** Whether the brackets outside `text`'s string and character literals are paired. */
export function isBalanced(text: string): boolean {
  const open: string[] = [];
  for (const [c] of outsideLiterals(text).matchAll(/[()[\]{}]/g)) {
    if (c === "(") open.push(")");
    else if (c === "[") open.push("]");
    else if (c === "{") open.push("}");
    else if (open.pop() !== c) return false;
  }
  return !open.length;
}

/** The only way to cut `text` in two at `separator`; null when there are several, as a value may hold it too. */
function splitAt(text: string, separator: string, isValue: (side: string) => boolean = () => true): Values | null {
  const parts = text.split(separator);
  if (parts.length > MAX_TRIES) return null;
  const splits = parts
    .slice(1)
    .map((_, i): Values => [parts.slice(0, i + 1).join(separator), parts.slice(i + 1).join(separator)])
    .filter((sides) => sides.every(isValue));
  if (splits.length === 1) return splits[0]!;
  // `P{1, 2}, P{1, 3}`: a comma is mostly inside brackets, unlike the ` == ` of a string.
  if (separator !== ", ") return null;
  const paired = splits.filter((sides) => sides.every(isBalanced));
  return paired.length === 1 ? paired[0]! : null;
}

/** Whether the asserted expression, as written in the source, compares with `==`. */
const isEquality = (expression: string) => outsideLiterals(expression).includes("==");

/** Strings of several lines or with letters GoogleTest escapes, without quotes and escapes, unless that hides a character. */
function readable(values: Values, text: (quoted: string) => string | null): Values {
  if (!values.every(isQuoted)) return values;
  const [left, right] = values.map(text);
  if (left == null || right == null || !/[^\t -~]/.test(left + right)) return values;
  return /(?![\n\t ])[\p{C}\p{Z}]/u.test(left + right) ? values : [left, right];
}

// ----------------------------------------------------------------- GoogleTest

/** Ends the line of a failure's location; MSVC's has the message's first line after it. */
const GTEST_FAILURE_RE = /^(?:\S.*:\d+|unknown file): Failure$|^\S.*\(\d+\): error: /;
const GTEST_EQUALITY_RE = /(?:^|: error: )Expected equality of these values:$/;
const GTEST_VALUE = "    Which is: ";
const GTEST_AS_TEXT = "    As Text: ";
/** What GoogleTest prints after the values. */
const GTEST_AFTER_RE = /^(?:With diff:|Ignoring case|Google Test trace:|)$/;

const ESCAPES: Record<string, number> = { "0": 0, a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** The text of a string GoogleTest printed as a literal, a byte at a time; null when it isn't UTF-8. */
function unescape(literal: string): string | null {
  const bytes: number[] = [];
  // `"\xC3" "a"`: a literal is broken off where its next character would go on the escape.
  for (const [token, hex, escaped] of literal.slice(1, -1).matchAll(/\\x([\dA-F]+)|\\(.)|" "|[^\\"]+/g)) {
    if (hex) bytes.push(Number.parseInt(hex, 16));
    else if (escaped) bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
    else if (token !== '" "') for (const byte of new TextEncoder().encode(token)) bytes.push(byte);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** The index of the last line of the expression at `at`: a raw string in it may have several. */
function expressionEnd(lines: readonly string[], at: number): number {
  const raw = /R"([^\s()\\]{0,16})\((?!.*\)\1")/.exec(lines[at]!);
  const end = raw ? lines.findIndex((l, i) => i > at && l.includes(`)${raw[1]}"`)) : at;
  return end < 0 ? at : end;
}

/** A side of the comparison, and the index of the line after it. */
type Side = { text: string; end: number };

/** The side printed from `at` on: an expression, then its value unless it is the same. */
function gtestSide(lines: readonly string[], at: number, unbracketed: () => number): Side | null {
  const expression = lines[at];
  if (!expression?.startsWith("  ")) return null;
  const from = expressionEnd(lines, at) + 1;
  if (!lines[from]?.startsWith(GTEST_VALUE)) return { text: expression.slice(2), end: at + 1 };
  const first = lines[from]!.slice(GTEST_VALUE.length);
  if (isQuoted(first)) {
    // The same string may follow unescaped, in as many lines as it has.
    const shown = lines[from + 1]?.startsWith(GTEST_AS_TEXT) ? (unescape(first)?.split("\n").length ?? 1) : 0;
    return { text: first, end: from + 1 + shown };
  }
  const value = (end: number): Side => ({ text: [first, ...lines.slice(from + 1, end)].join("\n"), end });
  // An empty line ends the message.
  for (let end = from + 1; end <= lines.length && lines[end - 1] !== ""; end++) {
    const side = value(end);
    if (isBalanced(side.text)) return end > from + 1 ? side : value(Math.max(end, unbracketed()));
  }
  return value(from + 1);
}

/** The values under `Expected equality of these values:`. */
function gtestValues(lines: readonly string[]): Values | null {
  const isExpression = (l: string, i: number) => /^ {2}\S/.test(l) && !!lines[i + 1]?.startsWith(GTEST_VALUE);
  // A value of several lines without brackets, as a matrix, goes on up to the other expression and its value.
  const left = gtestSide(lines, 0, () => lines.findIndex((l, i) => i > 1 && isExpression(l, i)));
  if (!left) return null;
  // Then the other one does, too, up to what GoogleTest prints next.
  const right = gtestSide(lines, left.end, () => {
    if (!left.text.includes("\n") || !isBalanced(left.text.split("\n")[0]!)) return 0;
    const after = lines.findIndex((l, i) => i > left.end && GTEST_AFTER_RE.test(l));
    return after < 0 ? lines.length : after;
  });
  return right && [left.text, right.text];
}

function gtestComparison(lines: readonly string[], at: number): Comparison | null {
  const next = lines.findIndex((l, i) => i > at && GTEST_FAILURE_RE.test(l));
  const values = gtestValues(lines.slice(at + 1, next < 0 ? undefined : next));
  return values && sides(readable(values, unescape));
}

// ----------------------------------------------------------------- Catch2

const CATCH2_EXPANSION_RE = /\n {2}(?:CATCH_)?(?:CHECK|REQUIRE)\( ([\s\S]+?) \)\nwith expansion:\n {2}([\s\S]+)\n$/;

/**
 * The values in the `message` its TeamCity reporter gives a failure: `a == b` under `with expansion:`, or
 * with `==` on a line of its own when they are long.
 */
export function catch2Comparison(message: string): Comparison | null {
  const [, assertion, expansion] = CATCH2_EXPANSION_RE.exec(message) ?? [];
  if (!assertion || !expansion || !isEquality(assertion)) return null;
  // A string is in quotes, but not escaped.
  const isValue = (side: string) => side !== "" && (/^"|"$/.test(side) ? isQuoted(side) : true);
  const values = splitAt(expansion, expansion.includes("\n") ? "\n==\n" : " == ", isValue);
  return values && sides(readable(values, (s) => s.slice(1, -1)));
}

// ----------------------------------------------------------------- doctest

const DOCTEST_ERROR_RE = /^\S.*(?::\d+|\(\d+\)): (?:FATAL )?ERROR: /;
const DOCTEST_ASSERTION_RE = /ERROR: (?:DOCTEST_)?(?:FAST_)?(?:CHECK|REQUIRE)(_EQ)?\( ([\s\S]+) \) is NOT correct!$/;
const DOCTEST_VALUES_RE = /^ {2}values: \w+\( /;

/** The values in `values: CHECK( a == b )` or `CHECK_EQ( a, b )`, where a string is neither quoted nor escaped. */
function doctestComparison(lines: readonly string[], at: number): Comparison | null {
  // The assertion has several lines if it holds a raw string that does.
  const error = lines.slice(0, at).findLastIndex((l) => DOCTEST_ERROR_RE.test(l));
  if (error < 0) return null;
  const [, macro, assertion] = DOCTEST_ASSERTION_RE.exec(lines.slice(error, at).join("\n")) ?? [];
  if (!assertion || (!macro && !isEquality(assertion))) return null;
  let first: Values | null = null;
  for (let end = at, tries = 0; end < lines.length && tries < MAX_TRIES; end++) {
    if (end > at && (DOCTEST_ERROR_RE.test(lines[end]!) || lines[end]!.startsWith("  logged: "))) break;
    if (!lines[end]!.endsWith(" )")) continue;
    tries++;
    const text = lines
      .slice(at, end + 1)
      .join("\n")
      .replace(DOCTEST_VALUES_RE, "")
      .slice(0, -2);
    const values = splitAt(text, macro ? ", " : " == ");
    // The ` )` may be one of a value of several lines, unless the brackets before it are paired.
    if (isBalanced(text)) {
      first = values;
      break;
    }
    first ??= values;
  }
  return first && sides(first);
}

// -----------------------------------------------------------------

/** Null for values that print the same, as `{?}` for a type that can't be printed. */
function sides([left, right]: Values): Comparison | null {
  return left === right ? null : { expected: left, actual: right, labels: { expected: "Left", actual: "Right" } };
}

/** The values of the first failed equality in a GoogleTest or doctest test's output. */
export function cppComparison(output: readonly string[]): Comparison | null {
  for (const [at, line] of output.entries()) {
    const comparison = GTEST_EQUALITY_RE.test(line)
      ? gtestComparison(output, at)
      : DOCTEST_VALUES_RE.test(line)
        ? doctestComparison(output, at)
        : null;
    if (comparison) return comparison;
  }
  return null;
}
