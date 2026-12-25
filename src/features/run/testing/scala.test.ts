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

// Real sbt 1.11.7 output of ScalaTest 3.2.19 specs with scopes, library frames trimmed.
const funSpec = `[info] AccountSpec:
[info] Account
[info] + scope info 
[info] - opens
[info]   when overdrawn
[info]   + inner info 
[info]   - rejects *** FAILED ***
[info]     java.lang.RuntimeException: boom
[info] raw line
[info]   raw indented
[info]     at calc.AccountSpec.$anonfun$new$4(More.scala:10)
[info]     ...
[info]     twice
[info]     - closes *** FAILED ***
[info]       org.scalatest.exceptions.TestFailedException was thrown. (More.scala:11)
[info]     +
[info]     - adds
[info] - fails before scope *** FAILED ***
[info]   org.scalatest.exceptions.TestFailedException was thrown. (More.scala:14)
[info]   later
[info]   - works
[info]   empty
[info] Ledger
[info]   when new
[info]   - is blank
`;

const wordSpec = `[info] ListSpec:
[info] A list
[info]   when empty
[info]   - should have size 0 *** FAILED ***
[info]     org.scalatest.exceptions.TestFailedException was thrown. (More.scala:21)
[info]     + a note 
[info]   - should be ignored !!! IGNORED !!!
[info]   - should be pending (pending)
[info]   - should be canceled !!! CANCELED !!!
[info]     no db (All.scala:19)
[info] A map
[info]   when empty
[info]   - should have size 0
[info] Run completed in 212 milliseconds.
`;

/** Every test's path and status, in tree order. */
function tests(r: TestResults): string[] {
  const visit = (n: TestResults["roots"][number]): string[] =>
    n.children.length ? n.children.flatMap(visit) : [`${n.path.join(" > ")}: ${n.own}`];
  return r.roots.flatMap(visit);
}

describe("scala: ScalaTest scopes", () => {
  it("puts tests under their nested scopes", () => {
    expect(tests(results(createTestParser(sbtCfg), funSpec))).toEqual([
      "AccountSpec > Account > opens: passed",
      "AccountSpec > Account > when overdrawn > rejects: failed",
      "AccountSpec > Account > when overdrawn > twice > closes: failed",
      "AccountSpec > Account > when overdrawn > + > adds: passed",
      "AccountSpec > Account > fails before scope: failed",
      "AccountSpec > Account > later > works: passed",
      "AccountSpec > Ledger > when new > is blank: passed",
    ]);
  });

  it("keeps tests of the same name in different scopes apart", () => {
    expect(tests(results(createTestParser(sbtCfg), wordSpec))).toEqual([
      "ListSpec > A list > when empty > should have size 0: failed",
      "ListSpec > A list > when empty > should be ignored: skipped",
      "ListSpec > A list > when empty > should be pending: skipped",
      "ListSpec > A list > when empty > should be canceled: skipped",
      "ListSpec > A map > when empty > should have size 0: passed",
    ]);
  });

  it("starts each suite without the scopes of the one before", () => {
    const r = results(createTestParser(sbtCfg), `${funSpec}[info] CalcSpec:\n[info] - adds`);
    expect(leaf(r, "CalcSpec", "adds")?.own).toBe("passed");
  });

  it("keeps the names of the next scopes out of a failure's output", () => {
    const r = results(createTestParser(sbtCfg), funSpec);
    const rejects = leaf(r, "AccountSpec", "Account", "when overdrawn", "rejects")!;
    expect(rejects.output).toEqual([
      "    java.lang.RuntimeException: boom",
      "raw line",
      "  raw indented",
      "    at calc.AccountSpec.$anonfun$new$4(More.scala:10)",
      "    ...",
    ]);
    expect(rejects.location).toMatchObject({ path: "calc/More.scala", line: 10 });
    const closes = leaf(r, "AccountSpec", "Account", "when overdrawn", "twice", "closes")!;
    expect(closes.output).toEqual(["      org.scalatest.exceptions.TestFailedException was thrown. (More.scala:11)"]);
    expect(closes.location).toEqual({ path: "More.scala", line: 11, resolve: "name" });
    expect(leaf(r, "AccountSpec", "Account", "fails before scope")!.output).toHaveLength(1);
  });

  it("keeps a note printed after the failure", () => {
    const r = results(createTestParser(sbtCfg), wordSpec);
    expect(leaf(r, "ListSpec", "A list", "when empty", "should have size 0")!.output).toEqual([
      "    org.scalatest.exceptions.TestFailedException was thrown. (More.scala:21)",
      "    + a note ",
    ]);
  });

  it("reads a list in a failure's message as the message", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] ReportSpec:
[info] Report
[info] - lists *** FAILED ***
[info]   Missing:
[info]   - apples
[info]   - pears (More.scala:26)
[info]   inner
[info]   - works`,
    );
    expect(tests(r)).toEqual(["ReportSpec > Report > lists: failed", "ReportSpec > Report > inner > works: passed"]);
    const lists = leaf(r, "ReportSpec", "Report", "lists")!;
    expect(lists.output).toEqual(["  Missing:", "  - apples", "  - pears (More.scala:26)"]);
    expect(lists.location).toEqual({ path: "More.scala", line: 26, resolve: "name" });
  });

  it("reads every message to its end", () => {
    // Real output: an exception's message keeps its own indentation, a cause has a message too.
    const r = results(
      createTestParser(sbtCfg),
      `[info] RevSpec:
[info] Outer
[info]   in
[info]   - cause list *** FAILED ***
[info]     java.lang.RuntimeException: top
[info]     at calc.RevSpec.$anonfun$new$6(Rev.scala:14)
[info]     ...
[info]     Cause: java.lang.RuntimeException: Missing:
[info]     - apples
[info]     at calc.RevSpec.$anonfun$new$6(Rev.scala:14)
[info]     ...
[info]   - cancel list !!! CANCELED !!!
[info]     Missing:
[info]     - apples
[info]     - pears (Rev.scala:15)
[info]   - blank *** FAILED ***
[info]     a
[info]     
[info]     at index 2:
[info]     - b (Rev.scala:17)
[info]   - raw list *** FAILED ***
[info]     java.lang.RuntimeException: a
[info] 
[info] - b
[info]     at calc.RevSpec.$anonfun$new$10(Rev.scala:18)
[info]     ...
[info]   - ok`,
    );
    expect(tests(r)).toEqual([
      "RevSpec > Outer > in > cause list: failed",
      "RevSpec > Outer > in > cancel list: skipped",
      "RevSpec > Outer > in > blank: failed",
      "RevSpec > Outer > in > raw list: failed",
      "RevSpec > Outer > in > ok: passed",
      // A line of the message that looks just like a test of the outer scope.
      "RevSpec > Outer > b: passed",
    ]);
    expect(leaf(r, "RevSpec", "Outer", "in", "cause list")!.output).toHaveLength(7);
    const blank = leaf(r, "RevSpec", "Outer", "in", "blank")!;
    expect(blank.output).toEqual(["    a", "    ", "    at index 2:", "    - b (Rev.scala:17)"]);
    expect(blank.location).toEqual({ path: "Rev.scala", line: 17, resolve: "name" });
  });

  it("keeps the failure's own place when a test logs a stack", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] ASpec:
[info] - a *** FAILED ***
[info]   1 did not equal 2 (ASpec.scala:3)
java.lang.RuntimeException: logged
    at calc.Svc.run(Svc.scala:40)
[info] - b`,
    );
    expect(leaf(r, "ASpec", "a")!.location).toEqual({ path: "ASpec.scala", line: 3, resolve: "name" });
    expect(leaf(r, "ASpec", "b")?.own).toBe("passed");
  });

  it("reads notes of several lines, and takes no blank line for a scope", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] NoteSpec:
[info] Outer
[info] + one
[info] two
[info]   three 
[info] - noted
[info]   + t1
[info] t2 
[info]   in
[info]   + in one
[info] in two 
[info]   - ok
[info] 
[info] - last
[info]   Cause: unknown
[info]   - scoped`,
    );
    expect(tests(r)).toEqual([
      "NoteSpec > Outer > noted: passed",
      "NoteSpec > Outer > in > ok: passed",
      "NoteSpec > Outer > last: passed",
      "NoteSpec > Outer > Cause: unknown > scoped: passed",
    ]);
  });

  it.each([
    ["a scope without tests before a test", ["B", "- b1", "A", "  empty", "- t"], ["B > b1", "A > t"]],
    ["a scope without tests before a scope", ["A", "  empty", "    deeper", "  in", "  - t"], ["A > in > t"]],
    ["a markup in a test", ["A", "- a", "  + *mark*", "  in", "  - t"], ["A > a", "A > in > t"]],
    ["a scope named like a note", ["A", "  in", "  - a", "  + op", "  - t"], ["A > in > a", "A > + op > t"]],
    ["an application's log", ["A", "application - Started", "- t"], ["A > t"]],
    ["a scope named +", ["A", "  +", "  - t"], ["A > + > t"]],
  ])("finds the scopes after %s", (_, lines, expected) => {
    const r = results(createTestParser(sbtCfg), ["S:", ...lines].map((l) => `[info] ${l}`).join("\n"));
    expect(tests(r)).toEqual(expected.map((path) => `S > ${path}: passed`));
  });

  it("finds a scope named like a cause after a failure with a stack", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] ASpec:
[info] Outer
[info] - a *** FAILED ***
[info]   java.lang.RuntimeException: x
[info]   at calc.A.b(A.scala:3)
[info]   ...
[info] - ok
[info]   Cause: unknown
[info]   - scoped`,
    );
    expect(tests(r)).toEqual([
      "ASpec > Outer > a: failed",
      "ASpec > Outer > ok: passed",
      "ASpec > Outer > Cause: unknown > scoped: passed",
    ]);
  });

  it("reads a list in a property check's message as the message", () => {
    // The place comes first here, the message after it.
    const r = results(
      createTestParser(sbtCfg),
      `[info] TableSpec:
[info] - table *** FAILED ***
[info]   TestFailedException was thrown during property evaluation. (Проверка.scala:44)
[info]     Message: Missing:
[info]   - apples
[info]     - pears
[info]     Location: (Проверка.scala:45)
[info] - next`,
    );
    expect(tests(r)).toEqual(["TableSpec > table: failed", "TableSpec > next: passed"]);
    const table = leaf(r, "TableSpec", "table")!;
    expect(table.output).toEqual([
      "  TestFailedException was thrown during property evaluation. (Проверка.scala:44)",
      "    Message: Missing:",
      "  - apples",
      "    - pears",
      "    Location: (Проверка.scala:45)",
    ]);
    expect(table.location).toEqual({ path: "Проверка.scala", line: 44, resolve: "name" });
  });

  it("finds the scope after a failure without a stack", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] LoopSpec:
[info] Retry
[info] - a *** FAILED ***
[info]   calc.LoopSpec$$anon$1: x
[info]   ...
[info]   deep
[info]   - b`,
    );
    expect(tests(r)).toEqual(["LoopSpec > Retry > a: failed", "LoopSpec > Retry > deep > b: passed"]);
  });

  it("keeps the details of a failure the run stops at", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] LoopSpec:
[info] Retry
[info] - a *** FAILED ***
[info]   1 did not equal 2 (More.scala:3)`,
    );
    const failed = leaf(r, "LoopSpec", "Retry", "a")!;
    expect(failed.output).toEqual(["  1 did not equal 2 (More.scala:3)"]);
    expect(failed.location?.line).toBe(3);
  });

  it("ignores what tests print between a scope and its tests", () => {
    const r = results(
      createTestParser(sbtCfg),
      `[info] LoopSpec:
[info] Retry
  - printed
[info]   deep
- printed
[info]   - b`,
    );
    expect(tests(r)).toEqual(["LoopSpec > Retry > deep > b: passed"]);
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
