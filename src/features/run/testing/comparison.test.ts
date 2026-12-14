import { describe, expect, it } from "vitest";
import { nodeComparison, parseComparison } from "./comparison";
import { TestResults } from "./results";

describe("parseComparison", () => {
  it("JUnit / opentest4j", () => {
    expect(parseComparison(["org.opentest4j.AssertionFailedError: expected: <3> but was: <4>"])).toEqual({
      expected: "3",
      actual: "4",
    });
    expect(parseComparison(['expected: "a b"', ' but was: "a c"'])).toEqual({ expected: '"a b"', actual: '"a c"' });
  });

  it("TestNG", () => {
    expect(parseComparison(["java.lang.AssertionError: total expected [3] but found [2]"])).toEqual({
      expected: "3",
      actual: "2",
    });
  });

  it("kotlin.test", () => {
    expect(parseComparison(["java.lang.AssertionError: Expected <1>, actual <2>."])).toEqual({
      expected: "1",
      actual: "2",
    });
  });

  it("jest / vitest", () => {
    expect(
      parseComparison([
        "    expect(received).toBe(expected) // Object.is equality",
        "",
        "    Expected: 3",
        "    Received: 4",
      ]),
    ).toEqual({ expected: "3", actual: "4" });
  });

  it("rust assert_eq! keeps left / right", () => {
    expect(parseComparison(["assertion `left == right` failed", "  left: 3", " right: 4"])).toEqual({
      expected: "3",
      actual: "4",
      labels: { expected: "Left", actual: "Right" },
    });
  });

  it("go testify and pytest", () => {
    expect(
      parseComparison(["\tError:      \tNot equal: ", "\t            \texpected: 3", "\t            \tactual  : 4"]),
    ).toEqual({
      expected: "3",
      actual: "4",
    });
    expect(parseComparison([">       assert add(1, 2) == 4", "E       assert 3 == 4"])).toEqual({
      expected: "4",
      actual: "3",
    });
  });

  it("doctest", () => {
    const output = [
      "Failed example:",
      "    sorted({3, 1})",
      "Expected:",
      "    [1, 3]",
      "    done",
      "Got:",
      "    [1, 2]",
    ];
    expect(parseComparison(output)).toEqual({ expected: "[1, 3]\ndone", actual: "[1, 2]" });
  });

  it("no comparison in other failures", () => {
    expect(parseComparison(["java.lang.IllegalStateException: boom", "\tat com.acme.A.b(A.java:3)"])).toBeNull();
  });
});

describe("nodeComparison", () => {
  const path = ["QuoteTest", "testCarrierNote"];
  const comparison = { expected: "'expected: <air> but was: <sea>'", actual: "'expected: <air>'" };

  function results() {
    const r = new TestResults();
    r.apply([
      { type: "result", path, status: "failed", comparison },
      { type: "output", path, line: "Failed asserting that two strings are identical." },
      { type: "output", path, line: "Expected: 'expected: <air> but was: <sea>'" },
      { type: "output", path, line: "Actual: 'expected: <air>'" },
      { type: "result", path: ["QuoteTest", "testTotal"], status: "failed" },
      { type: "output", path: ["QuoteTest", "testTotal"], line: "expected: <4800> but was: <4700>" },
    ]);
    return r;
  }

  it("prefers the values the runner reported over what the printed lines read as", () => {
    const r = results();
    expect(parseComparison(r.get(path.join("\u0000"))!.output)).toEqual({ expected: "air", actual: "sea" });
    expect(nodeComparison(r.get(path.join("\u0000"))!)).toEqual(comparison);
    expect(nodeComparison(r.get("QuoteTest\u0000testTotal")!)).toEqual({ expected: "4800", actual: "4700" });
  });

  it("keeps the runner's values when the runner names the test's suite in full", () => {
    const r = results();
    r.apply([{ type: "move", from: ["QuoteTest"], into: ["tests/QuoteTest.php (QuoteTest)"] }]);
    expect(nodeComparison(r.get(["tests/QuoteTest.php (QuoteTest)", "testCarrierNote"].join("\u0000"))!)).toEqual(
      comparison,
    );
  });

  it("keeps the runner's values after Clear All", () => {
    const r = results();
    r.clearOutput();
    expect(nodeComparison(r.get(path.join("\u0000"))!)).toEqual(comparison);
    expect(nodeComparison(r.get("QuoteTest\u0000testTotal")!)).toBeNull();
  });
});
