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

  it("keeps brackets inside the actual value", () => {
    const junit = (expected: string, actual: string, ...after: string[]) =>
      parseComparison([...`AssertionFailedError: expected: <${expected}> but was: <${actual}>`.split("\n"), ...after]);
    const frame = "\tat com.acme.Box.<init>(Box.java:3)";
    for (const [expected, actual] of [
      ["List<String>", "List<Integer>"],
      ["<b>one</b>", "<b>two</b>"],
      ["<ul>\n<li>1</li>\n</ul>", "<ul>\n<li>2</li>\n</ul>"],
      ["a -> b", "a -> c"],
      ["x < y", "x < z"],
      ["x > y", "x > z"],
      ["YQ==", "Yg=="],
      ["<!-- a -->\n<r>1</r>", "<!-- a -->\n<r>\n<!-- b -->\n</r>"],
      ["", "[]"],
    ] as const) {
      expect(junit(expected, actual)).toEqual({ expected, actual });
      expect(junit(expected, actual, frame, "> Task :test FAILED", "<done>>")).toEqual({ expected, actual });
      expect(junit(expected, actual, "log: 5 > 3")).toEqual({ expected, actual });
    }
    expect(parseComparison(["Expected <Box<A>>, actual <Box<B>>."])).toEqual({ expected: "Box<A>", actual: "Box<B>" });
    expect(parseComparison(["expected [[1, 2]] but found [[1, 3]]", "\tat a.B.c(B.java:3)"])).toEqual({
      expected: "[1, 2]",
      actual: "[1, 3]",
    });
  });

  it("ends the actual value before the next failure or trailing text", () => {
    expect(parseComparison(["\tA: expected: <1> but was: <2>", "\tA: expected: <List<A>> but was: <List<B>>"])).toEqual(
      { expected: "1", actual: "2" },
    );
    expect(parseComparison(["expected: <1> but was: <2> (retry)", "log <3>"])).toEqual({ expected: "1", actual: "2" });
    expect(parseComparison(["expected: <q> but was: <x < y> (check)", "expected: <1> but was: <2>"])).toEqual({
      expected: "q",
      actual: "x < y",
    });
    expect(parseComparison(["expected [a] but found [x[]", "  1] foo"])).toEqual({ expected: "a", actual: "x[" });
    expect(parseComparison(["\tA: expected: <1> but was: <a < c>", "\tB: expected: <1> but was: <x > y>"])).toEqual({
      expected: "1",
      actual: "a < c",
    });
    expect(parseComparison(["expected [200] but found [500] [id=1]"])).toEqual({ expected: "200", actual: "500" });
    expect(parseComparison(["expected [x] but found [E: boom", "\tat a.B.c(B.java:3)", "]"])).toEqual({
      expected: "x",
      actual: "E: boom\n\tat a.B.c(B.java:3)\n",
    });
    expect(parseComparison(["Expected <1>, actual <2"])).toBeNull();
    expect(parseComparison(["expected [1] but found [2"])).toBeNull();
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
