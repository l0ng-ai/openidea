/**
 * The two values of a failed equality in a Swift test: XCTest's message, and the expression Swift Testing's
 * event stream gives with an issue. Neither says which one is expected.
 */
import type { Comparison } from "./comparison";
import { isBalanced } from "./cppComparison";

const XCT_EQUAL_RE = /^XCTAssertEqual(?:WithAccuracy)? failed: \("/;
const XCT_SEPARATOR = '") is not equal to ("';
/** Ends the second value, with the accuracy; the test's own message follows (on Linux, its dash without one, too). */
const XCT_END_RE = /"\)(?: \+\/- \("[^"\n]*"\))?(?= - |$)/gm;

/** Whether `line` starts the message of a failed `XCTAssertEqual`. */
export const isXctestEquality = (line: string) => XCT_EQUAL_RE.test(line);

/**
 * Reads `XCTAssertEqual failed: ("a") is not equal to ("b") - message`, and how many lines of `text` it takes
 * up to the end of the values. They are not escaped: null when one holds text that could as well end it.
 */
export function xctestEquality(text: string): { comparison: Comparison | null; lines: number } | null {
  const start = XCT_EQUAL_RE.exec(text);
  if (!start) return null;
  const [left, right, ...more] = text.slice(start[0].length).split(XCT_SEPARATOR);
  if (right === undefined || more.length) return null;
  const ends = [...right.matchAll(XCT_END_RE)];
  if (ends.length !== 1) return null;
  const actual = right.slice(0, ends[0]!.index);
  return { comparison: sides(left!, actual), lines: `${left}${actual}`.split("\n").length };
}

/** An expression of the event stream, with its value where it was evaluated. */
export interface SwiftExpression {
  sourceCode?: string;
  runtimeValue?: string;
  children?: SwiftExpression[];
}

/** The values of `#expect(a == b)`, from its expression. */
export function expectationComparison(expression: SwiftExpression | undefined): Comparison | null {
  const [left, right, ...more] = expression?.children ?? [];
  if (!right || more.length || expression!.sourceCode !== `${left!.sourceCode} == ${right.sourceCode}`) return null;
  if (left!.runtimeValue === undefined || right.runtimeValue === undefined) return null;
  return sides(left!.runtimeValue, right.runtimeValue);
}

/** Whether `side` can be a whole operand rather than a part of one that holds the operator. */
const isWhole = (side: string) => isBalanced(side) && side.split('"').length % 2 === 1;

/**
 * The same from the message of a toolchain that gives no expression (seen with Swift 6.1):
 * `Expectation failed: (a → 1) == (b → 2)`, where a side that prints as it is written has no arrow.
 */
export function expectationMessageComparison(message: string | undefined): Comparison | null {
  const [left, right, ...more] = message?.split(") == ") ?? [];
  const value = /^Expectation failed: \(.+? → ([\s\S]*)$/.exec(left ?? "")?.[1];
  if (value === undefined || right === undefined || more.length || !isWhole(value) || !isWhole(right)) return null;
  return sides(value, /^\(.+? → ([\s\S]*)\)$/.exec(right)?.[1] ?? right);
}

/** Null for values that print the same, as two objects of a class or `nan`. */
function sides(left: string, right: string): Comparison | null {
  return left === right ? null : { expected: left, actual: right, labels: { expected: "Left", actual: "Right" } };
}
