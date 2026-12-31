import { describe, expect, it } from "vitest";
import { nodeComparison, parseComparison } from "./comparison";
import { TestResults } from "./index";
import { unittestParser } from "./unittest";

/** The values Show Diff opens for unittest's `output`. */
const values = (output: string) => {
  const c = parseComparison(output.split("\n"));
  if (c) expect(c.labels).toEqual({ expected: "First", actual: "Second" });
  return c && [c.expected, c.actual];
};

describe("Python assertEqual failures", () => {
  it("reads the values from the message", () => {
    expect(values("AssertionError: 1 != 2")).toEqual(["1", "2"]);
    expect(values("AssertionError: '1' != 1")).toEqual(["'1'", "1"]);
    expect(values("AssertionError: Decimal('1.0') != None")).toEqual(["Decimal('1.0')", "None"]);
    expect(values("AssertionError: <Color.RED: 1> != <Color.BLUE: 2>")).toEqual(["<Color.RED: 1>", "<Color.BLUE: 2>"]);
    expect(values("AssertionError: 'abc' != 'abd'\n- abc\n?   ^\n+ abd\n?   ^")).toEqual(["'abc'", "'abd'"]);
    expect(
      values(
        "AssertionError: Lists differ: [1, 2] != [1, 3]\n\nFirst differing element 1:\n2\n3\n\n- [1, 2]\n+ [1, 3]",
      ),
    ).toEqual(["[1, 2]", "[1, 3]"]);
  });

  it("finds the values among separators inside them", () => {
    expect(values(`AssertionError: Tuples differ: (1, 'x != y') != (1, "it's : b")`)).toEqual([
      "(1, 'x != y')",
      `(1, "it's : b")`,
    ]);
    expect(values("AssertionError: b'a != \\'' != b\"'\"")).toEqual(["b'a != \\''", 'b"\'"']);
    expect(values("AssertionError: <Book: Don't> != <Book: Dune : Messiah>")).toEqual([
      "<Book: Don't>",
      "<Book: Dune : Messiah>",
    ]);
  });

  it("leaves out the assertion's own message and tolerance", () => {
    expect(values("AssertionError: 'a : b' != 'c' : why : it's a != b")).toEqual(["'a : b'", "'c'"]);
    expect(values("AssertionError: 1.0 != 1.1 within 7 places (0.10000000000000009 difference)")).toEqual([
      "1.0",
      "1.1",
    ]);
    expect(values("AssertionError: 1.0 != 1.5 within 0.1 delta (0.5 difference) : d")).toEqual(["1.0", "1.5"]);
    expect(values("AssertionError: 1 != 5 within timedelta(days=1, seconds=5) delta (4 difference)")).toEqual([
      "1",
      "5",
    ]);
  });

  it("shows multi-line strings as they are", () => {
    expect(values("AssertionError: 'a\\n\\tb\\\\n\\n' != 'a\\n\\xa0c'\n  a\n- \tb\\n\n+ \xa0c")).toEqual([
      "a\n\tb\\n\n",
      "a\n\xa0c",
    ]);
    expect(values("AssertionError: '' != 'a\\nb'\n+ a\n+ b")).toEqual(["", "a\nb"]);
    // Only the line break at the end differs.
    expect(values("AssertionError: 'a\\nb' != 'a\\nb\\n'\n  a\n- b+ b")).toEqual(["a\nb", "a\nb\n"]);
  });

  it("reads shortened values from the diff", () => {
    const list = `AssertionError: Lists differ: ['ite[77 chars]4', 'item number 5', 'item number 6', 'item nu[73 chars] 11'] != ['ite[77 chars]4', 'other', 'item number 6', 'item number 7',[65 chars] 11']

First differing element 5:
'item number 5'
'other'

  ['item number 0',
   'item number 4',
-  'item number 5',
?        ^^^^^^^^^

+  'other',
?     ^^

   'item number 11'] : msg here`;
    expect(values(list)).toEqual([
      "['item number 0',\n 'item number 4',\n 'item number 5',\n 'item number 11']",
      "['item number 0',\n 'item number 4',\n 'other',\n 'item number 11']",
    ]);
    // Shortening may leave a quote open, and ` != ` within the values.
    expect(
      values("AssertionError: {'a[60 chars]x != y': 1} != {'a[60 chars]x != y': 2}\n- {'a': 'x != y': 1}\n+ {'a': 2}"),
    ).toEqual(["{'a': 'x != y': 1}", "{'a': 2}"]);
  });

  describe("of long strings", () => {
    const BODY = Array.from({ length: 12 }, (_, i) => `item number ${i}`);
    /** unittest's message: both reprs with `[n chars]` in place of their common start, then the diff. */
    const failure = (start: string, ends: [string, string], diff: string[]) =>
      `AssertionError: ${ends.map((e) => `'item[${start.length - 4} chars]${e.replaceAll("\n", "\\n")}'`).join(" != ")}\n${diff.join("\n")}`;
    const head = BODY.slice(0, -1);
    const start = `${head.join("\\n")}\\n`;
    const context = head.map((l) => `  ${l}`);

    it("reads them from the diff", () => {
      for (const end of ["", "\n"])
        expect(
          values(
            failure(
              start,
              [`item number 11${end}`, `other${end}`],
              [...context, "- item number 11", "+ other", " : m"],
            ),
          ),
        ).toEqual([BODY.join("\n") + end, [...head, "other"].join("\n") + end]);
      // One of them is short enough to be shown whole.
      expect(
        values(
          `AssertionError: 'a\\n' != 'item[${start.length - 4} chars]'\n- a\n${head.map((l) => `+ ${l}`).join("\n")}`,
        ),
      ).toEqual(["a\n", `${head.join("\n")}\n`]);
    });

    it("reads ones shortened in two places", () => {
      const second = [...BODY.slice(0, 5), "other", "", "- dash", ...BODY.slice(6)];
      const diff = [
        ...BODY.slice(0, 5).map((l) => `  ${l}`),
        "- item number 5",
        "+ other",
        "+ ",
        "+ - dash",
        ...BODY.slice(6).map((l) => `  ${l}`),
      ];
      const message =
        "AssertionError: 'item[66 chars]r 4\\nitem number 5\\nitem number 6\\nitem number[60 chars]r 11' != 'item[66 chars]r 4\\nother\\n\\n- dash\\nitem number 6\\nitem numb[62 chars]r 11'";
      expect(values([message, ...diff].join("\n"))).toEqual([BODY.join("\n"), second.join("\n")]);
    });

    it("shows them shortened when the diff isn't whole", () => {
      const shown = [`'item[${start.length - 4} chars]item number 11'`, `'item[${start.length - 4} chars]other'`];
      const read = (diff: string[]) => values(failure(start, ["item number 11", "other"], diff));
      expect(read([...context, "- item number 11", "+ other"])).not.toEqual(shown);
      // Python before 3.12 puts the last lines on one.
      expect(read([...context, "- item number 11+ other"])).toEqual(shown);
      // The tree keeps only the start and the end of a long output.
      expect(read([...context.slice(0, 5), "… 1,200 lines not shown …", "+ other"])).toEqual(shown);
      // A form feed starts a line of the diff; colours and `\r` are gone from the output.
      expect(read(["- item", "+ item", "  number 0", ...context.slice(1), "- item number 11", "+ other"])).toEqual(
        shown,
      );
    });
  });

  it("shows shortened lists when the diff isn't whole", () => {
    const shown = ["['0[5102 chars]299']", "['1[5112 chars]300']"];
    const read = (...lines: string[]) =>
      values(
        `AssertionError: Lists differ: ${shown.join(" != ")}\n\nFirst differing element 0:\n'0'\n'1'\n\n${lines.join("\n")}`,
      );
    expect(read("Diff is 6162 characters long. Set self.maxDiff to None to see it.", "", "  [1]")).toEqual(shown);
    expect(read("- ['0',", "+ ['1',", "   '2',", "… 1,200 lines not shown …")).toEqual(shown);
    expect(read("- ['0'", "+ ['1'] : why", "  - [one]")).toEqual(shown);
  });

  it("takes no lines of the assertion's message for the diff", () => {
    expect(values("AssertionError: None != 'item[90 chars]11' : why\n  - one\n  - two")).toEqual([
      "None",
      "'item[90 chars]11'",
    ]);
    expect(
      values(
        "AssertionError: {'a': [90 chars]0} != {'a': [90 chars]1}\n- {'a': 0}\n+ {'a': 1} : why\n  - one\n  - [two]",
      ),
    ).toEqual(["{'a': 0}", "{'a': 1}"]);
  });

  it("leaves the assertion's message out of shortened values", () => {
    expect(values("AssertionError: {'k[95 chars]5': 'x'} != {'k[95 chars]5': 'y'} : why")).toEqual([
      "{'k[95 chars]5': 'x'}",
      "{'k[95 chars]5': 'y'}",
    ]);
    expect(values("AssertionError: ['a[90 chars], 'b'] != None : why")).toEqual(["['a[90 chars], 'b']", "None"]);
  });

  it("shows shortened lists when an element has an unpaired bracket", () => {
    const shown = ["[<Book: smile :[90 chars]11>]", "[<Book: other :[90 chars]11>]"];
    const diff = ["- [<Book: smile :) 0>,", "+ [<Book: other :) 0>,", "   <Book: 11>]"];
    expect(values([`AssertionError: ${shown.join(" != ")}`, ...diff].join("\n"))).toEqual(shown);
  });

  it("takes only the failure's own message", () => {
    const logged = ["Traceback (most recent call last):", "AssertionError: 7 != 8"];
    expect(values([...logged, "Traceback (most recent call last):", "AssertionError: 1 != 2"].join("\n"))).toEqual([
      "1",
      "2",
    ]);
    expect(
      values([...logged, "Traceback (most recent call last):", "AssertionError: False is not true"].join("\n")),
    ).toBeNull();
    // pytest prints what the test logged after the failure.
    const chained = "During handling of the above exception, another exception occurred:";
    const captured = ["----- Captured log call -----", chained, ...logged];
    expect(values(["E       AssertionError: 500 != 200", ...captured].join("\n"))).toEqual(["500", "200"]);
    expect(parseComparison(["E       assert 3 == 4", ...captured])).toEqual({ expected: "4", actual: "3" });
  });

  it("reads the last of chained failures", () => {
    const chained = "During handling of the above exception, another exception occurred:";
    expect(values(`AssertionError: 1 != 2\n\n${chained}\n\nAssertionError: 3 != 4`)).toEqual(["3", "4"]);
    expect(values(`AssertionError: 1 != 2\n\n${chained}\n\nValueError: x`)).toBeNull();
  });

  it("reads them under pytest", () => {
    // The message given to a plain `assert` isn't its values.
    expect(parseComparison(["E       AssertionError: 404 != 200", "E       assert 3 == 4"])).toEqual({
      expected: "4",
      actual: "3",
    });
    const output = [
      "    def test_dict(self):",
      ">       self.assertEqual(a, b)",
      "E       AssertionError: {'ite[68 chars] 3': 3} != {'ite[68 chars] 3': 0}",
      "E         {'item number 0': 0,",
      "E       -  'item number 3': 3}",
      "E       ?                   ^",
      "E       ",
      "E       +  'item number 3': 0}",
      "E       ?                   ^",
      "",
      "  test_ut.py:5: AssertionError",
    ];
    expect(values(output.join("\n"))).toEqual([
      "{'item number 0': 0,\n 'item number 3': 3}",
      "{'item number 0': 0,\n 'item number 3': 0}",
    ]);
  });

  it("reads them under Django's runner", () => {
    const parser = unittestParser();
    const results = new TestResults();
    const output = [
      "test_total (shop.tests.CartTests.test_total) ... FAIL",
      "",
      "=".repeat(70),
      "FAIL: test_total (shop.tests.CartTests.test_total)",
      "-".repeat(70),
      "Traceback (most recent call last):",
      '  File "/app/shop/tests.py", line 9, in test_total',
      "    self.assertEqual(cart.lines(), 'a\\nExpected: 1\\nReceived: 2')",
      "AssertionError: 'a\\nb' != 'a\\nExpected: 1\\nReceived: 2'",
      "  a",
      "- b",
      "+ Expected: 1",
      "+ Received: 2",
      "",
      "",
      "-".repeat(70),
      "Ran 1 test in 0.001s",
    ];
    for (const line of output) results.apply(parser.feed(line));
    expect(nodeComparison(results.get("shop.tests\u0000CartTests\u0000test_total")!)).toMatchObject({
      expected: "a\nb",
      actual: "a\nExpected: 1\nReceived: 2",
    });
  });

  it("offers nothing for other failures", () => {
    for (const output of [
      "AssertionError: 1 == 1",
      "AssertionError: False is not true",
      "AssertionError: Items in the first set but not the second:\n2\nItems in the second set but not the first:\n3",
      "AssertionError: the first total != the second one",
      "AssertionError: 1 != 2 != 3",
      "E       AssertionError: assert 1 != 1",
      "E       AssertionError: 404 != 200\nE       assert 3 != 4",
      "AssertionError: total != expected_total",
      "AssertionError: None != Foo(\n  a=1,\n)",
      "ValueError: 1 != 2",
    ])
      expect(values(output)).toBeNull();
  });
});
