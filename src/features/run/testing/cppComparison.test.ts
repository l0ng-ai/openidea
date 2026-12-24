import { describe, expect, it } from "vitest";
import { nodeComparison } from "./comparison";
import { cppTestParser, type CppFramework } from "./cpp";
import { testResultsXml } from "./export";
import { TestResults } from "./results";
import { serviceMessage } from "./teamcity";

// Output captured from GoogleTest 1.17, Catch2 3.8 and doctest 2.4.12 test executables.

function compare(framework: CppFramework, path: string[], output: string) {
  const parser = cppTestParser(framework);
  const results = new TestResults();
  results.apply([...output.split("\n").flatMap((l) => parser.feed(l)), ...(parser.end?.() ?? [])]);
  const comparison = nodeComparison(results.get(path.join("\u0000"))!);
  if (comparison) expect(comparison.labels).toEqual({ expected: "Left", actual: "Right" });
  // The export has only `expected` and `actual`, which these aren't.
  expect(testResultsXml(results, { name: "t", cwd: "/", date: new Date(0) })).not.toContain("<diff");
  return comparison && [comparison.expected, comparison.actual];
}

const EQUALITY = "Expected equality of these values:";

describe("GoogleTest", () => {
  const gtest = (...lines: string[]) =>
    compare("gtest", ["E", "t"], ["[ RUN      ] E.t", ...lines, "", "[  FAILED  ] E.t (0 ms)"].join("\n"));
  const failure = (...lines: string[]) => gtest("g.cpp:7: Failure", EQUALITY, ...lines);

  it("reads a value after its expression, and one printed alone", () => {
    expect(failure("  add(1,1)", "    Which is: 2", "  s", "    Which is: 3")).toEqual(["2", "3"]);
    expect(failure("  3", "  add(1,1)", "    Which is: 2")).toEqual(["3", "2"]);
    expect(failure("  3", "  4")).toEqual(["3", "4"]);
    expect(gtest(`g.cpp(7): error: ${EQUALITY}`, "  3", "  4")).toEqual(["3", "4"]);
  });

  it("leaves out what follows the values", () => {
    const s = ["  s", "    Which is: 3", "  4"];
    expect(failure(...s, "custom message", "Which is: x")).toEqual(["3", "4"]);
    expect(failure(...s, "Google Test trace:", "g.cpp:44: ctx")).toEqual(["3", "4"]);
    expect(failure("  a", '    Which is: "x"', '  "y"', "Ignoring case")).toEqual(['"x"', '"y"']);
    expect(failure("  c", "    Which is: '{' (123, 0x7B)", "  'b'", "    Which is: 'b' (98, 0x62)", "why")).toEqual([
      "'{' (123, 0x7B)",
      "'b' (98, 0x62)",
    ]);
  });

  it("takes the first failed equality", () => {
    const second = ["", "g.cpp:36: Failure", EQUALITY, "  add(1,3)", "    Which is: 4", "  5"];
    expect(failure("  add(1,2)", "    Which is: 3", "  4", ...second)).toEqual(["3", "4"]);
    expect(gtest("g.cpp:35: Failure", "Value of: b", "  Actual: false", "Expected: true", ...second)).toEqual([
      "4",
      "5",
    ]);
    expect(gtest(EQUALITY, "printed by the test", ...second)).toEqual(["4", "5"]);
  });

  it("shows strings of several lines as text", () => {
    const diff = ["With diff:", "@@ -1,3 +1,3 @@", " a", "-b", "+x", " c\\n", ""];
    expect(failure("  s", '    Which is: "a\\nb\\nc\\n"', "  t", '    Which is: "a\\nx\\nc\\n"', ...diff)).toEqual([
      "a\nb\nc\n",
      "a\nx\nc\n",
    ]);
    expect(failure("  s", '    Which is: "a\\n\\"b\\" \\\\n\\t"', '  "c"')).toEqual(['a\n"b" \\n\t', "c"]);
    expect(failure("  s", '    Which is: "a \\"b\\""', '  "a"')).toEqual(['"a \\"b\\""', '"a"']);
  });

  it("decodes letters GoogleTest escapes", () => {
    const text = ['    Which is: "h\\xC3\\xA9\\n  llo"', '    As Text: "hé', '  llo"'];
    expect(failure("  s", ...text, '  "x"')).toEqual(["hé\n  llo", "x"]);
    expect(failure('  "x"', "  s", ...text, "why")).toEqual(["x", "hé\n  llo"]);
    expect(failure("  s", '    Which is: "\\xC3\\xA9" "a"', '    As Text: "éa"', '  "x\\" \\"y"')).toEqual([
      "éa",
      'x" "y',
    ]);
  });

  it("keeps the escapes of characters that wouldn't show", () => {
    for (const s of ['"a\\r\\nb"', '"a\\0b\\n"', '"a\\xC2\\xA0" "b"', '"\\xFF\\xFE"'])
      expect(failure("  s", `    Which is: ${s}`, '  "a b"')).toEqual([s, '"a b"']);
  });

  it("reads values of several lines", () => {
    const ml = (a: number) => ["    Which is: ML {", `  a: ${a}`, "}"];
    expect(failure("  a", ...ml(1), "  b", ...ml(2), "why", "  so")).toEqual(["ML {\n  a: 1\n}", "ML {\n  a: 2\n}"]);
    expect(failure("  a", "    Which is: 0 3", "1 3", "2 3", "  b", "    Which is: 0 2", "1 2")).toEqual([
      "0 3\n1 3\n2 3",
      "0 2\n1 2",
    ]);
    // Its second line looks like an expression.
    expect(failure("  a", "    Which is: 100   2", "  3   4", "  b", "    Which is: 100   2", "  3   5")).toEqual([
      "100   2\n  3   4",
      "100   2\n  3   5",
    ]);
  });

  it("reads the value after a raw string of several lines", () => {
    const s = ["  s", '    Which is: "{\\n  \\"a\\": 2\\n}"'];
    const raw = ['  R"({', '  "a": 1', '})"', '    Which is: "{\\n  \\"a\\": 1\\n}"'];
    expect(failure(...s, ...raw, "With diff:")).toEqual(['{\n  "a": 2\n}', '{\n  "a": 1\n}']);
    expect(failure(...raw, ...s)).toEqual(['{\n  "a": 1\n}', '{\n  "a": 2\n}']);
  });

  it("tells a value from the start of the next failure", () => {
    expect(failure("  a", "    Which is: Failure", "  b", "    Which is: st: Failure")).toEqual([
      "Failure",
      "st: Failure",
    ]);
  });

  it("copes with a long string, and with a lot of output after a bracket that isn't closed", () => {
    const log = Array.from({ length: 50_000 }, (_, i) => `request ${i} (done`);
    const started = performance.now();
    expect(failure("  a", "    Which is: a{", "  b", "    Which is: b{", "", ...log)).toEqual(["a{", "b{"]);
    expect(performance.now() - started).toBeLessThan(5000);
    const long = "x".repeat(1_000_000);
    expect(failure("  s", `    Which is: "${long}\\n"`, '  "y"')).toEqual([`${long}\n`, "y"]);
  });

  it("has nothing to compare for other assertions", () => {
    expect(gtest("g.cpp:27: Failure", "Expected: (1) != (1), actual: 1 vs 1")).toBeNull();
    expect(gtest("g.cpp:29: Failure", "Value of: b", "  Actual: false", "Expected: true")).toBeNull();
    expect(failure("  a")).toBeNull();
  });
});

describe("Catch2", () => {
  const catch2 = (assertion: string, expansion: string, after = "") => {
    const message = `c.cpp:5|n${".".repeat(79)}|n|nc.cpp:5|nexpression failed|n  ${assertion}|nwith expansion:|n  ${expansion}|n`;
    const line = `##teamcity[testFailed name='t' message='${message}']`;
    expect(serviceMessage(line)?.kind).toBe("testFailed");
    return compare(
      "catch2",
      ["t"],
      ["##teamcity[testStarted name='t']", `${line}${after}`, "##teamcity[testFinished name='t' duration='0']"].join(
        "\n",
      ),
    );
  };

  it("reads both sides of an equality", () => {
    expect(catch2("CHECK( add(1,1)==s )", "2 == 3")).toEqual(["2", "3"]);
    expect(catch2("REQUIRE( a==b )", "{ 1, 2 } == { 1, 3 }")).toEqual(["{ 1, 2 }", "{ 1, 3 }"]);
    expect(catch2('CHECK( s=="a == c" )', '"a == b" == "a == c"')).toEqual(['"a == b"', '"a == c"']);
  });

  it("reads long values and values of several lines", () => {
    expect(catch2("CHECK( a==b )", "ML {|n  a: 1|n}|n==|nML {|n  a: 2|n}")).toEqual([
      "ML {\n  a: 1\n}",
      "ML {\n  a: 2\n}",
    ]);
    const blank = '"a|n|nb"|n==|n"a|n|n|nc"';
    expect(catch2("CHECK( a==b )", blank)).toEqual(["a\n\nb", "a\n\n\nc"]);
    expect(catch2("CHECK( a==b )", blank, '\nprinted "\n')).toEqual(["a\n\nb", "a\n\n\nc"]);
    expect(catch2("CHECK( a==b )", "T 0|n|nT 1|n==|nT 0|n|nT 2")).toEqual(["T 0\n\nT 1", "T 0\n\nT 2"]);
  });

  it("reads an assertion with a raw string of several lines", () => {
    expect(catch2('CHECK( s==R"({|n  "a": 1|n})" )', '"{|n  "a": 2|n}"|n==|n"{|n  "a": 1|n}"')).toEqual([
      '{\n  "a": 2\n}',
      '{\n  "a": 1\n}',
    ]);
  });

  it("takes the first failed equality", () => {
    const next = (expansion: string) =>
      `\n##teamcity[testFailed name='t' message='c.cpp:6|nexpression failed|n  CHECK( n==4 )|nwith expansion:|n  ${expansion}|n']`;
    expect(catch2("CHECK( a==b )", "2 == 3", next("3 == 4"))).toEqual(["2", "3"]);
    // `==` in a predicate: the expansion has only its result.
    expect(catch2("CHECK( all(v, [](int x){ return x==0; }) )", "false", next("3 == 4"))).toEqual(["3", "4"]);
  });

  it("has nothing to compare for other assertions", () => {
    expect(catch2("CHECK( 1!=1 )", "1 != 1")).toBeNull();
    expect(catch2("CHECK( b )", "false")).toBeNull();
    expect(catch2("CHECK_FALSE( s==3 )", "!(3 == 3)")).toBeNull();
    expect(catch2('CHECK( a<"a == b" )', '"x == y" < "a == b"')).toBeNull();
    expect(catch2("CHECK( a==b )", "{?} == {?}")).toBeNull();
  });
});

describe("doctest", () => {
  const doctest = (assertion: string, values: string, after = "") =>
    compare(
      "doctest",
      ["t"],
      `${"=".repeat(79)}\nd.cpp:9:\nTEST CASE:  t\n\nd.cpp:9: ERROR: ${assertion} is NOT correct!\n  values: ${values}\n${after}\n0.000043 s: t`,
    );

  it("reads both sides of an equality", () => {
    expect(doctest("CHECK( add(1,1)==s )", "CHECK( 2 == 3 )")).toEqual(["2", "3"]);
    expect(doctest('REQUIRE( s=="" )', "REQUIRE( a b ==  )")).toEqual(["a b", ""]);
    expect(doctest("CHECK( s==4 )", "CHECK( 3 == 4 )", "  logged: note 1 == 2 ( )")).toEqual(["3", "4"]);
    expect(doctest("CHECK( s==t )", "CHECK( f( x )\ny\n == a\nx\n )", "after )")).toEqual(["f( x )\ny\n", "a\nx\n"]);
    expect(doctest("CHECK( s==t )", "CHECK( a == f( x )\ny )")).toEqual(["a", "f( x )\ny"]);
    expect(doctest("CHECK( s==t )", "CHECK( a\n\nb == a\n\n\nb )", "\n\n")).toEqual(["a\n\nb", "a\n\n\nb"]);
    expect(doctest("CHECK( s==t )", "CHECK( :( == :) )")).toEqual([":(", ":)"]);
  });

  it("reads an assertion with a raw string of several lines", () => {
    expect(doctest('CHECK( s==R"({\n  "a": 1\n})" )', 'CHECK( {\n  "a": 2\n} == {\n  "a": 1\n} )')).toEqual([
      '{\n  "a": 2\n}',
      '{\n  "a": 1\n}',
    ]);
  });

  it("copes with a long value full of escaped quotes", () => {
    const json = (n: number) => `{${'\\"k\\":1,'.repeat(50_000)}${n}}`;
    const started = performance.now();
    expect(doctest("CHECK( s==t )", `CHECK( ${json(1)} == ${json(2)} )`)).toEqual([json(1), json(2)]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("reads CHECK_EQ", () => {
    expect(doctest("CHECK_EQ( s,4 )", "CHECK_EQ( 3, 4 )")).toEqual(["3", "4"]);
    expect(doctest("CHECK_EQ( a,b )", "CHECK_EQ( P{1, 2}, P{1, 3} )")).toEqual(["P{1, 2}", "P{1, 3}"]);
  });

  it("doesn't guess where a value that holds the operator ends", () => {
    expect(doctest('CHECK( s=="a == c" )', "CHECK( a == b == a == c )")).toBeNull();
    expect(doctest('CHECK_EQ( s,"a, c" )', "CHECK_EQ( a, b, a, c )")).toBeNull();
  });

  it("has nothing to compare for other assertions", () => {
    expect(doctest("CHECK( all(v, x==1) )", "CHECK( false )", "  logged: a == f( 1 )\na == b )")).toBeNull();
    expect(doctest("CHECK( 2<1 )", "CHECK( 2 <  1 )")).toBeNull();
    expect(doctest('CHECK( a<"a" )', "CHECK( x == y <  a )")).toBeNull();
    expect(doctest("CHECK_NE( 1,1 )", "CHECK_NE( 1, 1 )")).toBeNull();
    expect(doctest("CHECK_FALSE( s==3 )", "CHECK_FALSE( 3 == 3 )")).toBeNull();
  });
});
