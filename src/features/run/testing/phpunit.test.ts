import { describe, expect, it } from "vitest";
import { createTestParser, frameworkFor, withTestReporting } from "./index";
import { phpunitArgs, phpunitFilter, phpunitParser, withTeamcity } from "./phpunit";
import { TeamcityOutput } from "./teamcity";
import { TestResults } from "./results";
import type { TestEvent } from "./types";

const run = (lines: string[]): TestEvent[] => {
  const parser = phpunitParser();
  return lines.flatMap((l) => parser.feed(l));
};

const SUITE = "App\\Tests\\CalcTest";

describe("phpunitParser", () => {
  it("keeps a large Pest comparison failure when the test finishes", () => {
    const parser = phpunitParser();
    const results: TestEvent[] = [];
    const stdout = new TeamcityOutput((line) => {
      for (const event of parser.feed(line)) if (event.type === "result") results.push(event);
    });
    const name = "it lists every parcel of a large shipment";
    const actual = "x".repeat(10 * 1024 * 1024);
    stdout.feed(`##teamcity[testStarted name='${name}']\r\n`);
    stdout.feed(`##teamcity[testFailed name='${name}' type='comparisonFailure' actual='${actual}|`);
    expect(stdout.feed("n' expected='empty']\r\n")).toEqual([]);
    stdout.feed(`##teamcity[testFinished name='${name}']`);
    stdout.end();
    expect(results).toEqual([
      { type: "result", path: [name], status: "failed", comparison: { actual: actual + "\n", expected: "empty" } },
    ]);
  });

  it("reports passed, failed and skipped tests with locations", () => {
    const events = run([
      "PHPUnit 11.0.0 by Sebastian Bergmann and contributors.",
      "##teamcity[testSuiteStarted name='Unit' locationHint='php_qn:///app/phpunit.xml::\\Unit' flowId='1']",
      `##teamcity[testSuiteStarted name='${SUITE}' locationHint='php_qn:///app/tests/CalcTest.php::\\${SUITE}' flowId='1']`,
      "##teamcity[testStarted name='testAdd' locationHint='php_qn:///app/tests/CalcTest.php::\\App\\Tests\\CalcTest::testAdd' flowId='1']",
      "##teamcity[testFinished name='testAdd' duration='3' flowId='1']",
      "##teamcity[testStarted name='testSub' locationHint='php_qn:///app/tests/CalcTest.php::\\App\\Tests\\CalcTest::testSub' flowId='1']",
      "##teamcity[testFailed name='testSub' message='Failed asserting that 1 matches expected 2.' details=' /app/vendor/phpunit/Assert.php:100|n /app/tests/CalcTest.php:21|n' flowId='1']",
      "##teamcity[testFinished name='testSub' duration='1' flowId='1']",
      "##teamcity[testStarted name='testSkip' flowId='1']",
      "##teamcity[testIgnored name='testSkip' message='not yet' flowId='1']",
      "##teamcity[testFinished name='testSkip' duration='0' flowId='1']",
      `##teamcity[testSuiteFinished name='${SUITE}' flowId='1']`,
      "##teamcity[testSuiteFinished name='Unit' flowId='1']",
    ]);
    const add = ["Unit", SUITE, "testAdd"];
    const sub = ["Unit", SUITE, "testSub"];
    expect(events).toContainEqual({ type: "result", path: add, status: "passed", durationMs: 3 });
    expect(events).toContainEqual({ type: "result", path: sub, status: "failed" });
    expect(events).toContainEqual({ type: "result", path: ["Unit", SUITE, "testSkip"], status: "skipped" });
    // A failure points at the first frame outside vendor/.
    expect(events).toContainEqual({
      type: "location",
      path: sub,
      location: { path: "/app/tests/CalcTest.php", line: 21, resolve: "path" },
    });
    expect(events).toContainEqual({ type: "output", path: sub, line: "Failed asserting that 1 matches expected 2." });
    // The finish of a failed test doesn't turn it into a pass.
    expect(events.filter((e) => e.type === "result" && e.path.join() === sub.join())).toHaveLength(1);
  });

  it.each([
    ["/workspace/Shipping App/tests/OrderTest.php:24|n", "/workspace/Shipping App/tests/OrderTest.php"],
    [" C:\\Shipping App\\tests\\OrderTest.php:24|r|n", "C:\\Shipping App\\tests\\OrderTest.php"],
    ["at tests/Shipping Rates/OrderTest.php:24", "tests/Shipping Rates/OrderTest.php"],
    ["tests/Shipping Rates/OrderTest.php:24", "tests/Shipping Rates/OrderTest.php"],
  ])("keeps the complete failure path in %s", (details, file) => {
    const events = run([
      "##teamcity[testStarted name='testRates']",
      `##teamcity[testFailed name='testRates' details='${details}']`,
    ]);
    expect(events).toContainEqual({
      type: "location",
      path: ["testRates"],
      location: { path: file, line: 24, resolve: "path" },
    });
  });

  it.each([
    "at vendor/pestphp/Assert.php:10",
    "C:\\app\\vendor\\Shipping Rates\\Assert.php:10",
    "Could not load tests/OrderTest.php:10",
    "I/O error while including /app/tests/OrderTest.php:10",
    "Shipping Rates/OrderTest.php:10",
  ])("falls back to the test hint when details contain only %s", (details) => {
    const events = run([
      "##teamcity[testStarted name='rates' locationHint='pest_qn://tests/Shipping Rates/OrderTest.php::rates']",
      `##teamcity[testFailed name='rates' details='${details}']`,
    ]);
    expect(events).toContainEqual({
      type: "location",
      path: ["rates"],
      location: { path: "tests/Shipping Rates/OrderTest.php", resolve: "path" },
    });
  });

  it("locates an ignored Pest test after a vendor frame when the first directory contains spaces", () => {
    const events = run([
      "##teamcity[testStarted name='rates']",
      "##teamcity[testIgnored name='rates' details='at vendor/Shipping Rates/Assert.php:10|r|nat Shipping Rates/OrderTest.php:24']",
    ]);
    expect(events).toContainEqual({
      type: "location",
      path: ["rates"],
      location: { path: "Shipping Rates/OrderTest.php", line: 24, resolve: "path" },
    });
  });

  it("nests data sets under their method", () => {
    const events = run([
      `##teamcity[testSuiteStarted name='${SUITE}']`,
      `##teamcity[testSuiteStarted name='${SUITE}::testAdd']`,
      "##teamcity[testStarted name='testAdd with data set #0']",
      "##teamcity[testFinished name='testAdd with data set #0' duration='1']",
      `##teamcity[testSuiteFinished name='${SUITE}::testAdd']`,
    ]);
    expect(events[0]).toEqual({ type: "start", path: [SUITE, "testAdd", "testAdd with data set #0"] });
  });

  it("reads Pest's names and location hints", () => {
    const events = run([
      "##teamcity[testSuiteStarted name='Unit' locationHint='pest_qn://tests/Unit/MathTest.php' flowId='1']",
      "##teamcity[testSuiteStarted name='Tests\\Unit\\MathTest' locationHint='pest_qn://tests/Unit/MathTest.php' flowId='1']",
      "##teamcity[testStarted name='`division` → it divides' locationHint='pest_qn://tests/Unit/MathTest.php::`division` → it divides' flowId='1']",
      "##teamcity[testFailed name='`division` → it divides' message='Failed asserting that 1 is identical to 2.' details='' flowId='1']",
      "##teamcity[testSuiteStarted name='it doubles' locationHint='pest_qn://tests/Unit/MathTest.php::it doubles' flowId='1']",
      "##teamcity[testStarted name='it doubles with data set \"(1)\"' locationHint='pest_qn://tests/Unit/MathTest.php::it doubles with data set \"(1)\"' flowId='1']",
    ]);
    const divides = ["Unit", "Tests\\Unit\\MathTest", "`division` → it divides"];
    expect(events).toContainEqual({
      type: "location",
      path: divides,
      location: { path: "tests/Unit/MathTest.php", resolve: "path" },
    });
    expect(events).toContainEqual({
      type: "start",
      path: ["Unit", "Tests\\Unit\\MathTest", "it doubles", 'it doubles with data set "(1)"'],
    });
  });

  it("carries the expected and actual values of a comparison failure and prints them under the message", () => {
    const quote = "Tests\\Shipping\\QuoteTest";
    const events = run([
      `##teamcity[testSuiteStarted name='${quote}' locationHint='php_qn:///app/tests/Shipping/QuoteTest.php::\\${quote}' flowId='4127']`,
      "##teamcity[testStarted name='testCarrierLabel' flowId='4127']",
      "##teamcity[testFailed name='testCarrierLabel' message='Failed asserting that two strings are identical.' details='/app/tests/Shipping/QuoteTest.php:13|n' duration='1' type='comparisonFailure' actual='|'ground |'fee|'|nline two |[y|] ||pipe|||'' expected='|'ground |'rate|'|nline two |[x|] ||pipe|||'' flowId='4127']",
      "##teamcity[testFinished name='testCarrierLabel' duration='1' flowId='4127']",
      "##teamcity[testStarted name='testBreakdown' flowId='4127']",
      "##teamcity[testFailed name='testBreakdown' message='Failed asserting that two arrays are identical.' details='/app/tests/Shipping/QuoteTest.php:18|n' duration='1' type='comparisonFailure' actual='Array &0 |[|n    |'route|' => |'air|',|n    |'grams|' => 4700,|n|]' expected='Array &0 |[|n    |'route|' => |'air|',|n    |'grams|' => 4800,|n|]' flowId='4127']",
      "##teamcity[testFinished name='testBreakdown' duration='1' flowId='4127']",
      "##teamcity[testStarted name='testTotal' flowId='4127']",
      "##teamcity[testFailed name='testTotal' message='Failed asserting that 4700 is identical to 4800.' details='/app/tests/Shipping/QuoteTest.php:34|n' duration='0' flowId='4127']",
      "##teamcity[testFinished name='testTotal' duration='1' flowId='4127']",
      "##teamcity[testStarted name='testCarrierOffline' flowId='4127']",
      "##teamcity[testFailed name='testCarrierOffline' message='RuntimeException: carrier offline' details='/app/tests/Shipping/QuoteTest.php:44|n' duration='0' flowId='4127']",
      "##teamcity[testFinished name='testCarrierOffline' duration='0' flowId='4127']",
      `##teamcity[testSuiteFinished name='${quote}' flowId='4127']`,
      "There were 2 failures:",
      "1) Tests\\Shipping\\QuoteTest::testCarrierLabel",
      "Failed asserting that two strings are identical.",
      "--- Expected",
      "+++ Actual",
      "@@ @@",
      "-'ground 'rate'",
      "+'ground 'fee'",
    ]);
    const label = [quote, "testCarrierLabel"];
    const output = (path: string[]) =>
      events.flatMap((e) => (e.type === "output" && e.path.join() === path.join() ? [e.line] : []));
    expect(events).toContainEqual({
      type: "result",
      path: label,
      status: "failed",
      comparison: { expected: "'ground 'rate'\nline two [x] |pipe|'", actual: "'ground 'fee'\nline two [y] |pipe|'" },
    });
    expect(output(label)).toEqual([
      "Failed asserting that two strings are identical.",
      "Expected: 'ground 'rate'",
      "line two [x] |pipe|'",
      "Actual: 'ground 'fee'",
      "line two [y] |pipe|'",
      "/app/tests/Shipping/QuoteTest.php:13",
      "",
    ]);
    expect(events).toContainEqual({
      type: "result",
      path: [quote, "testBreakdown"],
      status: "failed",
      comparison: {
        expected: "Array &0 [\n    'route' => 'air',\n    'grams' => 4800,\n]",
        actual: "Array &0 [\n    'route' => 'air',\n    'grams' => 4700,\n]",
      },
    });
    // Without both values there is nothing to compare: the failure stays as reported.
    for (const name of ["testTotal", "testCarrierOffline"]) {
      expect(events).toContainEqual({ type: "result", path: [quote, name], status: "failed" });
      expect(output([quote, name]).some((l) => l.startsWith("Expected: "))).toBe(false);
    }
    expect(output([quote, "testTotal"])[0]).toBe("Failed asserting that 4700 is identical to 4800.");
  });

  it("reads Pest's comparison failures, the subject of expect() being the actual value", () => {
    const events = run([
      "##teamcity[testSuiteStarted name='Tests\\Shipping\\QuoteTest' locationHint='pest_qn://tests/Shipping/QuoteTest.php' flowId='4127']",
      "##teamcity[testStarted name='it labels the carrier' locationHint='pest_qn://tests/Shipping/QuoteTest.php::it labels the carrier' flowId='4127']",
      "##teamcity[testFailed name='it labels the carrier' message='Failed asserting that two strings are identical.' details='at tests/Shipping/QuoteTest.php:6' type='comparisonFailure' actual='|'ground |'rate|'|nline two|'' expected='|'ground |'fee|'|nline two|'' flowId='4127']",
      "##teamcity[testFinished name='it labels the carrier' duration='2' flowId='4127']",
      "##teamcity[testStarted name='it breaks down the quote' locationHint='pest_qn://tests/Shipping/QuoteTest.php::it breaks down the quote' flowId='4127']",
      "##teamcity[testFailed name='it breaks down the quote' message='Failed asserting that two arrays are equal.' details='at tests/Shipping/QuoteTest.php:10' type='comparisonFailure' actual='Array (|n    |'route|' => |'air|'|n    |'grams|' => 4700|n)' expected='Array (|n    |'route|' => |'air|'|n    |'grams|' => 4800|n)' flowId='4127']",
      "##teamcity[testFinished name='it breaks down the quote' duration='1' flowId='4127']",
    ]);
    const label = ["Tests\\Shipping\\QuoteTest", "it labels the carrier"];
    expect(events).toContainEqual({
      type: "result",
      path: label,
      status: "failed",
      comparison: { expected: "'ground 'fee'\nline two'", actual: "'ground 'rate'\nline two'" },
    });
    expect(events.flatMap((e) => (e.type === "output" && e.path.join() === label.join() ? [e.line] : []))).toEqual([
      "Failed asserting that two strings are identical.",
      "Expected: 'ground 'fee'",
      "line two'",
      "Actual: 'ground 'rate'",
      "line two'",
      "at tests/Shipping/QuoteTest.php:6",
    ]);
    expect(events).toContainEqual({
      type: "result",
      path: ["Tests\\Shipping\\QuoteTest", "it breaks down the quote"],
      status: "failed",
      comparison: {
        expected: "Array (\n    'route' => 'air'\n    'grams' => 4800\n)",
        actual: "Array (\n    'route' => 'air'\n    'grams' => 4700\n)",
      },
    });
  });

  it("prints and carries values only for a failure that reports both", () => {
    const events = run([
      "##teamcity[testSuiteStarted name='QuoteTest']",
      "##teamcity[testStarted name='testRate']",
      "##teamcity[testFailed name='testRate' message='Rate mismatch.' details='/app/tests/QuoteTest.php:13|n' expected='|'air|'']",
      "##teamcity[testStarted name='testFee']",
      "##teamcity[testFailed name='testFee' message='Fee mismatch.' details='/app/tests/QuoteTest.php:21|n' actual='|'sea|'']",
      "##teamcity[testStarted name='testCustoms']",
      "##teamcity[testIgnored name='testCustoms' message='not yet' expected='|'air|'' actual='|'sea|'']",
    ]);
    const output = (name: string) => events.flatMap((e) => (e.type === "output" && e.path[1] === name ? [e.line] : []));
    expect(output("testRate")).toEqual(["Rate mismatch.", "/app/tests/QuoteTest.php:13", ""]);
    expect(output("testFee")).toEqual(["Fee mismatch.", "/app/tests/QuoteTest.php:21", ""]);
    expect(output("testCustoms")).toEqual(["not yet"]);
    expect(events).toContainEqual({ type: "result", path: ["QuoteTest", "testRate"], status: "failed" });
    expect(events).toContainEqual({ type: "result", path: ["QuoteTest", "testFee"], status: "failed" });
    expect(events).toContainEqual({ type: "result", path: ["QuoteTest", "testCustoms"], status: "skipped" });
  });

  it("unescapes TeamCity values", () => {
    const events = run([
      "##teamcity[testSuiteStarted name='S']",
      "##teamcity[testStarted name='t']",
      "##teamcity[testFailed name='t' message='a |'quoted|' |[x|] b' details='']",
    ]);
    expect(events).toContainEqual({ type: "output", path: ["S", "t"], line: "a 'quoted' [x] b" });
  });

  it("ignores everything else", () => {
    expect(run(["Time: 00:00.012, Memory: 8.00 MB", "OK (1 test, 1 assertion)", ""])).toEqual([]);
  });

  it("builds a tree", () => {
    const results = new TestResults();
    const parser = phpunitParser();
    for (const l of [
      "##teamcity[testSuiteStarted name='S']",
      "##teamcity[testStarted name='a']",
      "##teamcity[testFinished name='a' duration='1']",
      "##teamcity[testStarted name='b']",
      "##teamcity[testFailed name='b' message='x' details='']",
      "##teamcity[testFinished name='b' duration='1']",
    ])
      results.apply(parser.feed(l));
    expect(results.counts()).toMatchObject({ passed: 1, failed: 1 });
  });
});

describe("TeamcityOutput", () => {
  it("feeds every line to the tree but keeps service messages out of the console", () => {
    const results = new TestResults();
    const parser = phpunitParser();
    const output = new TeamcityOutput((line) => results.apply(parser.feed(line)));
    const shown = [
      ...output.feed(
        "PHPUnit 11.5 by Sebastian Bergmann\n##teamcity[testSuiteStarted name='CalcTest']\n##teamcity[testStar",
      ),
      ...output.feed("ted name='testAdd']\r\n##teamcity[testFinished name='testAdd' duration='1']\nOK (1 test"),
      ...output.end(),
    ];
    expect(shown).toEqual([
      { kind: "stdout", text: "PHPUnit 11.5 by Sebastian Bergmann\n" },
      { kind: "stdout", text: "OK (1 test\n" },
    ]);
    expect(results.counts()).toMatchObject({ passed: 1 });
  });

  it("shows a test's own output, its stderr as stderr, and failures in the console when asked (JVM runs)", () => {
    const lines = [
      "##teamcity[testStarted name='prints' className='demo.GreeterTest']",
      "##teamcity[testStdOut name='prints' className='demo.GreeterTest' out='输出结果：OpenIdea|n']",
      "##teamcity[testStdErr name='prints' className='demo.GreeterTest' out='warn |[x|]|n']",
      "##teamcity[testFinished name='prints' className='demo.GreeterTest' duration='3']",
      "##teamcity[testStarted name='fails' className='demo.GreeterTest']",
      "##teamcity[testFailed name='fails' className='demo.GreeterTest' message='java.lang.AssertionError: no' details='java.lang.AssertionError: no|n\tat demo.GreeterTest.fails(GreeterTest.java:15)|n']",
      "##teamcity[testFinished name='fails' className='demo.GreeterTest' duration='1']",
      "1 test completed",
      "",
    ].join("\n");
    const fed: string[] = [];
    expect(new TeamcityOutput((line) => fed.push(line), true).feed(lines)).toEqual([
      { kind: "stdout", text: "输出结果：OpenIdea\n" },
      { kind: "stderr", text: "warn [x]\n" },
      {
        kind: "stdout",
        text: "java.lang.AssertionError: no\n\tat demo.GreeterTest.fails(GreeterTest.java:15)\n1 test completed\n",
      },
    ]);
    expect(fed).toHaveLength(8);
    expect(new TeamcityOutput(() => {}).feed(lines)).toEqual([{ kind: "stdout", text: "1 test completed\n" }]);
  });
});

describe("command lines", () => {
  it("puts --teamcity before any path, after the runner", () => {
    expect(withTeamcity("vendor/bin/phpunit", ["tests/FooTest.php"])).toEqual(["--teamcity", "tests/FooTest.php"]);
    expect(withTeamcity("php", ["vendor/bin/phpunit", "--stop-on-failure", "tests"])).toEqual([
      "vendor/bin/phpunit",
      "--teamcity",
      "--stop-on-failure",
      "tests",
    ]);
    expect(withTeamcity("vendor/bin/phpunit", ["--testdox"])).toEqual(["--testdox"]);
    expect(withTeamcity("vendor/bin/phpunit", ["--teamcity"])).toEqual(["--teamcity"]);
  });

  it("adds --teamcity next to reports written to a file", () => {
    for (const report of [
      ["--log-junit", "report.xml"],
      ["--log-junit=report.xml"],
      ["--testdox-text", "testdox.txt"],
      ["--testdox-html=testdox.html"],
      ["--log-teamcity", "teamcity.txt"],
    ])
      expect(withTeamcity("vendor/bin/phpunit", [...report, "tests"])).toEqual(["--teamcity", ...report, "tests"]);
  });

  it("leaves a run that chose its own output alone", () => {
    for (const args of [
      ["--testdox", "--log-junit", "report.xml"],
      ["--no-output"],
      ["--log-teamcity", "php://stdout"],
      ["--log-teamcity=php://stdout"],
      ["--log-teamcity", "php://stderr"],
      ["--log-teamcity", "/dev/stdout"],
    ])
      expect(withTeamcity("vendor/bin/phpunit", args)).toEqual(args);
  });

  it("finds the runner after PHP's own options", () => {
    for (const php of [["-d", "memory_limit=1G"], ["-dmemory_limit=1G"], ["-n", "-c", "php.ini", "-d", "a=1"]]) {
      const runner = [...php, "vendor/bin/phpunit"];
      expect(withTeamcity("php", [...runner, "tests"])).toEqual([...runner, "--teamcity", "tests"]);
      expect(phpunitArgs("php", [...runner, "--filter", "old", "tests"], { target: "a.php", filter: "/x/" })).toEqual([
        ...runner,
        "--filter",
        "/x/",
        "a.php",
      ]);
    }
  });

  it("does not take a test directory named phpunit for the runner", () => {
    expect(withTeamcity("vendor/bin/phpunit", ["tests/phpunit"])).toEqual(["--teamcity", "tests/phpunit"]);
    const args = ["-c", "ci.xml", "tests/phpunit"];
    expect(withTeamcity("vendor/bin/phpunit", args)).toEqual(["--teamcity", ...args]);
    expect(phpunitArgs("vendor/bin/phpunit", args, { target: "a.php" })).toEqual(["-c", "ci.xml", "a.php"]);
    // A wrapper takes PHPUnit's options, not PHP's.
    expect(withTeamcity("vendor/bin/simple-phpunit", args)).toEqual(["--teamcity", ...args]);
  });

  it("detects PHPUnit configurations", () => {
    expect(frameworkFor({ kind: "phpunit", command: "vendor/bin/phpunit", args: [] })).toBe("phpunit");
    expect(frameworkFor({ kind: "composer", command: "composer", args: ["run-script", "test"] })).toBe("auto");
    expect(frameworkFor({ kind: "shell", command: "php", args: ["vendor/bin/phpunit"] })).toBe("phpunit");
    expect(frameworkFor({ kind: "shell", command: "vendor/bin/pest", args: ["--parallel"] })).toBe("phpunit");
    expect(createTestParser({ kind: "phpunit", command: "phpunit", args: [] })).toBeDefined();
    expect(withTestReporting({ kind: "phpunit", command: "phpunit", args: ["tests"] }).args).toEqual([
      "--teamcity",
      "tests",
    ]);
  });

  it("replaces the target and filter, keeping options", () => {
    expect(phpunitArgs("vendor/bin/phpunit", ["-c", "ci.xml", "tests"], { target: "tests/FooTest.php" })).toEqual([
      "-c",
      "ci.xml",
      "tests/FooTest.php",
    ]);
    expect(
      phpunitArgs("vendor/bin/phpunit", ["--filter", "old", "--colors=never", "tests"], { filter: "/x/" }),
    ).toEqual(["--colors=never", "--filter", "/x/", "tests"]);
    expect(phpunitArgs("php", ["vendor/bin/phpunit", "tests"], { target: "a.php", filter: "/x/" })).toEqual([
      "vendor/bin/phpunit",
      "--filter",
      "/x/",
      "a.php",
    ]);
  });

  it("keeps coverage options when selecting a file or a single test", () => {
    for (const options of [
      ["--coverage-filter", "src"],
      ["--coverage-filter=src"],
      ["--coverage-cobertura", "my report.xml"],
    ]) {
      const args = ["vendor/bin/pest", ...options, "tests"];
      const target = "tests/DutyTest.php";
      expect(phpunitArgs("php", args, { target })).toEqual(["vendor/bin/pest", ...options, target]);
      expect(withTeamcity("php", phpunitArgs("php", args, { target, filter: "/duty/" }))).toEqual([
        "vendor/bin/pest",
        "--teamcity",
        ...options,
        "--filter",
        "/duty/",
        target,
      ]);
    }
  });

  it("filters by class and method", () => {
    expect(phpunitFilter([["Unit", SUITE, "testAdd"]])).toBe(
      "/(App\\\\Tests\\\\CalcTest::testAdd( with data set .*)?)$/",
    );
    expect(phpunitFilter([["Unit", SUITE, "testAdd", "testAdd with data set #0"]])).toBe(
      "/(App\\\\Tests\\\\CalcTest::testAdd( with data set .*)?)$/",
    );
    expect(phpunitFilter([[SUITE]])).toBe("/(App\\\\Tests\\\\CalcTest::.*)$/");
  });

  it("filters Pest tests, data sets and their class by the names Pest prints", () => {
    const cls = "Tests\\Unit\\MathTest";
    expect(phpunitFilter([["Unit", cls, "it fails on purpose"]])).toBe(
      "/(Tests\\\\Unit\\\\MathTest::it fails on purpose( with data set .*)?)$/",
    );
    expect(phpunitFilter([["Unit", cls, "`division` → `by zero` → Throws"]])).toBe(
      "/(Tests\\\\Unit\\\\MathTest::`division` → `by zero` → Throws( with data set .*)?)$/",
    );
    expect(phpunitFilter([["Unit", cls, "Adds"]])).toBe("/(Tests\\\\Unit\\\\MathTest::Adds( with data set .*)?)$/");
    expect(phpunitFilter([["Unit", cls, "it doubles", 'it doubles with data set "(2)"']])).toBe(
      "/(Tests\\\\Unit\\\\MathTest::it doubles( with data set .*)?)$/",
    );
    expect(phpunitFilter([["Unit", cls]])).toBe("/(Tests\\\\Unit\\\\MathTest::.*)$/");
    expect(phpunitFilter([["/app/phpunit.xml", "Unit"]])).toBe("/(Unit::.*)$/");
  });
});
