import { describe, expect, it, vi, afterEach } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { nodeStatus, TestResults, type TestNode } from "./results";
import type { TestStatus } from "./types";
import { useBuildModel } from "@/platform/buildModel";
import { phpunitParser } from "./phpunit";
import {
  failedTestPaths,
  leafTestPaths,
  rerunFailedConfig,
  rerunFailedConfigs,
  testsConfig,
  testsConfigs,
} from "./rerun";

import { providePluginTestSelector } from "@/workbench/contributions";

const cfg = (kind: string, command: string, args: string[]): RunConfig => ({
  id: `${kind}:test`,
  name: `${kind} test`,
  kind,
  command,
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
});

describe("failedTestPaths", () => {
  it("collects failed leaves and failed suites without failed children", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["a.test.ts", "adds"], status: "passed" },
      { type: "result", path: ["a.test.ts", "subs"], status: "failed" },
      { type: "result", path: ["b.test.ts"], status: "failed" },
      { type: "result", path: ["b.test.ts", "ok"], status: "passed" },
    ]);
    expect(failedTestPaths(r)).toEqual([["a.test.ts", "subs"], ["b.test.ts"]]);
  });

  it("keeps tree order through nested suites and reports failed suites only without failed children", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["pkg"], status: "failed" },
      { type: "result", path: ["pkg", "A", "passes"], status: "passed" },
      { type: "result", path: ["pkg", "A", "fails"], status: "failed" },
      { type: "result", path: ["pkg", "B", "one"], status: "failed" },
      { type: "result", path: ["pkg", "B", "two"], status: "passed" },
      { type: "result", path: ["pkg", "B", "three"], status: "failed" },
      { type: "result", path: ["pkg", "C"], status: "failed" },
      { type: "result", path: ["other"], status: "failed" },
    ]);
    expect(failedTestPaths(r)).toEqual([
      ["pkg", "A", "fails"],
      ["pkg", "B", "one"],
      ["pkg", "B", "three"],
      ["pkg", "C"],
      ["other"],
    ]);
  });

  it("memoises per call: repeated calls agree and later changes are reflected", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["suite", "a"], status: "failed" },
      { type: "result", path: ["suite", "b"], status: "passed" },
    ]);
    const first = failedTestPaths(r);
    expect(first).toEqual([["suite", "a"]]);
    expect(failedTestPaths(r)).toEqual([["suite", "a"]]);
    expect(failedTestPaths(r)).not.toBe(first);
    r.apply([{ type: "result", path: ["suite", "b"], status: "failed" }]);
    expect(failedTestPaths(r)).toEqual([
      ["suite", "a"],
      ["suite", "b"],
    ]);
  });

  it("caches statuses and nulls in a shared nodeStatus memo", () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["suite", "a"], status: "passed" },
      { type: "result", path: ["suite", "b"], status: "failed" },
    ]);
    const memo = new Map<TestNode, TestStatus | null>();
    const suite = r.get("suite")!;
    const leafA = r.get(["suite", "a"].join("\u0000"))!;
    expect(nodeStatus(suite, memo)).toBe("failed");
    expect(memo.get(suite)).toBe("failed");
    expect(nodeStatus(leafA, memo)).toBe("passed");
    expect(memo.get(leafA)).toBe("passed");

    // A memoised `null` is a hit, not a miss: the memo answers without looking at the node again.
    const empty = r.node(["empty"]);
    expect(nodeStatus(empty, memo)).toBeNull();
    expect(memo.has(empty)).toBe(true);
    expect(memo.get(empty)).toBeNull();
    empty.own = "passed";
    expect(nodeStatus(empty, memo)).toBeNull();
    expect(nodeStatus(empty)).toBe("passed");
  });
});

describe("tests selected in the test tree", () => {
  it("reruns the PHPUnit class when setUpBeforeClass fails alongside a failed method", async () => {
    const parser = phpunitParser();
    const results = new TestResults();
    for (const message of [
      "testSuiteStarted name='SetupTest'",
      "testStarted name='SetupTest'",
      "testFailed name='SetupTest' message='RuntimeException: Inventory unavailable'",
      "testFinished name='SetupTest'",
      "testSuiteFinished name='SetupTest'",
      "testSuiteStarted name='OrderTest'",
      "testStarted name='Adds'",
      "testFailed name='Adds'",
      "testFinished name='Adds'",
    ]) {
      results.apply(parser.feed(`##teamcity[${message}]`));
    }
    const failed = await rerunFailedConfig(cfg("phpunit", "vendor/bin/phpunit", []), failedTestPaths(results));
    expect(failed?.args).toEqual(["--filter", "/(SetupTest::.*|OrderTest::Adds( with data set .*)?)$/"]);
  });

  it("reruns uppercase PHPUnit methods under a class with and without a data provider", async () => {
    const parser = phpunitParser();
    const results = new TestResults();
    for (const message of [
      "testSuiteStarted name='Unit'",
      "testSuiteStarted name='OrderTest'",
      "testStarted name='Adds'",
      "testFinished name='Adds'",
      "testSuiteStarted name='OrderTest::Subtracts'",
      "testStarted name='Subtracts with data set #0'",
      "testFailed name='Subtracts with data set #0'",
      "testFinished name='Subtracts with data set #0'",
    ]) {
      results.apply(parser.feed(`##teamcity[${message}]`));
    }
    const base = cfg("phpunit", "vendor/bin/phpunit", []);
    const [suite] = await testsConfigs(base, leafTestPaths(results.roots), "Unit");
    expect(suite?.args).toEqual([
      "--filter",
      "/(OrderTest::Adds( with data set .*)?|OrderTest::Subtracts( with data set .*)?)$/",
    ]);
    const failed = await rerunFailedConfig(base, failedTestPaths(results));
    expect(failed?.args).toEqual(["--filter", "/(OrderTest::Subtracts( with data set .*)?)$/"]);
  });

  it("expands suites to their tests; a suite without reported tests stands for itself", async () => {
    const r = new TestResults();
    r.apply([
      { type: "result", path: ["com.acme.ATest", "one()"], status: "passed" },
      { type: "result", path: ["com.acme.ATest", "two()"], status: "failed" },
      { type: "result", path: ["com.acme.BTest"], status: "passed" },
    ]);
    const nodes = [
      r.get("com.acme.ATest")!,
      r.get(["com.acme.ATest", "one()"].join("\u0000"))!,
      r.get("com.acme.BTest")!,
    ];
    expect(leafTestPaths(nodes)).toEqual([
      ["com.acme.ATest", "one()"],
      ["com.acme.ATest", "two()"],
      ["com.acme.BTest"],
    ]);
    const c = (await testsConfig(cfg("gradle", "./gradlew", ["test"]), leafTestPaths(nodes), "3 tests"))!;
    expect(c.name).toBe("3 tests");
    expect(c.args).toEqual([
      "test",
      "--tests",
      "com.acme.ATest.one",
      "--tests",
      "com.acme.ATest.two",
      "--tests",
      "com.acme.BTest",
    ]);
  });
});

describe("rerunFailedConfig", () => {
  it("cargo: exact names after --", async () => {
    const c = (await rerunFailedConfig(cfg("cargo", "cargo", ["test", "--workspace"]), [
      ["src/lib.rs", "tests", "adds"],
      ["tests/it.rs", "smoke"],
      ["Doc-tests app", "src/lib.rs - foo (line 3)"],
    ]))!;
    expect(c.args).toEqual(["test", "--workspace", "--", "tests::adds", "smoke", "--exact"]);
    expect(c.name).toBe("Failed: cargo test");
  });

  it("cargo: replaces the names of an existing -- section, keeping its options", async () => {
    const c = (await rerunFailedConfig(cfg("cargo", "cargo", ["test", "--", "--nocapture", "--exact", "old"]), [
      ["src/lib.rs", "a"],
    ]))!;
    expect(c.args).toEqual(["test", "--", "--nocapture", "a", "--exact"]);
  });

  it.each([
    ["npm", ["--"]],
    ["pnpm", []],
    ["/opt/bin/pnpm", []],
    ["C:\\tools\\pnpm.CMD", []],
    ["yarn", ["--"]],
    ["bun", ["--"]],
    ["npx", []],
  ])("jest/vitest via %s: files + -t pattern", async (command, separator) => {
    const c = (await rerunFailedConfig(cfg("npm", command, ["run", "test"]), [
      ["src/a.test.ts", "math", "adds (1+1)"],
      ["src/b.test.ts"],
    ]))!;
    expect(c.args).toEqual([
      "run",
      "test",
      ...separator,
      "src/a.test.ts",
      "src/b.test.ts",
      "-t",
      "^(?:math (?:[>\\u203a] )?adds \\(1\\+1\\))$",
    ]);
  });

  it.each([
    ["run", "test", "-t", "old"],
    ["run", "test", "--", "--testNamePattern=old"],
  ])("replaces an existing pnpm test filter in %j", async (...args) => {
    const c = (await rerunFailedConfig(cfg("npm", "pnpm", args), [["src/a.test.ts", "new"]]))!;
    expect(c.args).toEqual(["run", "test", ...(args.includes("--") ? ["--"] : []), "src/a.test.ts", "-t", "^(?:new)$"]);
  });

  it("pytest: node ids replace explicit paths", async () => {
    const c = (await rerunFailedConfig(cfg("pytest", ".venv/bin/pytest", ["-q", "tests/", "-k", "slow"]), [
      ["tests/test_x.py", "TestC", "test_y", "[1]"],
      ["tests/test_z.py", "test_a"],
    ]))!;
    expect(c.args).toEqual(["-q", "tests/test_x.py::TestC::test_y[1]", "tests/test_z.py::test_a"]);
  });

  it("pytest: rerunning a case replaces suite paths without dropping option values", async () => {
    const options = ["--ignore", "tests", "--log-file", "out.py", "--rootdir=tests", "-v"];
    const base = cfg("pytest", "python", ["-m", "pytest", "integration", ...options, "test_old.py::test_old"]);
    const c = await rerunFailedConfig(base, [["test_new.py", "test_new", "[two]"]]);
    expect(c?.args).toEqual(["-m", "pytest", ...options, "test_new.py::test_new[two]"]);
  });

  it("pytest: a parametrized test reruns all of its cases, a case only itself", async () => {
    const c = (await rerunFailedConfig(cfg("pytest", "pytest", []), [
      ["tests/test_x.py", "test_div"],
      ["tests/test_x.py", "test_div", "[a::b.c]"],
    ]))!;
    expect(c.args).toEqual(["tests/test_x.py::test_div", "tests/test_x.py::test_div[a::b.c]"]);
  });

  it("django: dotted labels in place of the run's target, options kept", async () => {
    const c = (await rerunFailedConfig(
      cfg("django-test", ".venv/bin/python", ["manage.py", "test", "polls", "--keepdb", "-v", "2"]),
      [["polls.tests", "QuestionTests", "test_a"], ["polls.tests", "BrokenSetupTests"], ["broken.tests"]],
    ))!;
    expect(c.args).toEqual([
      "manage.py",
      "test",
      "polls.tests.QuestionTests.test_a",
      "polls.tests.BrokenSetupTests",
      "broken.tests",
      "--keepdb",
      "-v",
      "2",
    ]);
    // A configuration made in the form keeps its Target field in step.
    const form = {
      ...cfg("django-test", "uv", ["run", "python", "manage.py", "test", "polls"]),
      params: { command: "uv", runnerArgs: "run python", target: "polls", settings: "", options: "" },
    };
    expect(await rerunFailedConfig(form, [["polls.tests", "QuestionTests", "test_a"]])).toMatchObject({
      args: ["run", "python", "manage.py", "test", "polls.tests.QuestionTests.test_a"],
      params: { target: "polls.tests.QuestionTests.test_a" },
    });
  });

  it("go: keeps full subtest paths separate for each package", async () => {
    const configs = await rerunFailedConfigs(cfg("go", "go", ["test", "-v", "./..."]), [
      ["example.com/m/pkg", "TestAdd"],
      ["example.com/m/pkg", "TestSub", "case_1"],
      ["example.com/m/other", "TestX"],
    ]);
    expect(configs.map((config) => config.args)).toEqual([
      ["test", "-v", "-run", "^TestAdd$|^TestSub$/^case_1$", "example.com/m/pkg"],
      ["test", "-v", "-run", "^TestX$", "example.com/m/other"],
    ]);
    expect(new Set(configs.map((config) => config.id)).size).toBe(2);
  });

  it("swift: a --filter per failed test, replacing the run's own", async () => {
    expect(
      (await rerunFailedConfig(cfg("swift", "swift", ["test", "--filter", "Old"]), [
        ["TallyTests", "TallyXCTests", "testDeliberatelyFails"],
        ["TallyTests", "TallySuite", "deliberatelyFails()"],
      ]))!.args,
    ).toEqual([
      "test",
      "--filter",
      String.raw`\bTallyTests[./]TallyXCTests[./]testDeliberatelyFails\b`,
      "--filter",
      String.raw`\bTallyTests[./]TallySuite[./]deliberatelyFails\b`,
    ]);
  });

  it("zig: --test-filter per failed test, straight for `zig test` and via the module root for `zig build`", async () => {
    expect(
      (await rerunFailedConfig(cfg("zig", "zig", ["test", "src/calc.zig"]), [
        ["calc", "adds"],
        ["calc", "subs"],
      ]))!.args,
    ).toEqual(["test", "src/calc.zig", "--test-filter", "adds", "--test-filter", "subs"]);
    // Existing filters are replaced, not stacked.
    expect(
      (await rerunFailedConfig(cfg("zig", "zig", ["test", "src/calc.zig", "--test-filter", "adds"]), [
        ["calc", "subs"],
      ]))!.args,
    ).toEqual(["test", "src/calc.zig", "--test-filter", "subs"]);
    // `zig build` forwards no args to the test binary: rerun goes through the module root
    // the detection recorded.
    expect(
      (await rerunFailedConfig({ ...cfg("zig", "zig", ["build", "test"]), params: { testRoot: "src/tally.zig" } }, [
        ["tally", "subs"],
      ]))!.args,
    ).toEqual(["test", "src/tally.zig", "--test-filter", "subs"]);
    // Without a recorded root a build-based run can't narrow.
    expect(await rerunFailedConfig(cfg("zig", "zig", ["build", "test"]), [["tally", "subs"]])).toBeNull();
  });

  it("gradle: reruns and tree selections of a subproject's run keep its test task", async () => {
    const run = cfg("gradle", "./gradlew", [":services:api:test", "--tests", "com.a.FooTest"]);
    expect((await rerunFailedConfig(run, [["com.a.FooTest", "bar()"]]))!.args).toEqual([
      ":services:api:test",
      "--tests",
      "com.a.FooTest.bar",
    ]);
    const [selected] = await testsConfigs(run, [["com.a.FooTest", "baz"]], "FooTest.baz");
    expect(selected!.args).toEqual([":services:api:test", "--tests", "com.a.FooTest.baz"]);
  });

  it("gradle and maven filters", async () => {
    expect((await rerunFailedConfig(cfg("gradle", "./gradlew", ["test"]), [["com.a.FooTest", "bar()"]]))!.args).toEqual(
      ["test", "--tests", "com.a.FooTest.bar"],
    );
    expect(
      (await rerunFailedConfig(cfg("maven", "mvn", ["test"]), [
        ["com.a.FooTest", "bar"],
        ["com.a.FooTest", "baz"],
        ["com.a.BarTest"],
      ]))!.args,
    ).toEqual([
      "test",
      "-Dtest=com.a.FooTest#bar+baz,com.a.BarTest",
      "-Dsurefire.failIfNoSpecifiedTests=false",
      "-DskipTests=false",
      "-Dmaven.test.skip=false",
    ]);
  });

  it("gradle: puts the filters after the run's last test task, or adds test to a build or check run", async () => {
    useBuildModel.setState({
      model: {
        gradle: [{ projects: [{ path: ":api", testTasks: [{ name: "unitTests", sourceFolders: [] }] }] }],
      } as never,
    });
    const rerun = async (...args: string[]) =>
      (await rerunFailedConfig(cfg("gradle", "./gradlew", args), [["com.a.FooTest", "bar()"]]))!.args;
    try {
      expect(await rerun("checkstyleMain", ":api:unitTests", "jar", "--tests", "Old")).toEqual([
        "checkstyleMain",
        ":api:unitTests",
        "--tests",
        "com.a.FooTest.bar",
        "jar",
      ]);
      expect(await rerun("clean", "build")).toEqual(["clean", "build", "test", "--tests", "com.a.FooTest.bar"]);
      expect(await rerun("build", "-x", "unitTests")).toEqual([
        "build",
        "-x",
        "unitTests",
        "test",
        "--tests",
        "com.a.FooTest.bar",
      ]);
    } finally {
      useBuildModel.setState({ model: null });
    }
  });

  it("jvm: a failed invocation of a parameterized test reruns its method", async () => {
    expect(
      (await rerunFailedConfig(cfg("gradle", "./gradlew", ["test"]), [
        ["com.a.FooTest", "add", "[2] b"],
        ["com.a.FooTest", "add", "[3] c"],
      ]))!.args,
    ).toEqual(["test", "--tests", "com.a.FooTest.add"]);
  });

  it("jvm: reruns a Kotlin or Spock test named with parentheses by its whole name", async () => {
    const paths = [
      ["a.ParserTest", "parse (empty input)"],
      ["a.ParserTest", "add(int, int)"],
      ["a.ParserTest", "check", "[1] a (b)"],
    ];
    expect((await rerunFailedConfig(cfg("gradle", "./gradlew", ["test"]), paths))!.args).toEqual([
      "test",
      "--tests",
      "a.ParserTest.parse (empty input)",
      "--tests",
      "a.ParserTest.add",
      "--tests",
      "a.ParserTest.check",
    ]);
    expect((await rerunFailedConfig(cfg("maven", "mvn", ["test"]), paths))!.args.slice(0, 2)).toEqual([
      "test",
      "-Dtest=a.ParserTest#parse (empty input)+add+check",
    ]);
    const runner = cfg("application", "java", ["-ea", "-cp", "${testClasspath}", "ai.openidea.junit.Runner", "a.X"]);
    expect((await rerunFailedConfig(runner, paths))!.args.slice(4)).toEqual([
      "a.ParserTest#parse (empty input)",
      "a.ParserTest#add",
      "a.ParserTest#check",
    ]);
  });

  it("maven: a rerun replaces the previous selection and lets modules without the tests pass", async () => {
    const narrowed = cfg("maven", "./mvnw", [
      "test",
      "-Dtest=Old",
      "-Dsurefire.failIfNoSpecifiedTests=false",
      "-DskipTests=false",
      "-Dmaven.test.skip=false",
    ]);
    expect((await rerunFailedConfig(narrowed, [["com.a.FooTest", "bar"]]))!.args).toEqual([
      "test",
      "-Dtest=com.a.FooTest#bar",
      "-Dsurefire.failIfNoSpecifiedTests=false",
      "-DskipTests=false",
      "-Dmaven.test.skip=false",
    ]);
    const [selected] = await testsConfigs(cfg("maven", "mvn", ["test"]), [["com.a.FooTest", "baz"]], "FooTest.baz");
    expect(selected!.args).toEqual([
      "test",
      "-Dtest=com.a.FooTest#baz",
      "-Dsurefire.failIfNoSpecifiedTests=false",
      "-DskipTests=false",
      "-Dmaven.test.skip=false",
    ]);
  });

  it("zig: --test-filter per failed test for `zig test`, null for build-based runs", async () => {
    expect(
      (await rerunFailedConfig(cfg("zig", "zig", ["test", "src/calc.zig"]), [
        ["calc", "adds"],
        ["calc", "subs"],
      ]))!.args,
    ).toEqual(["test", "src/calc.zig", "--test-filter", "adds", "--test-filter", "subs"]);
    // Existing filters are replaced, not stacked.
    expect(
      (await rerunFailedConfig(cfg("zig", "zig", ["test", "src/calc.zig", "--test-filter", "adds"]), [
        ["calc", "subs"],
      ]))!.args,
    ).toEqual(["test", "src/calc.zig", "--test-filter", "subs"]);
    // `zig build` forwards no args to the test binary, so a build-based run can't narrow.
    expect(await rerunFailedConfig(cfg("zig", "zig", ["build", "test"]), [["tally", "subs"]])).toBeNull();
  });

  it("returns null when nothing failed or the framework is unknown", async () => {
    expect(await rerunFailedConfig(cfg("cargo", "cargo", ["test"]), [])).toBeNull();
    expect(await rerunFailedConfig(cfg("make", "make", ["test"]), [["x"]])).toBeNull();
  });
});

describe("withTestReporting", () => {
  it("asks pytest for one line per test unless a verbosity was chosen", async () => {
    const { withTestReporting } = await import("./index");
    expect(withTestReporting(cfg("pytest", "python3", ["-m", "pytest", "t.py"])).args).toEqual([
      "-m",
      "pytest",
      "t.py",
      "-v",
    ]);
    expect(withTestReporting(cfg("pytest", "uv", ["run", "pytest"])).args).toEqual(["run", "pytest", "-v"]);
    expect(withTestReporting(cfg("pytest", ".venv/bin/pytest", ["-q"])).args).toEqual(["-q"]);
    expect(withTestReporting(cfg("pytest", "pytest", ["-vv"])).args).toEqual(["-vv"]);
    // Django prints one line per test from verbosity 2.
    expect(withTestReporting(cfg("django-test", "python3", ["manage.py", "test", "--keepdb"])).args).toEqual([
      "manage.py",
      "test",
      "--keepdb",
      "-v",
      "2",
    ]);
    expect(withTestReporting(cfg("django-test", "python3", ["manage.py", "test", "-v", "3"])).args).toEqual([
      "manage.py",
      "test",
      "-v",
      "3",
    ]);
    expect(withTestReporting(cfg("shell", "python3", ["manage.py", "test", "--verbosity=0"])).args).toEqual([
      "manage.py",
      "test",
      "--verbosity=0",
    ]);
    // A plain script run (no pytest) and other frameworks are left alone.
    expect(withTestReporting(cfg("python", "python3", ["main.py"])).args).toEqual(["main.py"]);
    expect(withTestReporting(cfg("cargo", "cargo", ["test"])).args).toEqual(["test"]);
  });
});

describe("Go rerun argument boundaries", () => {
  it.each(["-artifacts", "-test.v", "-test.short", "-test.benchmem", "-test.failfast", "-test.fullpath"])(
    "does not retain package targets after the boolean flag %s",
    async (flag) => {
      const config = cfg("go", "go", ["test", flag, "./..."]);
      const rerun = (await rerunFailedConfig(config, [["example.com/selected", "TestOnly"]]))!;
      expect(rerun.args).toEqual(["test", flag, "-run", "^TestOnly$", "example.com/selected"]);
    },
  );

  it.each([
    [["--race"], ["--race"]],
    [["--test.short"], ["--test.short"]],
    [
      ["--tags", "demo"],
      ["--tags", "demo"],
    ],
    [["--count=1"], ["--count=1"]],
    [["--run", "Old"], []],
    [["--test.run=Old", "--skip", "New", "--benchmem"], ["--benchmem"]],
  ])("reads the two-dash flags %j like their one-dash forms", async (flags, kept) => {
    const config = cfg("go", "go", ["test", ...flags, "./..."]);
    const rerun = (await rerunFailedConfig(config, [["example.com/selected", "TestOnly"]]))!;
    expect(rerun.args).toEqual(["test", ...kept, "-run", "^TestOnly$", "example.com/selected"]);
  });

  it("ends the tool flags at --args and clears two-dash selectors after it", async () => {
    const config = cfg("go", "go", ["test", ".", "--args", "--test.run", "Old", "--run", "own", "data"]);
    const rerun = (await rerunFailedConfig(config, [["example.com/selected", "TestOnly"]]))!;
    expect(rerun.args).toEqual([
      "test",
      "-run",
      "^TestOnly$",
      "example.com/selected",
      "--args",
      "--run",
      "own",
      "data",
    ]);
  });

  it("replaces import-path targets without losing flag values or binary arguments", async () => {
    const config = cfg("go", "go", ["test", "-tags", "demo", "-run", "old", "example.com/old", "-args", "-test.short"]);
    const rerun = (await rerunFailedConfig(config, [["example.com/new", "TestChild", "case"]]))!;
    expect(rerun.args).toEqual([
      "test",
      "-tags",
      "demo",
      "-run",
      "^TestChild$/^case$",
      "example.com/new",
      "-args",
      "-test.short",
    ]);
  });
  it.each(["command-line-arguments", "example.com/app"])(
    "retains file-scoped preparation for %s",
    async (packageName) => {
      const config = {
        ...cfg("go", "go", ["test", "main_test.go"]),
        params: { goKind: "test", scope: "file", target: "main_test.go", module: "app", pattern: "", useTags: "true" },
      };
      const rerun = (await rerunFailedConfig(config, [[packageName, "TestFail"]]))!;
      expect(rerun.params).toMatchObject({
        goKind: "test",
        scope: "file",
        target: "main_test.go",
        pattern: "^TestFail$",
      });
      expect(rerun.args).toEqual(["test", "-run", "^TestFail$", "main_test.go"]);
    },
  );
});

describe("exact Go test and benchmark selections", () => {
  it("keeps benchmark selectors and removes stale selectors from binary arguments", async () => {
    const base = cfg("go", "go", [
      "test",
      "-tags=demo",
      "-run=Old",
      "-bench",
      "Old",
      "./...",
      "-args",
      "-test.run",
      "Old",
      "-test.bench=Old",
      "-test.skip=New",
      "-custom",
      "keep",
    ]);
    const [config] = await testsConfigs(base, [["example.com/p", "BenchmarkNew", "case"]], "selected");
    expect(config!.args).toEqual([
      "test",
      "-tags=demo",
      "-run",
      "^$",
      "-bench",
      "^BenchmarkNew$/^case$",
      "example.com/p",
      "-args",
      "-custom",
      "keep",
    ]);
  });

  it("keeps independent alternatives for tests of different depths", async () => {
    const [config] = await testsConfigs(
      cfg("go", "go", ["test", "."]),
      [
        ["p", "TestA", "one"],
        ["p", "TestB", "two", "leaf.with.dot"],
        ["p", "BenchmarkC"],
      ],
      "selected",
    );
    expect(config!.args).toEqual([
      "test",
      "-run",
      "^TestA$/^one$|^TestB$/^two$/^leaf\\.with\\.dot$",
      "-bench",
      "^BenchmarkC$",
      "p",
    ]);
  });

  it("keeps typed file benchmark flags and clears overridden binary selectors", async () => {
    const base = {
      ...cfg("go", "go", ["test", "chosen_test.go", "-args", "-test.run=Old", "-custom", "keep"]),
      params: {
        goKind: "test",
        scope: "file",
        target: "chosen_test.go",
        module: "app",
        programArgs: "-test.run=Old -custom keep",
      },
    };
    const [config] = await testsConfigs(base, [["example.com/p", "BenchmarkNew"]], "selected");
    expect(config!.params).toMatchObject({
      target: "chosen_test.go",
      pattern: "^$",
      toolArgs: "-bench '^BenchmarkNew$'",
      programArgs: "-custom keep",
    });
    expect(config!.args).toContain("chosen_test.go");
  });

  it("reruns an entire failed package with its original runner options", async () => {
    const base = cfg("go", "go", ["test", "-race", "-bench", ".", "./..."]);
    const [config] = await testsConfigs(base, [["example.com/p"]], "selected");
    expect(config!.args).toEqual(["test", "-race", "-bench", ".", "example.com/p"]);
  });
});

it("keeps inherited Go build tags enabled when deriving a typed package rerun", async () => {
  const config = {
    ...cfg("go", "go", ["test", "./..."]),
    params: { goKind: "test", scope: "package", target: "./..." },
  };
  expect((await rerunFailedConfig(config, [["example.com/p", "TestChosen"]]))!.params?.useTags).toBe("true");
});

describe("plugin test selection", () => {
  let dispose = () => {};
  afterEach(() => dispose());
  const pluginConfig = (): RunConfig => ({
    ...cfg("plugin", "runner", ["test", "--old-filter"]),
    id: "plugin:example:tests",
    params: { framework: "plugin" },
    env: { EXAMPLE: "yes" },
    cwd: "/project",
    target: "plugin:example:container",
  });

  it("passes the owning config and exact failed name paths, replacing argv and preserving launch settings", async () => {
    const select = vi.fn().mockResolvedValue(["test", "--only", "suite::fails"]);
    dispose = providePluginTestSelector(select);
    const base = pluginConfig();
    const results = new TestResults();
    results.apply([
      { type: "result", path: ["suite", "fails"], status: "failed" },
      { type: "result", path: ["suite", "passes"], status: "passed" },
    ]);
    const configs = await rerunFailedConfigs(base, failedTestPaths(results));
    expect(select).toHaveBeenCalledExactlyOnceWith(base.id, [["suite", "fails"]]);
    expect(configs).toEqual([{ ...base, name: "Failed: plugin test", args: ["test", "--only", "suite::fails"] }]);
    expect(configs[0]!.env).not.toBe(base.env);
    expect(base.args).toEqual(["test", "--old-filter"]);
  });

  it("uses the same selection for test-tree suites and accepts empty replacement argv", async () => {
    const select = vi.fn().mockResolvedValue([]);
    dispose = providePluginTestSelector(select);
    const base = pluginConfig();
    const paths = [
      ["suite", "one"],
      ["suite", "two"],
    ];
    expect(await testsConfig(base, paths, "suite")).toEqual({ ...base, args: [], name: "suite" });
    expect(await testsConfigs(base, paths, "suite")).toHaveLength(1);
    expect(select).toHaveBeenCalledWith(base.id, paths);
  });

  it("returns unsupported for no provider, none, errors and empty selection", async () => {
    const base = pluginConfig();
    expect(await testsConfig(base, [["test"]], "selected")).toBeNull();
    const select = vi.fn().mockResolvedValue(null);
    dispose = providePluginTestSelector(select);
    expect(await rerunFailedConfigs(base, [["test"]])).toEqual([]);
    select.mockRejectedValue(new Error("timeout"));
    expect(await testsConfigs(base, [["test"]], "selected")).toEqual([]);
    select.mockClear();
    expect(testsConfigs(base, [], "selected")).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });

  it("keeps built-in selection synchronous without calling plugins", () => {
    const select = vi.fn();
    dispose = providePluginTestSelector(select);
    const base = cfg("cargo", "cargo", ["test"]);
    expect(testsConfig(base, [["src/lib.rs", "test"]], "test")).not.toBeInstanceOf(Promise);
    expect(rerunFailedConfigs(base, [["src/lib.rs", "test"]])).not.toBeInstanceOf(Promise);
    expect(select).not.toHaveBeenCalled();
  });
});
