import { describe, expect, it } from "vitest";
import { parseComparison } from "./comparison";

const lines = (text: string) => text.replace(/^\n/, "").split("\n");

/** As Jest and Playwright print it: indented, with the number of changed lines. */
const jest = (removed: number, added: number, diff: string, after = "") => [
  "    expect(received).toEqual(expected) // deep equality",
  "",
  `    - Expected  - ${removed}`,
  `    + Received  + ${added}`,
  "",
  ...lines(diff).map((l) => l && `    ${l}`),
  "",
  ...lines(after),
];

const vitest = (diff: string, after = " ❯ src/a.test.ts:5:58") => [
  "AssertionError: expected { a: 1 } to deeply equal { a: 2 }",
  "",
  "- Expected",
  "+ Received",
  "",
  ...lines(diff),
  "",
  ...lines(after),
];

const jestExcerpt = `
      1 | test("cart", () => {
    > 2 |   expect(cart).toEqual({ total: 2 });
        |                ^
      3 | });

      at Object.toEqual (src/a.test.js:2:16)`;

const vitestExcerpt = `
      1| test("cart", () => {
      2|   expect(cart).toEqual({ total: 2 });
       |                ^
      3| });`;

const object = `
  {
    "id": 7,
-   "total": 2,
-   "vat": 1,
+   "total": 3,
  }`;
const sides = { expected: '{\n  "id": 7,\n  "total": 2,\n  "vat": 1,\n}', actual: '{\n  "id": 7,\n  "total": 3,\n}' };

describe("Jest, Vitest and Playwright diffs", () => {
  it("reads both sides of an object's diff", () => {
    expect(parseComparison(jest(2, 1, object, jestExcerpt))).toEqual(sides);
    expect(parseComparison(jest(2, 1, object, "        at /p/tests/cart.spec.ts:2:58"))).toEqual(sides);
    expect(parseComparison(jest(2, 1, object, "    Call Log:\n    - Timeout 200ms exceeded"))).toEqual(sides);
    expect(parseComparison(vitest(object))).toEqual(sides);
    expect(parseComparison(vitest(object, vitestExcerpt))).toEqual(sides);
  });

  it("reads a value missing on one side", () => {
    expect(parseComparison(jest(1, 0, "  [\n    1,\n-   2,\n  ]", jestExcerpt))).toEqual({
      expected: "[\n  1,\n  2,\n]",
      actual: "[\n  1,\n]",
    });
  });

  it("reads single values Vitest prints as a diff", () => {
    expect(parseComparison(vitest("- 2\n+ 1"))).toEqual({ expected: "2", actual: "1" });
  });

  it("keeps the empty lines, dashes and pluses of a multi-line string", () => {
    const diff = "  one\n\n- - two\n+ - three\n-\n  + x";
    const text = { expected: "one\n\n- two\n\n+ x", actual: "one\n\n- three\n+ x" };
    expect(parseComparison(jest(2, 1, diff, jestExcerpt))).toEqual(text);
    expect(parseComparison(vitest(diff, vitestExcerpt))).toEqual(text);
  });

  it("reads on past text that looks like a stack or a source line while changes are missing", () => {
    const diff = "  Error: x\n\n      at f (a.js:1:2)\n- one\n+ two";
    const text = (last: string) => `Error: x\n\n    at f (a.js:1:2)\n${last}`;
    expect(parseComparison(jest(1, 1, diff, jestExcerpt))).toEqual({ expected: text("one"), actual: text("two") });
    expect(parseComparison(vitest(diff))).toEqual({ expected: text("one"), actual: text("two") });
    expect(parseComparison(vitest("- a\n+ b\n\n  1 | x\n- c"))).toEqual({
      expected: "a\n\n1 | x\nc",
      actual: "b\n\n1 | x",
    });
  });

  it("keeps text that looks like a caret or starts with `at`", () => {
    const text = { expected: "a\n\n  | ^\n\nat home", actual: "b\n\n  | ^\n\nat home" };
    const diff = "- a\n+ b\n\n    | ^\n\n  at home";
    expect(parseComparison(jest(1, 1, diff, jestExcerpt))).toEqual(text);
    expect(parseComparison(vitest(diff, vitestExcerpt))).toEqual(text);
  });

  it("reads Jest's mark for an empty first or last line", () => {
    expect(parseComparison(jest(1, 0, "  a\n- ↵", jestExcerpt))).toEqual({ expected: "a\n", actual: "a" });
  });

  it("keeps the line between the parts of a long diff", () => {
    const diff = `
@@ -1,3 +1,3 @@
  [
-   1,
+   0,
    2,
@@ -47,7 +47,7 @@
    46,
-   47,
+   0,
    48,
    49,
    50,
    51,
    52,`;
    expect(parseComparison(jest(2, 2, diff, jestExcerpt))).toEqual({
      expected: "[\n  1,\n  2,\n@@ -47,7 +47,7 @@\n  46,\n  47,\n  48,\n  49,\n  50,\n  51,\n  52,",
      actual: "[\n  0,\n  2,\n@@ -47,7 +47,7 @@\n  46,\n  0,\n  48,\n  49,\n  50,\n  51,\n  52,",
    });
  });

  it("ends a long diff where its last part does", () => {
    const output = [...vitest("@@ -9,2 +9,2 @@\n- a\n+ b\n  @@ -1,1 +1,1 @@"), "  { code: 1 }"];
    expect(parseComparison(output)).toEqual({
      expected: "a\n@@ -1,1 +1,1 @@",
      actual: "b\n@@ -1,1 +1,1 @@",
    });
    expect(parseComparison(vitest("@@ -9,2 +9,2 @@\n- a\n+ b\n  c", "  { code: 1 }"))).toEqual({
      expected: "a\nc",
      actual: "b\nc",
    });
  });

  it("reads a snapshot's diff", () => {
    const output = jest(1, 1, "- <b />\n+ <i />", jestExcerpt).map((l) => l.replace("- Expected", "- Snapshot"));
    expect(parseComparison(output)).toEqual({ expected: "<b />", actual: "<i />" });
  });

  it("reads the values Vitest prints one after the other", () => {
    const output = ["- Expected:", "[", "  1,", "]", "", "+ Received:", '"a', "", 'b"', ""];
    for (const after of [" ❯ src/a.test.ts:5:58", vitestExcerpt, "Serialized Error: { code: 1 }"])
      expect(parseComparison([...output, ...lines(after)])).toEqual({ expected: "[\n  1,\n]", actual: '"a\n\nb"' });
    expect(parseComparison(output.slice(0, 5))).toBeNull();
  });

  it("shows the first of several failures", () => {
    const second = jest(1, 1, "- c\n+ d", jestExcerpt);
    expect(parseComparison([...jest(1, 1, "- a\n+ b", jestExcerpt), ...second])).toEqual({
      expected: "a",
      actual: "b",
    });
    expect(parseComparison(["    Expected: 1", "    Received: 2", "", ...second])).toEqual({
      expected: "1",
      actual: "2",
    });
    expect(parseComparison(['    Expected substring: "a"', '    Received string:    "b"', "", ...second])).toBeNull();
    expect(parseComparison([...jest(5, 1, "- a\n+ b", jestExcerpt), ...second])).toBeNull();
    const types = ["- Expected:", "1", "", "+ Received:", '"a"', "", "AssertionError: expected 1 to be 2", ""];
    expect(parseComparison([...types, "- Expected", "+ Received", "", "- 2", "+ 1"])).toEqual({
      expected: "1",
      actual: '"a"',
    });
  });

  it("reads a diff the stack follows at once", () => {
    const stack =
      "    at Context.<anonymous> (test/cart.test.js:5:16)\n    at process.processImmediate (node:internal/timers:504:21)";
    const unindented = jest(2, 1, object).map((l) => l.slice(4));
    expect(parseComparison([...unindented.slice(0, -2), ...lines(stack)])).toEqual(sides);
    expect(parseComparison([...jest(2, 1, object).slice(0, -2), "        at /p/tests/cart.spec.ts:2:58"])).toEqual(
      sides,
    );
  });

  it("keeps a stack inside the compared text", () => {
    const diff = "- Error: a\n+ Error: b\n      at f (a.js:1:2)\n  end";
    expect(parseComparison(jest(1, 1, diff, jestExcerpt))).toEqual({
      expected: "Error: a\n    at f (a.js:1:2)\nend",
      actual: "Error: b\n    at f (a.js:1:2)\nend",
    });
  });

  it("reads the diffs of matchers that name what they compare", () => {
    for (const [e, r] of [
      ["value", "value"],
      ["message", "message"],
      ["substring", "string"],
    ]) {
      const output = jest(1, 1, "  a\n- b\n+ c", jestExcerpt).map((l) =>
        l.replace("- Expected ", `- Expected ${e} `).replace("+ Received ", `+ Received ${r} `),
      );
      expect(parseComparison(output)).toEqual({ expected: "a\nb", actual: "a\nc" });
    }
  });

  it("isn't misled by what the test printed", () => {
    expect(parseComparison(["Expected: 3 items", ...vitest(object)])).toEqual(sides);
  });

  it("reads on past a code frame in the compared text", () => {
    const frame = "\n    > 1 | foo\n        | ^";
    expect(parseComparison(vitest(`- Error A\n+ Error B\n${frame}\n- hint a\n+ hint b`, vitestExcerpt))).toEqual({
      expected: "Error A\n\n  > 1 | foo\n      | ^\nhint a",
      actual: "Error B\n\n  > 1 | foo\n      | ^\nhint b",
    });
  });

  it("offers nothing when lines of the diff were left out", () => {
    for (const marker of ["… 500 lines not shown …", "... Diff result is truncated"]) {
      expect(parseComparison(vitest(`- a\n${marker}\n+ c`))).toBeNull();
      expect(parseComparison(["- Expected:", "a", "", "+ Received:", "b", marker])).toBeNull();
    }
  });

  it("offers nothing for a diff that is cut off or has no changes", () => {
    expect(parseComparison(jest(2, 1, object).slice(0, 8))).toBeNull();
    expect(parseComparison(vitest("@@ -1,9 +1,9 @@\n- a\n+ b\n  c"))).toBeNull();
    expect(parseComparison(vitest("  a"))).toBeNull();
    expect(parseComparison(["- Expected", "+ Received"])).toBeNull();
    expect(parseComparison(["- Expected behaviour", "+ Received", "", "- a", "+ b"])).toBeNull();
  });
});
