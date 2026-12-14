import { describe, expect, it } from "vitest";
import { createTestParser, frameworkFor, parseAll, TestResults, type TestOutputParser } from "./index";
import { nodeOutput, nodeStatus } from "./results";

function results(parser: TestOutputParser, text: string) {
  const r = new TestResults();
  r.apply(parseAll(parser, text));
  return r;
}

function leaf(r: TestResults, ...path: string[]) {
  return r.get(path.join("\u0000"));
}

const sbtCfg = { kind: "sbt", command: "sbt", args: ["test"] };

// Real `sbt test` output (sbt 1.11.7, scalatest 3.2.19 + munit 1.3.6 + junit 4.13.2 +
// junit-interface 0.13.2), ANSI stripped, trimmed to the test-reporting lines. All three
// frameworks report into one stream: junit-interface failures first, then MUnit, then ScalaTest.
const mixedRun = `[error] Test calc.JUnitStyleTest.fails failed: java.lang.AssertionError: expected:<1> but was:<2>, took 0.001 sec
[error]     at calc.JUnitStyleTest.fails(JUnitStyleTest.scala:8)
[error]     at jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:104)
[error]     at java.lang.reflect.Method.invoke(Method.java:583)
[error]     ...
Test run calc.AllPassSuite started
calc.AllPassSuite: finished 0.023s
Test run calc.AllPassSuite finished: 0 failed, 0 ignored, 2 total 0.032s
[info] CalcSpec:
[info] - adds
[info] - subtracts
[info] - multiplies !!! IGNORED !!!
[info] FailingSpec:
[info] - passes one
[info] - fails one *** FAILED ***
[info]   org.scalatest.exceptions.TestFailedException was thrown. (CalcSpec.scala:13)
Test run calc.MUnitCalc started
==> X calc.MUnitCalc.fails 0.022s munit.ComparisonFailException: src/test/scala/calc/MUnitCalc.scala:5
4:  test("adds") { assertEquals(1 + 1, 2) }
5:  test("fails") { assertEquals(1, 2) }
6:  test("ignored".ignore) { assertEquals(1, 1) }
values are not the same
=> Obtained
1
=> Diff (- expected, + obtained)
-2
+1
    at munit.FunSuite.assertEquals(FunSuite.scala:12)
    at calc.MUnitCalc.$anonfun$new$3(MUnitCalc.scala:5)
==> i calc.MUnitCalc.ignored ignored 0.0s
calc.MUnitCalc: finished 0.044s
Test run calc.MUnitCalc finished: 1 failed, 1 ignored, 2 total 0.049s
[info] ScalaTest
[info] Run completed in 138 milliseconds.
[info] Total number of tests run: 4
[info] Suites: completed 2, aborted 0
[info] Tests: succeeded 3, failed 1, canceled 0, ignored 1, pending 0
[info] *** 1 TEST FAILED ***
[error] Failed: Total 10, Failed 3, Errors 0, Passed 7, Ignored 2
[error] Failed tests:
[error] \tcalc.FailingSpec
[error] \tcalc.JUnitStyleTest
[error] \tcalc.MUnitCalc
`;

// `sbt "testOnly calc.MUnitCalc"` (default log mode): MUnit prints the suite, failures and
// ignores, but no line per passing test.
const mUnitOnly = `Test run calc.MUnitCalc started
==> X calc.MUnitCalc.fails 0.012s munit.ComparisonFailException: src/test/scala/calc/MUnitCalc.scala:5
4:  test("adds") { assertEquals(1 + 1, 2) }
5:  test("fails") { assertEquals(1, 2) }
6:  test("ignored".ignore) { assertEquals(1, 1) }
values are not the same
=> Obtained
1
=> Diff (- expected, + obtained)
-2
+1
    at munit.FunSuite.assertEquals(FunSuite.scala:12)
    at calc.MUnitCalc.$anonfun$new$3(MUnitCalc.scala:5)
==> i calc.MUnitCalc.ignored ignored 0.0s
calc.MUnitCalc: finished 0.033s
Test run calc.MUnitCalc finished: 1 failed, 1 ignored, 2 total 0.043s
[error] Failed: Total 2, Failed 1, Errors 0, Passed 1, Ignored 1
`;

// `sbt "testOnly calc.MUnitCalc -- --log=debug"`: the same plus a `+ name` line per passing test.
const mUnitDebug = `Test run calc.MUnitCalc started
calc.MUnitCalc:
  + adds 0.003s
==> X calc.MUnitCalc.fails 0.012s munit.ComparisonFailException: src/test/scala/calc/MUnitCalc.scala:5
values are not the same
    at munit.FunSuite.assertEquals(FunSuite.scala:12)
    at calc.MUnitCalc.$anonfun$new$3(MUnitCalc.scala:5)
==> i calc.MUnitCalc.ignored ignored 0.0s
calc.MUnitCalc: finished 0.033s
Test run calc.MUnitCalc finished: 1 failed, 1 ignored, 2 total 0.042s
`;

// `sbt "testOnly calc.CalcSpec"`: ScalaTest's own reporter and summary, all tests pass.
const scalaTestOnly = `[info] CalcSpec:
[info] - adds
[info] - subtracts
[info] - multiplies !!! IGNORED !!!
[info] Run completed in 118 milliseconds.
[info] Total number of tests run: 2
[info] Suites: completed 1, aborted 0
[info] Tests: succeeded 2, failed 0, canceled 0, ignored 1, pending 0
[info] All tests passed.
`;

// `sbt "testOnly calc.JUnitStyleTest"`: junit-interface prints only the failure and its stack;
// sbt's aggregate summary follows.
const junitOnly = `[error] Test calc.JUnitStyleTest.fails failed: java.lang.AssertionError: expected:<1> but was:<2>, took 0.0 sec
[error]     at calc.JUnitStyleTest.fails(JUnitStyleTest.scala:8)
[error]     at jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:104)
[error]     at java.lang.reflect.Method.invoke(Method.java:583)
[error]     ...
[error] Failed: Total 2, Failed 1, Errors 0, Passed 1
[error] Failed tests:
[error] \tcalc.JUnitStyleTest
`;

describe("scala (sbt) parser selection", () => {
  it("maps sbt configurations to the scala framework", () => {
    expect(frameworkFor(sbtCfg)).toBe("scala");
    expect(frameworkFor({ kind: "sbt", command: "./sbt", args: ["test"] })).toBe("scala");
    expect(frameworkFor({ kind: "shell", command: "sbt", args: ["testOnly", "calc.CalcSpec"] })).toBe("scala");
    // The command fallback looks at the joined command, so `sbt -batch test` matches too.
    expect(frameworkFor({ kind: "shell", command: "sbt", args: ["-batch", "test"] })).toBe("scala");
    // The gradle/maven paths are untouched.
    expect(frameworkFor({ kind: "gradle", command: "./gradlew", args: ["test"] })).toBe("jvm");
    expect(frameworkFor({ kind: "maven", command: "mvn", args: ["test"] })).toBe("jvm");
  });

  it("creates the scala parser for sbt configurations", () => {
    const r = results(createTestParser(sbtCfg), scalaTestOnly);
    expect(leaf(r, "CalcSpec", "adds")?.own).toBe("passed");
  });
});

describe("scala: ScalaTest through sbt", () => {
  it("builds a tree per suite and test", () => {
    const r = results(createTestParser(sbtCfg), scalaTestOnly);
    expect(r.roots.map((n) => n.name)).toEqual(["CalcSpec"]);
    expect(leaf(r, "CalcSpec", "adds")?.own).toBe("passed");
    expect(leaf(r, "CalcSpec", "subtracts")?.own).toBe("passed");
    expect(leaf(r, "CalcSpec", "multiplies")?.own).toBe("skipped");
    expect(nodeStatus(r.get("CalcSpec")!)).toBe("passed");
  });

  it("marks a failed test, keeps its output and location", () => {
    const r = results(createTestParser(sbtCfg), mixedRun);
    const failed = leaf(r, "FailingSpec", "fails one")!;
    expect(failed.own).toBe("failed");
    expect(failed.output.join("\n")).toContain("org.scalatest.exceptions.TestFailedException");
    expect(failed.location).toEqual({ path: "CalcSpec.scala", line: 13, resolve: "name" });
    expect(nodeStatus(r.get("FailingSpec")!)).toBe("failed");
    expect(nodeStatus(r.get("CalcSpec")!)).toBe("passed");
  });

  it("keeps the reporter's closing lines out of the failure's output", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] CalcSpec:
[info] - fails one *** FAILED ***
[info]   org.scalatest.exceptions.TestFailedException was thrown. (CalcSpec.scala:13)
[info] Run completed in 5 milliseconds.
[info] Total number of tests run: 1
[info] Suites: completed 1, aborted 0
[info] *** 1 TEST FAILED ***`,
    );
    const failed = leaf(r, "CalcSpec", "fails one")!;
    expect(failed.own).toBe("failed");
    const output = failed.output.join("\n");
    expect(output).toContain("TestFailedException");
    expect(output).not.toContain("Run completed");
    expect(output).not.toContain("Total number of tests run");
    expect(output).not.toContain("Suites: completed");
    expect(output).not.toContain("TEST FAILED");
  });

  it("reads the ScalaTest summary", () => {
    const r = results(createTestParser(sbtCfg), mixedRun);
    // The ScalaTest report counts its own tests; sbt's aggregate summary is authoritative overall.
    expect(r.summary).toMatchObject({ passed: 7, failed: 3, skipped: 2 });
  });
});

describe("scala: MUnit through sbt", () => {
  it("builds a suite with its failed and ignored tests", () => {
    const r = results(createTestParser(sbtCfg), mUnitOnly);
    expect(r.roots.map((n) => n.name)).toEqual(["calc.MUnitCalc"]);
    expect(leaf(r, "calc.MUnitCalc", "fails")?.own).toBe("failed");
    expect(leaf(r, "calc.MUnitCalc", "ignored")?.own).toBe("skipped");
    // A passing test has no line of its own in the default log mode.
    expect(leaf(r, "calc.MUnitCalc", "adds")).toBeUndefined();
  });

  it("keeps the MUnit failure output and source location", () => {
    const r = results(createTestParser(sbtCfg), mUnitOnly);
    const failed = leaf(r, "calc.MUnitCalc", "fails")!;
    expect(failed.output.some((l) => l.includes("values are not the same"))).toBe(true);
    expect(failed.output.some((l) => l.includes("=> Diff"))).toBe(true);
    expect(failed.location).toEqual({ path: "src/test/scala/calc/MUnitCalc.scala", line: 5, resolve: "path" });
    // The failure output does not bleed into the ignored test.
    expect(leaf(r, "calc.MUnitCalc", "ignored")!.output).toEqual([]);
  });

  it("reads passing tests from the debug log mode", () => {
    const r = results(createTestParser(sbtCfg), mUnitDebug);
    expect(leaf(r, "calc.MUnitCalc", "adds")).toMatchObject({ own: "passed", durationMs: 3 });
    expect(leaf(r, "calc.MUnitCalc", "fails")?.own).toBe("failed");
    expect(leaf(r, "calc.MUnitCalc", "ignored")?.own).toBe("skipped");
  });

  it("sets the suite result from the per-suite summary", () => {
    const r = results(createTestParser(sbtCfg), mUnitOnly);
    const suite = r.get("calc.MUnitCalc")!;
    expect(suite.durationMs).toBe(43);
    expect(nodeStatus(suite)).toBe("failed");
  });
});

describe("scala: junit-interface through sbt", () => {
  it("builds the failed test with its stack location", () => {
    const r = results(createTestParser(sbtCfg), junitOnly);
    const failed = leaf(r, "calc.JUnitStyleTest", "fails")!;
    expect(failed.own).toBe("failed");
    expect(failed.location).toEqual({
      path: "calc/JUnitStyleTest.scala",
      line: 8,
      resolve: "name",
      className: "calc.JUnitStyleTest",
    });
    expect(failed.output.some((l) => l.includes("expected:<1> but was:<2>"))).toBe(true);
    // Library frames are not the test's location and the truncated `...` is kept as output.
    expect(failed.output.some((l) => l.includes("jdk.internal"))).toBe(true);
  });

  it("reads sbt's aggregate summary", () => {
    const r = results(createTestParser(sbtCfg), junitOnly);
    expect(r.summary).toMatchObject({ passed: 1, failed: 1 });
  });
});

describe("scala: a mixed sbt run", () => {
  it("collects every framework's tests into one tree", () => {
    const r = results(createTestParser(sbtCfg), mixedRun);
    expect(r.roots.map((n) => n.name).sort()).toEqual([
      "CalcSpec",
      "FailingSpec",
      "calc.AllPassSuite",
      "calc.JUnitStyleTest",
      "calc.MUnitCalc",
    ]);
    expect(leaf(r, "CalcSpec", "adds")?.own).toBe("passed");
    expect(leaf(r, "FailingSpec", "fails one")?.own).toBe("failed");
    expect(leaf(r, "calc.MUnitCalc", "fails")?.own).toBe("failed");
    expect(leaf(r, "calc.MUnitCalc", "ignored")?.own).toBe("skipped");
    expect(leaf(r, "calc.JUnitStyleTest", "fails")?.own).toBe("failed");
    expect(r.counts()).toMatchObject({ passed: 7, failed: 3, skipped: 2, total: 12 });
  });

  it("keeps each failure's output with its own test", () => {
    const r = results(createTestParser(sbtCfg), mixedRun);
    const munitFailed = leaf(r, "calc.MUnitCalc", "fails")!;
    expect(nodeOutput(munitFailed).some((l) => l.includes("values are not the same"))).toBe(true);
    // The ScalaTest failure's output is not attached to the MUnit failure.
    expect(nodeOutput(munitFailed).some((l) => l.includes("TestFailedException"))).toBe(false);
    const junitFailed = leaf(r, "calc.JUnitStyleTest", "fails")!;
    expect(nodeOutput(junitFailed).some((l) => l.includes("jdk.internal"))).toBe(true);
    expect(nodeOutput(junitFailed).some((l) => l.includes("values are not the same"))).toBe(false);
  });
});

describe("sbt 1.10.7 with MUnit 1.0.4", () => {
  it("keeps compact suite headers, failure details and the application frame", () => {
    const r = results(
      createTestParser(sbtCfg),
      `calc.AddSuite:
  + adds 1 0.005s
==> X calc.AddSuite.adds 10  0.008s munit.FailException: src/test/scala/Examples.scala:8 assertion failed
    at munit.FunSuite.assert(FunSuite.scala:11)
    at calc.AddSuite.$anonfun$new$6(Examples.scala:8)
[info] AddSpec:
[info] - adds 1`,
    );
    expect(leaf(r, "calc.AddSuite", "adds 1")?.own).toBe("passed");
    const failed = leaf(r, "calc.AddSuite", "adds 10")!;
    expect(failed.own).toBe("failed");
    expect(failed.output[0]).toContain("assertion failed");
    expect(failed.location).toMatchObject({ path: "src/test/scala/Examples.scala", line: 8 });
  });

  it("accepts an ignore before the suite header and a successful aggregate", () => {
    const r = results(
      createTestParser(sbtCfg),
      `==> i calc.AddSuite.adds 10 ignored 0.0s
calc.AddSuite:
  + adds 1 0.002s
[info] Passed: Total 2, Failed 0, Errors 0, Passed 2, Ignored 1`,
    );
    expect(leaf(r, "calc.AddSuite", "adds 10")?.own).toBe("skipped");
    expect(r.summary).toMatchObject({ passed: 2, failed: 0, skipped: 1 });
  });

  it("ignores sbt task lists and skips framework frames before user code", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] - unrelated
[error] Test calc.AddTest.adds10 failed: java.lang.AssertionError: null, took 0.001 sec
[error]     at org.junit.Assert.fail(Assert.java:89)
[error]     at calc.AddTest.adds10(Examples.scala:12)`,
    );
    expect(r.roots.map((n) => n.name)).toEqual(["calc.AddTest"]);
    expect(leaf(r, "calc.AddTest", "adds10")?.location?.line).toBe(12);
  });
});
