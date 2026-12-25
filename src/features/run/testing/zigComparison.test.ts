import { describe, expect, it } from "vitest";
import { parseAll, TestResults } from "./index";
import { zigParser } from "./zig";
import { zigComparison } from "./zigComparison";

// What Zig 0.17.1 prints, paths and addresses shortened.
const EQUAL_ERROR = "FAIL (TestExpectedEqual)";
const lines = (text: string) => text.split("\n");

const STRINGS = `
====== expected this output: =========
a ⏎

b
␃

======== instead found this: =========
a

expected x, found y␃

======================================
First difference occurs on line 1:
expected:
a ⏎
 ^ ('\\x20')
found:
a
 ^ ('\\x0a')`;

const SLICES = `slices differ. first difference occurs at index 1 (0x1)

============ expected this output: =============  len: 2 (0x2)

[0]: 1
[1]: 2

============= instead found this: ==============  len: 1 (0x1)

[0]: 1

================================================
`;

describe("zigComparison", () => {
  it.each([
    ["integers", "expected 7, found 5", "7", "5"],
    ["a print without a line break before it", "log expected 7, found 5", "7", "5"],
    ["a print right before it", "x=5expected 7, found 5", "7", "5"],
    ["types", "expected type u8, found type u16", "u8", "u16"],
    ["slice lengths", "expected slice len 3, found 4", "3", "4"],
    ["a struct with a field named expected", "expected .{ .expected = 1 }, found null", ".{ .expected = 1 }", "null"],
    ["a payload instead of an error", "expected error.A, found 5", "error.A", "5"],
    ["floats", "actual 2, not within absolute tolerance 0.1 of expected 1", "1", "2"],
    ["other floats", "actual -2.25, not within relative tolerance 0.1 of expected 1.5", "1.5", "-2.25"],
  ])("reads %s", (_, line, expected, actual) => {
    expect(zigComparison([line], EQUAL_ERROR)).toEqual({ expected, actual });
  });

  it("reads strings without the marks of trailing spaces and of the end", () => {
    expect(zigComparison(lines(STRINGS), EQUAL_ERROR)).toEqual({
      expected: "a \n\nb\n",
      actual: "a\n\nexpected x, found y",
    });
  });

  it("reads slices as an item per line, an empty one too", () => {
    expect(zigComparison(lines(SLICES), EQUAL_ERROR)).toEqual({ expected: "[0]: 1\n[1]: 2", actual: "[0]: 1" });
    expect(zigComparison(lines(SLICES.replace("\n[0]: 1\n\n====", "\n\n====")), EQUAL_ERROR)?.actual).toBe("");
  });

  it("takes the last assertion, the one that failed the test", () => {
    const deep = ["expected 97, found 98", "Field name incorrect. expected { 97 }, found { 98 }"];
    expect(zigComparison(deep, EQUAL_ERROR)).toEqual({ expected: "{ 97 }", actual: "{ 98 }" });
    expect(zigComparison([...lines(STRINGS), "expected 1, found 2"], EQUAL_ERROR)?.actual).toBe("2");
    expect(zigComparison(["expected 1, found 2", ...lines(STRINGS)], EQUAL_ERROR)?.expected).toBe("a \n\nb\n");
  });

  it("takes the inner values of a deep comparison when the outer ones are cut", () => {
    const deep = ["expected 1, found 2", "Field c incorrect. expected .{ .d = .{ ... } }, found .{ .d = .{ ... } }"];
    expect(zigComparison(deep, EQUAL_ERROR)).toEqual({ expected: "1", actual: "2" });
  });

  it("doesn't take text of the compared strings for an assertion", () => {
    const text = STRINGS.replace("a ⏎\n ^", "expected 1, found 2\r\n ^");
    expect(zigComparison(lines(text), EQUAL_ERROR)?.expected).toBe("a \n\nb\n");
  });

  it("has nothing for other failures", () => {
    expect(zigComparison(["expected calls, found none"], "FAIL (OutOfMemory)")).toBeNull();
    expect(zigComparison(["expected calls"], EQUAL_ERROR)).toBeNull();
    expect(zigComparison(lines(STRINGS).slice(0, 8), EQUAL_ERROR)).toBeNull();
    expect(zigComparison(["expected { ... }, found { ... }"], EQUAL_ERROR)).toBeNull();
  });
});

describe("zig test results", () => {
  const comparisons = (text: string) => {
    const r = new TestResults();
    r.apply(parseAll(zigParser(), text));
    return Object.fromEntries((r.roots[0]?.children ?? []).map((n) => [n.name, n.comparison]));
  };
  const frame = (name: string) => `/work/main.zig:5:14: 0x100ae83ff in ${name} (test)`;
  const trace = (test: string, error: string) =>
    `/zig/lib/std/testing.zig:93:17: 0x100ae79cf in expectEqualInner__func_1168 (test)
                return error.${error};
                ^
${frame(`test.${test}`)}
    try check(); // expected 8, found 9
    ^`;
  const indented = (text: string) => text.replace(/^/gm, "       ");

  it("reads the values printed before the status of a failed test", () => {
    const run = `1/4 main.test.passes...expected 7, found 5
OK
2/4 main.test.int...expected 7, found 5
FAIL (TestExpectedEqual)
${trace("int", "TestExpectedEqual")}
3/4 main.test.strings...${STRINGS.replace("expected x, found y", "FAIL (X)")}
FAIL (TestExpectedEqual)
${trace("strings", "TestExpectedEqual")}
4/4 main.test.other...expected 7, found 5
FAIL (Other)
${trace("other", "Other")}
1 passed; 0 skipped; 3 failed.
`;
    expect(comparisons(run)).toEqual({
      passes: undefined,
      int: { expected: "7", actual: "5" },
      strings: { expected: "a \n\nb\n", actual: "a\n\nFAIL (X)" },
      other: undefined,
    });
  });

  it("reads the values in the failure blocks of zig build test", () => {
    const run = `error: 'main.test.strings' failed:
${indented(STRINGS.slice(1))}
${indented(trace("strings", "TestExpectedEqual"))}
error: 'main.test.other' failed:
       expected 7, found 5
${indented(trace("other", "Other"))}
error: 'main.test.leaks' failed:
       expected 7, found 5
${indented(trace("leaks", "TestExpectedEqual"))}
       [SafeAllocator] (err): leaked [addr: 0x1, len: 0x3]
       ${frame("test.leaks")}
       error: 1 leak, expected 0, found 1
error: 'main.test.no trace' failed:
       expected 1, found 2
Build Summary: 1/3 steps succeeded (1 failed); 0/4 tests passed (4 failed)
`;
    expect(comparisons(run)).toEqual({
      strings: { expected: "a \n\nb\n", actual: "a\n\nexpected x, found y" },
      other: undefined,
      leaks: { expected: "7", actual: "5" },
      "no trace": undefined,
    });
  });

  it("reads the values of a test with .test. in its name, of a doctest and of an unnamed test", () => {
    const failure = (full: string, inFrame: string) => `error: '${full}' failed:
       expected 1, found 2
${indented(trace("", "TestExpectedEqual").replace("test. (", `${inFrame} (`))}
`;
    const run =
      failure("main.test.skips foo.test.zig files", "test.skips foo.test.zig files") +
      failure("main.decltest.bar", "decltest.bar") +
      failure("main.test_1", "test_1");
    const r = new TestResults();
    r.apply(parseAll(zigParser(), run));
    const leaves = r.roots.flatMap((n) => (n.children.length ? n.children : [n]));
    expect(leaves.map((n) => n.comparison)).toEqual(Array(3).fill({ expected: "1", actual: "2" }));
  });

  it.each(["test.previous", "test_1", "decltest.previous"])(
    "does not show the values of another test (%s) when the build runner mixes up their output",
    (other) => {
      const previous = `expected 7, found 5\n${trace("", "TestExpectedEqual").replace("test. (", `${other} (`)}`;
      const direct = `expected 7, found 5\n${frame(other)}\n    return error.TestExpectedEqual;\n    ^`;
      const run = `error: 'main.test.both' failed:
${indented(previous)}
       expected 1, found 2
${indented(trace("both", "TestExpectedEqual"))}
error: 'main.test.cut short' failed:
${indented(previous)}
       expected 1,
error: 'main.test.cut after direct' failed:
${indented(direct)}
       expected 1,
Build Summary: 1/3 steps succeeded (1 failed); 0/3 tests passed (3 failed)
`;
      expect(comparisons(run)).toEqual({
        both: { expected: "1", actual: "2" },
        "cut short": undefined,
        "cut after direct": undefined,
      });
    },
  );

  it("reads the values after any amount of output, unless a line of them is too long", () => {
    const run = (printed: string) => `1/1 main.test.logs...${printed}
FAIL (TestExpectedEqual)
${trace("logs", "TestExpectedEqual")}
0 passed; 0 skipped; 1 failed.
`;
    const values = { expected: "7", actual: "5" };
    expect(comparisons(run(`${"log\n".repeat(45_000)}expected 7, found 5`)).logs).toEqual(values);
    expect(comparisons(run(`${"x".repeat(8000)}\nexpected 7, found 5`)).logs).toEqual(values);
    // The console hands a longer line over in pieces.
    const piece = `expected 7, found ${"5".repeat(8000)}`.slice(0, 8000);
    expect(comparisons(run(`${piece}\n555`)).logs).toBeUndefined();
  });
});
