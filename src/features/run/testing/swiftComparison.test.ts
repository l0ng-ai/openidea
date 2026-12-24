import { describe, expect, it } from "vitest";
import { nodeComparison } from "./comparison";
import { parseAll, TestResults } from "./index";
import { swiftParser } from "./swift";
import {
  expectationComparison,
  expectationMessageComparison,
  type SwiftExpression,
  xctestEquality,
} from "./swiftComparison";
import { xcresultEvents } from "./xcode";
import run from "./fixtures/swift-test.txt?raw";
import report from "./fixtures/xcresult-tests.json?raw";

const sides = (expected: string, actual: string) => ({
  expected,
  actual,
  labels: { expected: "Left", actual: "Right" },
});

function node(text: string, ...path: string[]) {
  const results = new TestResults();
  results.apply(parseAll(swiftParser(), text));
  return results.get(path.join("\u0000"))!;
}

describe("Show Diff of swift test", () => {
  it("has the values of XCTAssertEqual and #expect", () => {
    expect(nodeComparison(node(run, "TallyTests", "TallyXCTests", "testDeliberatelyFails"))).toEqual(sides("4", "5"));
    expect(nodeComparison(node(run, "TallyTests", "TallySuite", "deliberatelyFails()"))).toEqual(sides("1", "2"));
    expect(nodeComparison(node(run, "TallyTests", "TallySuite", "addsPrices()"))).toBeNull();
  });

  const xctest = (...lines: string[]) =>
    node(
      ["Test Case '-[M.XC testA]' started.", ...lines, "Test Case '-[M.XC testA]' failed (0.1 seconds)."].join("\n"),
      "M",
      "XC",
      "testA",
    );
  const error = (message: string) => `/w/X.swift:5: error: -[M.XC testA] : ${message}`;

  it("reads values of several lines and leaves what the test prints next out", () => {
    const failed = xctest(error('XCTAssertEqual failed: ("a'), "", 'b") is not equal to ("a', 'c") - texts', "printed");
    expect(failed.comparison).toEqual(sides("a\n\nb", "a\nc"));
    expect(failed.output).toEqual(['XCTAssertEqual failed: ("a', "", 'b") is not equal to ("a', 'c") - texts']);
  });

  it("has no values when a printed line could end the message as well", () => {
    const failed = xctest(error('XCTAssertEqual failed: ("a'), 'b") is not equal to ("a', 'c")', 'print("x")');
    expect(failed.comparison).toBeUndefined();
    expect(failed.output).toEqual(['XCTAssertEqual failed: ("a']);
  });

  it("does not end the second value at its first line", () => {
    const failed = xctest(error('XCTAssertEqual failed: ("") is not equal to ("print("a")'), 'print("b")")');
    expect(failed.comparison).toBeUndefined();
  });

  it.each([
    [9_000, true],
    [11_000, false],
  ])("after a value of %d lines, has values: %s", (count, has) => {
    const value = Array.from({ length: count }, (_, i) => (i === 400 && !has ? 'f("x")' : `line ${i}`));
    const failed = xctest(error('XCTAssertEqual failed: ("a") is not equal to ("'), ...value, 'z") - ');
    expect(!!failed.comparison).toBe(has);
  });

  it("reads the message cut short by the next failure, and keeps the first values", () => {
    const failed = xctest(
      error("XCTAssertTrue failed"),
      error('XCTAssertEqual failed: ("a'),
      'b") is not equal to ("c")',
      error('XCTAssertEqual failed: ("1") is not equal to ("2")'),
    );
    expect(failed.comparison).toEqual(sides("a\nb", "c"));
    expect(failed.output).toHaveLength(4);
  });

  it("keeps the rest of a message when the run ends in it", () => {
    const text = [error('XCTAssertEqual failed: ("a'), 'b") is not equal to ("c")'].join("\n");
    expect(node(text, "M", "XC", "testA").output).toEqual(['XCTAssertEqual failed: ("a', 'b") is not equal to ("c")']);
  });

  it("does not carry values over to the next run of a test", () => {
    const parser = swiftParser();
    const feed = (line: string) => parser.feed(line).find((e) => e.type === "result");
    parser.feed(error('XCTAssertEqual failed: ("1") is not equal to ("2")'));
    expect(feed("Test Case '-[M.XC testA]' failed (0.1 seconds).")).toHaveProperty("comparison");
    expect(feed("Test Case '-[M.XC testA]' passed (0.1 seconds).")).not.toHaveProperty("comparison");
  });
});

describe("xctestEquality", () => {
  it.each([
    ['XCTAssertEqual failed: ("1") is not equal to ("2") - ', "1", "2"],
    ['XCTAssertEqual failed: ("f("x")") is not equal to ("") - my message', 'f("x")', ""],
    ['XCTAssertEqual failed: ("Optional(1)") is not equal to ("nil")', "Optional(1)", "nil"],
    ['XCTAssertEqual failed: ("1.0") is not equal to ("2.0") +/- ("0.1") - ', "1.0", "2.0"],
    ['XCTAssertEqualWithAccuracy failed: ("1.0") is not equal to ("2.0") +/- ("0.1")', "1.0", "2.0"],
  ])("reads %s", (message, left, right) => {
    expect(xctestEquality(message)).toEqual({ comparison: sides(left, right), lines: 1 });
  });

  it.each([
    ['XCTAssertNotEqual failed: ("1") is equal to ("1") - '],
    ['XCTAssertLessThan failed: ("2") is not less than ("1") - '],
    ['XCTAssertEqual threw error "B()" - '],
    ['failed - XCTAssertEqual failed: ("1") is not equal to ("2")'],
    // Where a value ends can't be told.
    ['XCTAssertEqual failed: ("a") is not equal to ("b") is not equal to ("c") - '],
    ['XCTAssertEqual failed: ("a") is not equal to ("f("b") - c") - '],
  ])("has no values for %s", (message) => {
    expect(xctestEquality(message)).toBeNull();
  });

  it("offers no diff of values that print the same", () => {
    expect(xctestEquality('XCTAssertEqual failed: ("nan") is not equal to ("nan")')?.comparison).toBeNull();
  });
});

describe("expectationComparison", () => {
  const expression = (sourceCode: string, ...children: [string, string?][]): SwiftExpression => ({
    sourceCode,
    runtimeValue: "false",
    children: children.map(([source, runtimeValue]) => ({ sourceCode: source, runtimeValue })),
  });

  it("reads the values of ==, whatever they hold", () => {
    expect(expectationComparison(expression("a == b", ["a", '"x == y"'], ["b", '"x\ny"']))).toEqual(
      sides('"x == y"', '"x\ny"'),
    );
  });

  it.each([
    ["another operator", expression("a != 1", ["a", "1"], ["1", "2"])],
    ["a call", expression("a.contains(2)", ["a", "[1]"], ["2", "2"])],
    ["conditions", expression("a == b && c", ["a == b", "false"], ["c", "true"])],
    ["a side without a value", expression("a == b", ["a", "1"], ["b"])],
    ["the same text", expression("a == .nan", ["a", "nan"], [".nan", "nan"])],
    ["no operands", { sourceCode: "try f() == 2", runtimeValue: "false" }],
    ["no expression", undefined],
  ])("has no values for %s", (_name, value) => {
    expect(expectationComparison(value)).toBeNull();
  });
});

// Messages of Swift 6.1.
describe("expectationMessageComparison", () => {
  it.each([
    ["(a → 1) == (b → 2)", "1", "2"],
    ["(total([1]) → 1) == 2", "1", "2"],
    ["(a → D<1>) == (D(x: 2) → D<2>)", "D<1>", "D<2>"],
    ['(a → "a == b") == (b → "it\'s "q" → x")', '"a == b"', '"it\'s "q" → x"'],
    ['(a → "héllo\nworld") == ("hello\\nworld" → "hello\nworld")', '"héllo\nworld"', '"hello\nworld"'],
    ['(a → P(x: 1, s: "s")) == P(x: 2, s: "s")', 'P(x: 1, s: "s")', 'P(x: 2, s: "s")'],
  ])("reads %s", (text, left, right) => {
    expect(expectationMessageComparison(`Expectation failed: ${text}`)).toEqual(sides(left, right));
  });

  it.each([
    ["Expectation failed: await f() == 2"],
    ["Expectation failed: a"],
    ["Expectation failed: (a → 1) != 1"],
    ["Expectation failed: (a → [1]).contains(2)"],
    ["Expectation failed: !((a → 1) == 1 → true)"],
    ["Expectation failed: (a == b → false) && (b == 2 → <not evaluated>)"],
    ["Expectation failed: (a → nan) == (Float.nan → nan)"],
    ['Expectation failed: (a → "(x) == y") == "z"'],
    ['Expectation failed: (src → "if f(x) == 1 {").contains("y")'],
    ['Expectation failed: (src → "a) == b").contains("y")'],
    ['Expectation failed: (src → "a) == b") != "z"'],
    ["Expectation failed: (a → x) == y) != 3"],
    ["Issue recorded"],
    [undefined],
  ])("has no values for %s", (message) => {
    expect(expectationMessageComparison(message)).toBeNull();
  });
});

describe("Show Diff of Xcode tests", () => {
  const results = (json: string) => xcresultEvents(json).filter((e) => e.type === "result");

  it("has the values of XCTAssertEqual", () => {
    expect(results(report).map((e) => e.comparison)).toEqual([sides("4", "5"), ...Array(4).fill(undefined)]);
  });

  it("leaves out a test that failed as expected", () => {
    expect(results(report.replace('"result": "Failed"', '"result": "Expected Failure"'))[0]).not.toHaveProperty(
      "comparison",
    );
  });
});
