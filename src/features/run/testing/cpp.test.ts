import { afterEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { fileTargets } from "../producers";
import { gutterTestState } from "../runGutter";
import { TestResults, nodeStatus } from "./results";
import { createTestParser, frameworkFor, parseAll, withTestReporting } from "./index";
import { cppTestDeclarations, cppTestFilter, type CppFramework } from "./cpp";
import { clearTestStates, recordTestStates } from "./states";
import type { TestEvent } from "./types";

// Output captured from GoogleTest 1.15, Catch2 3.7 and doctest 2.4 test executables, and CTest 3.28.
const GTEST = `Running main() from /tmp/cpptests/build/_deps/googletest-src/googletest/src/gtest_main.cc
[==========] Running 6 tests from 3 test suites.
[----------] Global test environment set-up.
[----------] 3 tests from Math
[ RUN      ] Math.Adds
[       OK ] Math.Adds (0 ms)
[ RUN      ] Math.Fails
/tmp/cpptests/gt.cpp:3: Failure
Expected equality of these values:
  1 + 1
    Which is: 2
  3
custom message

[  FAILED  ] Math.Fails (0 ms)
[ RUN      ] Math.Skips
/tmp/cpptests/gt.cpp:4: Skipped
not now

[  SKIPPED ] Math.Skips (0 ms)
[----------] 3 tests from Math (0 ms total)

[----------] 1 test from Fix
[ RUN      ] Fix.Works
[       OK ] Fix.Works (12 ms)
[----------] 1 test from Fix (0 ms total)

[----------] 2 tests from Nums/P
[ RUN      ] Nums/P.Even/0
[       OK ] Nums/P.Even/0 (0 ms)
[ RUN      ] Nums/P.Even/1
/tmp/cpptests/gt.cpp:8: Failure
Expected equality of these values:
  GetParam() % 2
    Which is: 1
  0

[  FAILED  ] Nums/P.Even/1, where GetParam() = 3 (0 ms)
[----------] 2 tests from Nums/P (0 ms total)

[----------] Global test environment tear-down
[==========] 6 tests from 3 test suites ran. (0 ms total)
[  PASSED  ] 3 tests.
[  SKIPPED ] 1 test, listed below:
[  SKIPPED ] Math.Skips
[  FAILED  ] 2 tests, listed below:
[  FAILED  ] Math.Fails
[  FAILED  ] Nums/P.Even/1, where GetParam() = 3

 2 FAILED TESTS`;

const CATCH2 = `##teamcity[testSuiteStarted name='c2']
##teamcity[testStarted name='adds numbers']
##teamcity[testFinished name='adds numbers' duration='0']
##teamcity[testStarted name='fails here']
##teamcity[testFailed name='fails here' message='/tmp/cpptests/c2.cpp:4|n...............................................................................|n|n/tmp/cpptests/c2.cpp:4|nexpression failed|n  CHECK( a == 2 )|nwith expansion:|n  1 == 2|n']
##teamcity[testFinished name='fails here' duration='0']
##teamcity[testStarted name='with sections']
##teamcity[testFailed name='with sections' message='-------------------------------------------------------------------------------|nsecond|n-------------------------------------------------------------------------------|n/tmp/cpptests/c2.cpp:5|n...............................................................................|n|n/tmp/cpptests/c2.cpp:7|nexpression failed|n  REQUIRE( false )|nwith expansion:|n  false|n']
##teamcity[testStdOut name='with sections' out='hello|n']
##teamcity[testFinished name='with sections' duration='0']
##teamcity[testStarted name='skipped']
##teamcity[testIgnored name='skipped' message='/tmp/cpptests/c2.cpp:9|n...............................................................................|n|n/tmp/cpptests/c2.cpp:9|nexplicit skip with message:|n  "later"']
##teamcity[testFinished name='skipped' duration='0']
##teamcity[testSuiteFinished name='c2']`;

const DOCTEST = `[doctest] doctest version is "2.4.11"
[doctest] run with "--help" for options
===============================================================================
/tmp/cpptests/dt.cpp:3:
TEST CASE:  dt adds

0.000006 s: dt adds
===============================================================================
/tmp/cpptests/dt.cpp:4:
TEST CASE:  dt fails

/tmp/cpptests/dt.cpp:4: ERROR: CHECK( 1 + 1 == 3 ) is NOT correct!
  values: CHECK( 2 == 3 )

0.000074 s: dt fails
===============================================================================
/tmp/cpptests/dt.cpp:5:
TEST SUITE: suite
TEST CASE:  inner

0.000003 s: inner
===============================================================================
/tmp/cpptests/dt.cpp:6:
TEST CASE:  dt sub
  b

/tmp/cpptests/dt.cpp:6: ERROR: CHECK( false ) is NOT correct!
  values: CHECK( false )

===============================================================================
/tmp/cpptests/dt.cpp:6:
TEST CASE:  dt sub

DEEPEST SUBCASE STACK REACHED (DIFFERENT FROM THE CURRENT ONE):
  b

0.000025 s: dt sub
===============================================================================
[doctest] test cases: 4 | 2 passed | 2 failed | 1 skipped
[doctest] assertions: 5 | 3 passed | 2 failed |
[doctest] Status: FAILURE!`;

const CTEST = `Test project /tmp/cpptests/build
    Start 1: gt
1/3 Test #1: gt ...............................***Failed    0.00 sec
[  FAILED  ] Math.Fails
    Start 2: c2
2/3 Test #2: c2 ...............................   Passed    0.25 sec
    Start 3: dt disabled
3/3 Test #3: dt disabled ......................***Not Run (Disabled)   0.00 sec

67% tests passed, 1 tests failed out of 3

Total Test time (real) =   0.01 sec`;

const run = (testRunner: CppFramework, text: string) => {
  const parser = createTestParser({ kind: "cmake-application", command: "/b/t", args: [], testRunner });
  const events = parseAll(parser, text);
  const results = new TestResults();
  results.apply(events);
  return { events, results };
};

const statuses = (results: TestResults) => {
  const out: Record<string, string> = {};
  const visit = (n: (typeof results.roots)[number]) => {
    if (!n.children.length) out[n.path.join(" > ")] = nodeStatus(n) ?? "none";
    n.children.forEach(visit);
  };
  results.roots.forEach(visit);
  return out;
};

const locations = (events: TestEvent[]) =>
  events.flatMap((e) =>
    e.type === "location" ? [`${e.path.join(" > ")} @ ${e.location.path}:${e.location.line}`] : [],
  );

describe("C++ test output", () => {
  it("reads GoogleTest's console, leaving out the summary", () => {
    const { events, results } = run("gtest", GTEST);
    expect(statuses(results)).toEqual({
      "Math > Adds": "passed",
      "Math > Fails": "failed",
      "Math > Skips": "skipped",
      "Fix > Works": "passed",
      "Nums/P > Even/0": "passed",
      "Nums/P > Even/1": "failed",
    });
    expect(locations(events)).toEqual([
      "Math > Fails @ /tmp/cpptests/gt.cpp:3",
      "Math > Skips @ /tmp/cpptests/gt.cpp:4",
      "Nums/P > Even/1 @ /tmp/cpptests/gt.cpp:8",
    ]);
    const output = events.filter((e) => e.type === "output" && e.path.join(".") === "Math.Fails");
    expect(output.map((e) => (e.type === "output" ? e.line : ""))).toContain("custom message");
    expect(events).toContainEqual({ type: "result", path: ["Fix", "Works"], status: "passed", durationMs: 12 });
  });

  it("fails a GoogleTest test the executable crashed in", () => {
    const { results } = run("gtest", "[ RUN      ] A.Crash\nSegmentation fault");
    expect(statuses(results)).toEqual({ "A > Crash": "failed" });
  });

  it("reads GoogleTest's verdicts after output without a newline", () => {
    // From GoogleTest 1.15.2, shortened.
    const { events, results } = run(
      "gtest",
      `[----------] 2 tests from Suite
[ RUN      ] Suite.First
hello[       OK ] Suite.First (0 ms)
[ RUN      ] Suite.Second
a
b[       OK ] Suite.Second (3 ms)
[----------] 2 tests from Suite (0 ms total)

[----------] 3 tests from Out
[ RUN      ] Out.Fails
t.cpp:7: Failure
Expected equality of these values:
  1
  2

[OK] step[  FAILED  ] Out.Fails (0 ms)
[ RUN      ] Out.Skips
[  SKIPPED ] Out.Skips (0 ms)
[----------] 1 test from Nums/P
[ RUN      ] Nums/P.Named/0
bye[  FAILED  ] Nums/P.Named/0, where GetParam() = "[       OK ] x" (0 ms)
[ RUN      ] Out.Last
done[       OK ] Out.Last (0 ms)
[==========] 6 tests from 3 test suites ran. (0 ms total)
[  FAILED  ] Out.Fails`,
    );
    expect(statuses(results)).toEqual({
      "Suite > First": "passed",
      "Suite > Second": "passed",
      "Out > Fails": "failed",
      "Out > Skips": "skipped",
      "Nums/P > Named/0": "failed",
      "Out > Last": "passed",
    });
    expect(events).toContainEqual({ type: "result", path: ["Suite", "Second"], status: "passed", durationMs: 3 });
    expect(results.node(["Suite", "First"]).output).toEqual(["hello"]);
    expect(results.node(["Suite", "Second"]).output).toEqual(["a", "b"]);
    expect(results.node(["Out", "Fails"]).output.at(-1)).toBe("[OK] step");
    expect(results.node(["Nums/P", "Named/0"]).output).toEqual(["bye"]);
  });

  it("keeps markers of other tests in a GoogleTest test's output", () => {
    const { events, results } = run(
      "gtest",
      [
        "[ RUN      ] A.Outer",
        "child: [ RUN      ] B.Inner",
        "child: [  FAILED  ] B.Inner (1 ms)",
        "child: [       OK ] A.OuterToo (1 ms)",
        "[       OK ] A.Outer (2 ms)",
      ].join("\n"),
    );
    expect(statuses(results)).toEqual({ "A > Outer": "passed" });
    expect(events.filter((e) => e.type === "output")).toHaveLength(3);
  });

  it("takes a GoogleTest test's own verdict over one it printed", () => {
    const text = [
      "[ RUN      ] A.Outer",
      "child: [ RUN      ] A.Outer",
      "child: [       OK ] A.Outer (1 ms)",
      "child: [----------] 1 test from A (1 ms total)",
      "t.cpp:9: Failure",
      "[  FAILED  ] A.Outer (5 ms)",
      "[ RUN      ] A.Next",
      "[       OK ] A.Next (0 ms)",
    ];
    const { events, results } = run("gtest", text.join("\n"));
    expect(statuses(results)).toEqual({ "A > Outer": "failed", "A > Next": "passed" });
    expect(locations(events)).toEqual(["A > Outer @ t.cpp:9"]);
    expect(events.filter((e) => e.type === "result")).toHaveLength(2);
    // Crashed after printing it.
    expect(statuses(run("gtest", text.slice(0, 3).join("\n")).results)).toEqual({ "A > Outer": "failed" });
  });

  it("fails a GoogleTest test whose failure comes after a printed verdict and suite end", () => {
    const text = [
      "[ RUN      ] A.Outer",
      "[ RUN      ] A.Outer",
      "hi[       OK ] A.Outer (0 ms)",
      "[----------] 1 test from A (0 ms total)",
      "[  FAILED  ] A.Outer, where GetParam() = 3 (5 ms)",
    ];
    expect(statuses(run("gtest", text.join("\n")).results)).toEqual({ "A > Outer": "failed" });
    // Only the summary names it.
    const summary = [...text.slice(0, 4), "[ RUN      ] A.Next", "[       OK ] A.Next (0 ms)", "[==========] 2 tests"];
    expect(statuses(run("gtest", [...summary, "[  FAILED  ] A.Outer"].join("\n")).results)).toEqual({
      "A > Outer": "failed",
      "A > Next": "passed",
    });
  });

  it("starts a GoogleTest suite's first test after set-up output without a newline", () => {
    // From GoogleTest 1.15.2, shortened.
    const { events, results } = run(
      "gtest",
      `[==========] Running 5 tests from 3 test suites.
[----------] Global test environment set-up.
[----------] 2 tests from S
connecting...[ RUN      ] S.First
hi[       OK ] S.First (0 ms)
[ RUN      ] S.Second
[  FAILED  ] S.Second (0 ms)
closing[----------] 2 tests from S (0 ms total)

[----------] 1 test from Typed/0, where TypeParam = int
connecting...[ RUN      ] Typed/0.Works
x[       OK ] Typed/0.Works (0 ms)
closing[----------] 1 test from Typed/0 (0 ms total)

[----------] 2 tests from Nums/P
opening
connecting...[ RUN      ] Nums/P.Even/0
[       OK ] Nums/P.Even/0 (2 ms)
[ RUN      ] Nums/P.Even/1
[  FAILED  ] Nums/P.Even/1, where GetParam() = 3 (0 ms)
closing[----------] 2 tests from Nums/P (0 ms total)

[----------] Global test environment tear-down
env down[==========] 5 tests from 3 test suites ran. (0 ms total)`,
    );
    expect(statuses(results)).toEqual({
      "S > First": "passed",
      "S > Second": "failed",
      "Typed/0 > Works": "passed",
      "Nums/P > Even/0": "passed",
      "Nums/P > Even/1": "failed",
    });
    expect(results.node(["S", "First"]).output).toEqual(["hi"]);
    expect(results.node(["S"]).output).toEqual(["connecting...", "closing"]);
    expect(events.filter((e) => e.type === "start")).toHaveLength(5);
  });

  it("does not start tests that the set-up or tear-down of a GoogleTest suite or environment prints", () => {
    const text = [
      "[----------] Global test environment set-up.",
      "child: [----------] 1 test from Env",
      "child: [ RUN      ] Env.Test",
      "child: [       OK ] Env.Test (0 ms)",
      "[----------] 1 test from S",
      "child: [----------] 1 test from Other",
      "child: [ RUN      ] Other.Test",
      "child: [       OK ] Other.Test (0 ms)",
      "ready[ RUN      ] S.First",
      "[       OK ] S.First (0 ms)",
      "child: [ RUN      ] S.First",
      "child: [  FAILED  ] S.First (0 ms)",
      "[----------] 1 test from S (0 ms total)",
      "late: [ RUN      ] S.First",
    ];
    const { events, results } = run("gtest", text.join("\n"));
    expect(statuses(results)).toEqual({ "S > First": "passed" });
    expect(events.filter((e) => e.type === "start")).toHaveLength(1);
  });

  describe("GoogleTest suite set-up and tear-down", () => {
    const HOOKS = "SetUpTestSuite or TearDownTestSuite";

    it("reports their failures beside the suite's tests", () => {
      // From GoogleTest 1.15.2, shortened.
      const { events, results } = run(
        "gtest",
        `[==========] Running 5 tests from 4 test suites.
[----------] Global test environment set-up.
[----------] 1 test from Up
connecting
t.cpp:4: Failure
Failed
no database

[ RUN      ] Up.A
t.cpp:5: Skipped

[  SKIPPED ] Up.A (0 ms)
[----------] 1 test from Up (0 ms total)

[----------] 2 tests from Down
[ RUN      ] Down.A
[       OK ] Down.A (0 ms)
[ RUN      ] Down.B
[       OK ] Down.B (0 ms)
closing
t.cpp:12: Failure
Failed
leak

[----------] 2 tests from Down (0 ms total)

[----------] 1 test from Typed/0, where TypeParam = int
unknown file: Failure
C++ exception with description "no port" thrown in SetUpTestSuite().

[ RUN      ] Typed/0.A
t.cpp:26: Skipped

[  SKIPPED ] Typed/0.A (0 ms)
[----------] 1 test from Typed/0 (0 ms total)

[----------] 1 test from Plain
[ RUN      ] Plain.Ok
[       OK ] Plain.Ok (0 ms)
[----------] 1 test from Plain (0 ms total)

[----------] Global test environment tear-down
[==========] 5 tests from 4 test suites ran. (0 ms total)
[  PASSED  ] 3 tests.
[  SKIPPED ] 2 tests, listed below:
[  SKIPPED ] Up.A
[  SKIPPED ] Typed/0.A
[  FAILED  ] 0 tests, listed below:

 0 FAILED TESTS
[  FAILED  ] Up: SetUpTestSuite or TearDownTestSuite
[  FAILED  ] Down: SetUpTestSuite or TearDownTestSuite
[  FAILED  ] Typed/0: SetUpTestSuite or TearDownTestSuite

 3 FAILED TEST SUITES`,
      );
      expect(statuses(results)).toEqual({
        [`Up > ${HOOKS}`]: "failed",
        "Up > A": "skipped",
        "Down > A": "passed",
        "Down > B": "passed",
        [`Down > ${HOOKS}`]: "failed",
        [`Typed/0 > ${HOOKS}`]: "failed",
        "Typed/0 > A": "skipped",
        "Plain > Ok": "passed",
      });
      expect(results.counts()).toMatchObject({ passed: 3, failed: 3, skipped: 2 });
      expect(results.node(["Up"]).output).toEqual(["connecting"]);
      expect(results.node(["Up", HOOKS]).output).toEqual(["t.cpp:4: Failure", "Failed", "no database", ""]);
      expect(results.node(["Down"]).output).toEqual(["closing"]);
      expect(results.node(["Down", "B"]).output).toEqual([]);
      expect(locations(events)).toEqual([
        "Up > A @ t.cpp:5",
        "Typed/0 > A @ t.cpp:26",
        `Up > ${HOOKS} @ t.cpp:4`,
        `Down > ${HOOKS} @ t.cpp:12`,
      ]);
    });

    const FAILED = `[  FAILED  ] S: ${HOOKS}`;
    const END = "[==========] 1 test from 1 test suite ran.";
    const TEST = ["[ RUN      ] S.A", "[       OK ] S.A (0 ms)"];

    it.each([
      ["MSVC's", "C:\\t.cpp(4): error: Failed", ["C:\\t.cpp:4"]],
      // The start of the path is lost in the text before it.
      ["one after output without a newline", "db: t.cpp:4: Failure", []],
    ])("reads a failure: %s", (_, failure, at) => {
      const text = ["[----------] 1 test from S", failure, "no database", ...TEST, END, FAILED];
      const { events, results } = run("gtest", text.join("\n"));
      expect(results.node(["S", HOOKS]).output).toEqual([failure, "no database"]);
      expect(locations(events)).toEqual(at.map((place) => `S > ${HOOKS} @ ${place}`));
    });

    it("reads the names of typed suites with spaces and commas", () => {
      const text = ["unsigned int", "std::pair<int, char>"].map(
        (type) => `[----------] 1 test from Typed/${type}, where TypeParam = ${type}
up
n.cpp:5: Failure
Failed

[ RUN      ] Typed/${type}.A
[  SKIPPED ] Typed/${type}.A (0 ms)
down[----------] 1 test from Typed/${type} (0 ms total)
`,
      );
      const summary = ["unsigned int", "std::pair<int, char>"].map((type) => `[  FAILED  ] Typed/${type}: ${HOOKS}`);
      const { results } = run(
        "gtest",
        [...text, "[==========] 2 tests from 2 test suites ran.", ...summary].join("\n"),
      );
      expect(results.roots.map((n) => n.name)).toEqual(["Typed/unsigned int", "Typed/std::pair<int, char>"]);
      for (const suite of results.roots) {
        expect(suite.output).toEqual(["up", "down"]);
        expect(results.node([suite.name, HOOKS])).toMatchObject({
          own: "failed",
          output: ["n.cpp:5: Failure", "Failed", ""],
        });
      }
    });

    it("reads the summary after output without a newline hid the end of the last suite", () => {
      const text = [
        "[----------] 1 test from S",
        ...TEST,
        "t.cpp:4: Failure",
        "closing[----------] Global test environment tear-down",
        `env down${END}`,
        FAILED,
      ];
      const { results } = run("gtest", text.join("\n"));
      expect(statuses(results)).toEqual({ "S > A": "passed", [`S > ${HOOKS}`]: "failed" });
      expect(results.node(["S", HOOKS]).location).toMatchObject({ path: "t.cpp", line: 4 });
    });

    it("keeps output that only looks like a failure in the suite's", () => {
      const lines = ["gen.c:3: error: retrying", "child: unknown file: Failure", "ready"];
      const { results } = run("gtest", ["[----------] 1 test from S", ...lines, ...TEST, ...lines, END].join("\n"));
      expect(statuses(results)).toEqual({ "S > A": "passed" });
      expect(results.node(["S"]).output).toEqual([...lines, ...lines]);
    });

    it("does not fail the suite before when its tear-down's output hides the next suite's line", () => {
      // `--gtest_print_time=0`: no line ends a suite.
      const { results } = run(
        "gtest",
        `[----------] 1 test from Before
[ RUN      ] Before.A
[       OK ] Before.A
closing[----------] 1 test from S
[ RUN      ] S.A
[       OK ] S.A
t.cpp:4: Failure
leak
${END}
${FAILED}`,
      );
      expect(statuses(results)).toEqual({ "Before > A": "passed", "S > A": "passed", [`S > ${HOOKS}`]: "failed" });
      expect(results.node(["S", HOOKS]).output).toEqual(["t.cpp:4: Failure", "leak"]);
    });

    it("shows why a suite was skipped and what it printed without failing it", () => {
      const { results } = run(
        "gtest",
        `[----------] 1 test from Gpu
t.cpp:9: Skipped
no gpu

[ RUN      ] Gpu.A
[  SKIPPED ] Gpu.A (0 ms)
[----------] 1 test from Gpu (0 ms total)

[----------] 1 test from Loud
up
[ RUN      ] Loud.A
[       OK ] Loud.A (0 ms)
bye[----------] 1 test from Loud (0 ms total)

[----------] Global test environment tear-down`,
      );
      expect(statuses(results)).toEqual({ "Gpu > A": "skipped", "Loud > A": "passed" });
      expect(results.node(["Gpu"]).output).toEqual(["t.cpp:9: Skipped", "no gpu", ""]);
      expect(results.node(["Loud"]).output).toEqual(["up", "bye"]);
    });

    it("fails a suite only the summary names", () => {
      // The tear-down's output follows a verdict after other text, so it goes to the test.
      const { results } = run(
        "gtest",
        `[----------] 1 test from S
[ RUN      ] S.A
hi[       OK ] S.A (0 ms)
t.cpp:3: Failure
[----------] 1 test from S (0 ms total)

[==========] 1 test from 1 test suite ran. (0 ms total)
[  FAILED  ] S: SetUpTestSuite or TearDownTestSuite`,
      );
      expect(statuses(results)).toEqual({ "S > A": "passed", [`S > ${HOOKS}`]: "failed" });
    });

    it("keeps the output of a suite whose run ended before the summary, which a stopped run does too", () => {
      const { results } = run("gtest", ["[----------] 1 test from S", "opening", "t.cpp:4: Failure", "x"].join("\n"));
      expect(statuses(results)).toEqual({ S: "none" });
      expect(results.node(["S"]).output).toEqual(["opening", "t.cpp:4: Failure", "x"]);
    });
  });

  it("reads Catch2's TeamCity reporter, at the failed assertion", () => {
    const { events, results } = run("catch2", CATCH2);
    expect(statuses(results)).toEqual({
      "c2 > adds numbers": "passed",
      "c2 > fails here": "failed",
      "c2 > with sections": "failed",
      "c2 > skipped": "skipped",
    });
    expect(locations(events)).toEqual([
      "c2 > fails here @ /tmp/cpptests/c2.cpp:4",
      "c2 > with sections @ /tmp/cpptests/c2.cpp:7",
      "c2 > skipped @ /tmp/cpptests/c2.cpp:9",
    ]);
  });

  it("reads doctest's console with durations, a subcase failure failing its test case", () => {
    const { events, results } = run("doctest", DOCTEST);
    expect(statuses(results)).toEqual({
      "dt adds": "passed",
      "dt fails": "failed",
      "suite > inner": "passed",
      "dt sub": "failed",
    });
    expect(locations(events)).toEqual([
      "dt adds @ /tmp/cpptests/dt.cpp:3",
      "dt fails @ /tmp/cpptests/dt.cpp:4",
      "dt fails @ /tmp/cpptests/dt.cpp:4",
      "suite > inner @ /tmp/cpptests/dt.cpp:5",
      "dt sub @ /tmp/cpptests/dt.cpp:6",
      "dt sub @ /tmp/cpptests/dt.cpp:6",
    ]);
    expect(events).toContainEqual({ type: "result", path: ["dt fails"], status: "failed", durationMs: 0.074 });
  });

  it("reports doctest's tests at the end when durations are off", () => {
    const text = DOCTEST.split("\n")
      .filter((l) => !/^\d+(\.\d+)? s: /.test(l))
      .join("\n");
    expect(statuses(run("doctest", text).results)).toEqual({
      "dt adds": "passed",
      "dt fails": "failed",
      "suite > inner": "passed",
      "dt sub": "failed",
    });
  });

  it("reads CTest's progress lines, with a failed test's output", () => {
    const { events, results } = run("ctest", CTEST);
    expect(statuses(results)).toEqual({ gt: "failed", c2: "passed", "dt disabled": "skipped" });
    expect(events).toContainEqual({ type: "output", path: ["gt"], line: "[  FAILED  ] Math.Fails" });
    expect(events).toContainEqual({ type: "result", path: ["c2"], status: "passed", durationMs: 250 });
  });
});

describe("C++ test launches", () => {
  const config = (testRunner: string, args: string[] = []) => ({
    kind: "cmake-application",
    command: "/b/t",
    args,
    testRunner,
  });

  it("takes the framework CMake detection recorded", () => {
    for (const f of ["gtest", "catch2", "doctest", "ctest"]) expect(frameworkFor(config(f))).toBe(f);
    expect(frameworkFor({ kind: "cmake-application", command: "/b/app", args: [] })).toBe("auto");
  });

  it("asks Catch2 for its TeamCity reporter and doctest for durations, unless chosen", () => {
    expect(withTestReporting(config("catch2")).args).toEqual(["--reporter", "teamcity"]);
    expect(withTestReporting(config("catch2", ["-r", "junit"])).args).toEqual(["-r", "junit"]);
    expect(withTestReporting(config("doctest", ["-tc=x"])).args).toEqual(["-tc=x", "--duration=true"]);
    expect(withTestReporting(config("doctest", ["--duration=false"])).args).toEqual(["--duration=false"]);
    expect(withTestReporting(config("gtest")).args).toEqual([]);
  });

  it("finds test declarations and filters a run to one of them", () => {
    const src = [
      "#include <gtest/gtest.h>",
      "TEST(Math, Adds) {}",
      "TEST_F(Fix, Works) {",
      "TEST_P(P, Even) {}",
      "TYPED_TEST(Typed, Sorts) {}",
      'TEST_CASE("adds, numbers [fast]", "[math]") {}',
      'SCENARIO("vectors grow") {}',
      'TEST_CASE_METHOD(Fixture, "uses fixture") {}',
      "// TEST(Not, Code) is still matched by line, like other languages' gutters",
    ].join("\n");
    const decls = cppTestDeclarations(src);
    expect(decls.map((d) => `${d.line}:${d.path.join(".")}`)).toEqual([
      "1:Math.Adds",
      "2:Fix.Works",
      "3:P.Even",
      "4:Typed.Sorts",
      "5:adds, numbers [fast]",
      "6:Scenario: vectors grow",
      "7:uses fixture",
    ]);
    const filter = (f: CppFramework, line: number) =>
      cppTestFilter(
        f,
        decls.find((d) => d.line === line)!,
      );
    expect(filter("gtest", 1)).toEqual(["--gtest_filter=Math.Adds"]);
    expect(filter("gtest", 3)).toEqual(["--gtest_filter=*P.Even/*"]);
    expect(filter("gtest", 4)).toEqual(["--gtest_filter=Typed/*.Sorts"]);
    expect(filter("catch2", 5)).toEqual(["adds\\, numbers \\[fast\\]"]);
    expect(filter("doctest", 5)).toEqual(["--test-case=adds\\, numbers [fast]"]);
    const more = cppTestDeclarations('TYPED_TEST_P(Stack, Push) {}\nTEMPLATE_TEST_CASE("vec", "[t]", int, float) {}');
    // Instances: `My/Stack/0.Push`, `vec - int`.
    expect(cppTestFilter("gtest", more[0]!)).toEqual(["--gtest_filter=*/Stack/*.Push"]);
    expect(cppTestFilter("catch2", more[1]!)).toEqual(["vec - *"]);
  });

  const found = (src: string) => cppTestDeclarations(src).map((d) => `${d.line}:${d.path.join(".")}`);

  it("finds declarations whose arguments are wrapped", () => {
    const src = [
      "TEST_F(ConnectionPoolFixture,",
      "       ReusesConnections) {",
      "}",
      "",
      "TEST(",
      "    Math, Adds) {}",
      "TEST_CASE(",
      '    "first line", "[tag]") {}',
      "TEST_CASE_METHOD(Fixture,",
      '                 "uses fixture") {}',
      'TEST_CASE("a long name that is "',
      '          "wrapped") {}',
      "TEST(After, Wrapped) {}",
    ];
    const lines = [
      "0:ConnectionPoolFixture.ReusesConnections",
      "4:Math.Adds",
      "6:first line",
      "8:uses fixture",
      "10:a long name that is wrapped",
      "12:After.Wrapped",
    ];
    expect(found(src.join("\n"))).toEqual(lines);
    expect(found(src.join("\r\n"))).toEqual(lines);
  });

  it("finds the fixture and template macros and runs every instance of a template", () => {
    const filters = (framework: CppFramework, src: string) =>
      cppTestDeclarations(src).flatMap((d) => cppTestFilter(framework, d));
    // Names as doctest 2.4.12 and Catch2 3.8.1 list them: `typed<int>`, `typed - int`, `list - Types - 0`.
    expect(
      filters(
        "doctest",
        [
          'TEST_CASE_FIXTURE(Fix, "fixture") {}',
          'TEST_CASE_FIXTURE(ns::Fix<int>, "generic") {}',
          'DOCTEST_TEST_CASE_FIXTURE(Fix, "prefixed") {}',
          'TEST_CASE_TEMPLATE("typed", T, int, float) {}',
          'TEST_CASE_TEMPLATE_DEFINE("defined", T, id) {}',
          "TEST_CASE_TEMPLATE_INVOKE(id, int, char);",
        ].join("\n"),
      ),
    ).toEqual([
      "--test-case=fixture",
      "--test-case=generic",
      "--test-case=prefixed",
      "--test-case=typed<*",
      "--test-case=defined<*",
    ]);
    expect(
      filters(
        "catch2",
        [
          'TEST_CASE_METHOD(Fix<int>, "generic") {}',
          'TEST_CASE_METHOD((Fix<int, char>), "parenthesized") {}',
          'TEST_CASE_PERSISTENT_FIXTURE(Fix, "persistent") {}',
          'SCENARIO_METHOD(Fix, "grows") {}',
          'TEMPLATE_TEST_CASE_SIG("sig", "[t]", ((int V), V), 1, 2) {}',
          'TEMPLATE_PRODUCT_TEST_CASE("product", "[t]", (std::vector), (int)) {}',
          'TEMPLATE_LIST_TEST_CASE("list", "[t]", Types) {}',
          'TEMPLATE_TEST_CASE_METHOD(Fix, "typed", "[t]", int) {}',
        ].join("\n"),
      ),
    ).toEqual([
      "generic",
      "parenthesized",
      "persistent",
      "Scenario: grows",
      "sig - *",
      "product - *",
      "list - *",
      "typed - *",
    ]);
  });

  it("scans an unfinished macro before a long blank run in linear time", () => {
    for (const blank of ["\n".repeat(20_000), " ".repeat(20_000)])
      for (const end of ["", "(", '"']) expect(found(`TEST_CASE_METHOD(${blank}${end}`)).toEqual([]);
  });

  it("does not take other macros or arguments for a test", () => {
    expect(
      found(
        [
          "FRIEND_TEST(Math, Adds);",
          "  // TEST(Not, Code)",
          "TESTING(Math, Adds) {}",
          "TEST(Math, Adds, Extra) {}",
          'TEST_CASE(kName, "[tag]") {}',
          'TEST_CASE_METHOD("no fixture") {}',
          "TEST_CASE_METHOD(Fix,",
          "                 kName) {}",
          'const char* s = "text";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("C++ gutter icons after a run", () => {
  afterEach(() => clearTestStates());

  const PATH = "/p/test/unit_test.cpp";

  /** The icon state of every test declared in `source`, after a run that printed `output`. */
  function icons(framework: CppFramework, source: string[], output: string[]) {
    recordTestStates(run(framework, output.join("\n")).results);
    const exe = {
      id: "cmake:unit",
      name: "unit",
      kind: "cmake-application",
      command: "/p/build/unit",
      args: [],
      testRunner: framework,
      params: { cmakeSources: "test/unit_test.cpp" },
    } as unknown as RunConfig;
    const content = source.join("\n");
    const targets = fileTargets({ path: PATH, root: "/p", configs: [exe] }, content);
    return Object.fromEntries(targets.map((t) => [t.name, gutterTestState(t, PATH)]));
  }

  // Result lines as GoogleTest 1.13, Catch2 3 and doctest 2.4.12 print them.
  const gtest = (name: string, failed?: string) => [
    `[ RUN      ] ${name}`,
    failed ? `[  FAILED  ] ${name}, where ${failed} (0 ms)` : `[       OK ] ${name} (0 ms)`,
  ];
  const catch2 = (name: string, failed = false) => [
    `##teamcity[testStarted name='${name}']`,
    ...(failed ? [`##teamcity[testFailed name='${name}' message='c.cc:3|nexpression failed']`] : []),
    `##teamcity[testFinished name='${name}' duration='0']`,
  ];
  const doctest = (name: string, failed = false, suite?: string) => [
    "=".repeat(79),
    "d.cc:4:",
    ...(suite ? [`TEST SUITE: ${suite}`] : []),
    `TEST CASE:  ${name}`,
    "",
    ...(failed ? ["d.cc:4: ERROR: CHECK( sizeof(T) == 4 ) is NOT correct!", ""] : []),
    `0.000019 s: ${name}`,
  ];

  it("shows GoogleTest's parameterized and typed tests failed when one instance failed", () => {
    const source = [
      "TEST_P(Param, Even) {}",
      "TEST_P(Param, Positive) {}",
      "TYPED_TEST(Typed, Size) {}",
      "TYPED_TEST(Typed, Sorts) {}",
      "TYPED_TEST_P(Pattern, Push) {}",
      "TYPED_TEST_P(Pattern, Pop) {}",
      "TEST(Plain, One) {}",
    ];
    const output = [
      ...gtest("Nums/Param.Even/0"),
      ...gtest("Nums/Param.Even/1", "GetParam() = 3"),
      ...gtest("Param.Positive/0"),
      ...gtest("Named/Param.Positive/v6"),
      ...gtest("Typed/0.Size"),
      ...gtest("Typed/1.Size", "TypeParam = char"),
      ...gtest("Typed/std::vector<int>.Sorts"),
      ...gtest("My/Pattern/0.Push"),
      ...gtest("My/Pattern/1.Push", "TypeParam = char"),
      ...gtest("My/Pattern/0.Pop"),
      ...gtest("Plain.One"),
    ];
    expect(icons("gtest", source, output)).toEqual({
      "Param.Even": "failed",
      "Param.Positive": "passed",
      "Typed.Size": "failed",
      "Typed.Sorts": "passed",
      "Pattern.Push": "failed",
      "Pattern.Pop": "passed",
      "Plain.One": "passed",
    });
  });

  it("does not take the instances of a similarly named GoogleTest suite or test", () => {
    const source = ["TEST_P(Param, Even) {}", "TYPED_TEST(Typed, Size) {}", "TYPED_TEST_P(Pattern, Push) {}"];
    const output = [
      ...gtest("Nums/BigParam.Even/0"),
      ...gtest("Nums/Param.EvenMore/0"),
      ...gtest("Param.Even"),
      ...gtest("My/Typed/0.Size"),
      ...gtest("Typed/Other/0.Size"),
      ...gtest("Typed/0.MaxSize"),
      ...gtest("My/BigPattern/0.Push"),
    ];
    expect(icons("gtest", source, output)).toEqual({
      "Param.Even": null,
      "Typed.Size": null,
      "Pattern.Push": null,
    });
  });

  it("does not let CTest's result for an instance outlive a newer direct run", () => {
    recordTestStates(run("ctest", "1/1 Test #1: Nums/Param.Even/0 ......***Failed    0.01 sec").results);
    expect(icons("gtest", ["TEST_P(Param, Even) {}"], gtest("Nums/Param.Even/0"))).toEqual({ "Param.Even": "passed" });
  });

  it("shows the result of Catch2's template tests", () => {
    const source = [
      'TEMPLATE_TEST_CASE("sizes (all)", "[t]", int, char) {}',
      'TEMPLATE_PRODUCT_TEST_CASE("product", "[t]", (std::vector), (int, float)) {}',
      'TEMPLATE_TEST_CASE("notRun", "[t]", int) {}',
      'TEST_CASE("product, plain") {}',
    ];
    const output = [
      "##teamcity[testSuiteStarted name='unit']",
      ...catch2("sizes (all) - int"),
      ...catch2("sizes (all) - char", true),
      ...catch2("product - std::vector<int>"),
      ...catch2("product - std::vector<float>"),
      ...catch2("product, plain", true),
      ...catch2("also notRun - int"),
      "##teamcity[testSuiteFinished name='unit']",
    ];
    expect(icons("catch2", source, output)).toEqual({
      "sizes (all)": "failed",
      product: "passed",
      notRun: null,
      "product, plain": "failed",
    });
  });

  it("does not take a Catch2 or doctest test for another whose name differs in parentheses", () => {
    const source = ['TEST_CASE("sizes") {}', 'TEST_CASE("sizes (big)") {}', 'TEST_CASE("sizes [1]") {}'];
    const expected = { sizes: "passed", "sizes (big)": "failed", "sizes [1]": "passed" };
    const output = [...catch2("sizes"), ...catch2("sizes (big)", true), ...catch2("sizes |[1|]")];
    expect(icons("catch2", source, output)).toEqual(expected);
    clearTestStates();
    const printed = [...doctest("sizes"), ...doctest("sizes (big)", true), ...doctest("sizes [1]"), "=".repeat(79)];
    expect(icons("doctest", source, printed)).toEqual(expected);
  });

  it("shows the result of doctest's template tests, in a suite or not", () => {
    const source = [
      'TEST_CASE_TEMPLATE("sizes", T, int, char) {}',
      'TEST_CASE_TEMPLATE_DEFINE("vectors", T, vectors_id) {}',
      'TEST_CASE_TEMPLATE("unnamed", T, Custom) {}',
      'TEST_CASE_TEMPLATE("notRun", T, int) {}',
      'TEST_CASE("plain") {}',
    ];
    const output = [
      ...doctest("sizes<int>", false, "S"),
      ...doctest("sizes<char>", true, "S"),
      ...doctest("vectors<std::vector<int>>"),
      ...doctest("unnamed<>"),
      ...doctest("plain"),
      "=".repeat(79),
    ];
    expect(icons("doctest", source, output)).toEqual({
      sizes: "failed",
      vectors: "passed",
      unnamed: "passed",
      notRun: null,
      plain: "passed",
    });
  });
});
