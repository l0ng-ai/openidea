/**
 * Running and testing each language's `fixtures/` projects the way the Run tool window does:
 * the backend detects the configurations, the run store starts them (with its test
 * reporting), parses the output into the test tree, and reruns the failed tests.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { commands, type RunConfig } from "@/bindings";
import { call, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { openProject, useProject } from "@/platform/project";
import {
  failedTests,
  loadConfigs,
  onRunExited,
  rerunFailed,
  resetRuns,
  runtime,
  startRun,
  stopSession,
  useRun,
  waitForExit,
} from "@/features/run/store";
import { produceResolved, projectContext } from "@/features/run/contextRun";
import { junitCommandLine } from "@/features/run/junitType";
import { produceDirectory } from "@/features/run/producers";
import { nodeStatus } from "@/features/run/testing/results";
import { connectDesktop } from "./desktop";
import { repoRoot, Server } from "./server";

interface Case {
  fixture: string;
  /** Runs in the project copy first (installs its dependencies). */
  setup?: (root: string) => void;
  /** Environment of the case's server. */
  env?: Record<string, string>;
  /** A configuration that runs to completion printing this, or a server stopped once it prints it. */
  run?: { config: string; prints: string; stop?: boolean };
  tests: {
    config: string | (() => RunConfig);
    /** The configuration with the fixture's intentionally failing test switched on. */
    failing: (config: RunConfig) => RunConfig;
    passed: number;
    failed: string;
    /** The failure's location ends with this file. */
    file: string;
  };
  /** Run on a folder of the project view: how many tests pass. */
  folder?: { path: string; passed: number };
}

const env = (config: RunConfig, vars: Record<string, string>): RunConfig => ({
  ...config,
  env: { ...config.env, ...vars },
});
const args = (config: RunConfig, extra: string[]): RunConfig => ({ ...config, args: [...config.args, ...extra] });

const npmInstall = (root: string) =>
  execFileSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: root, stdio: "ignore" });

const PLAIN_JAVA_LIBRARIES = [
  "org.junit.platform:junit-platform-console-standalone:1.11.4",
  "junit:junit:4.13.2",
  "org.hamcrest:hamcrest-core:1.3",
  "org.testng:testng:7.5.1",
  "com.beust:jcommander:1.78",
];

/** The "All in module" JUnit configuration, as saved from Edit Configurations. */
function allPlainJavaTests(): RunConfig {
  const line = junitCommandLine({ module: ".", testKind: "all" }, useRun.getState().configs);
  const config: RunConfig = {
    id: "junit:all-plain",
    name: "All tests",
    kind: "junit",
    ...line,
    env: {},
    params: { module: ".", testKind: "all" },
    detected: false,
    isTest: true,
    debugAdapter: "java-debug",
  };
  useRun.setState((s) => ({ configs: [...s.configs, config] }));
  return config;
}

const PLAIN_JAVA: Case = {
  fixture: "java-plain",
  setup: (root) => {
    for (const artifact of PLAIN_JAVA_LIBRARIES)
      execFileSync(
        "mvn",
        ["-q", "-B", "dependency:copy", `-Dartifact=${artifact}`, `-DoutputDirectory=${join(root, "lib")}`],
        { cwd: root, stdio: "inherit" },
      );
  },
  tests: {
    config: allPlainJavaTests,
    failing: (c) => ({ ...c, args: ["-DopenideaFail=true", ...c.args] }),
    passed: 5,
    failed: "intentionallyFails",
    file: "CartTest.java",
  },
};

function plainJavaWithAnalyzer(): Case[] {
  const dir = process.env.OPENIDEA_SMOKE_JAVA_ANALYZER;
  return dir ? [{ ...PLAIN_JAVA, env: { PATH: `${dir}${delimiter}${process.env.PATH}` } }] : [];
}

/** Each language's fixtures, run one after the other (the JavaScript test runners' in the TypeScript job). */
const CASES: Record<string, Case | Case[]> = {
  typescript: [
    {
      fixture: "ts-app",
      setup: npmInstall,
      run: { config: "npm:start", prints: "Total: $134.97" },
      tests: {
        config: "npm:test",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 4,
        failed: "intentionally fails (set OPENIDEA_FAIL=1)",
        file: "tests/cart.test.ts",
      },
    },
    {
      fixture: "playwright-app",
      setup: npmInstall,
      tests: {
        config: "npm:test",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 5,
        failed: "intentionally fails (set OPENIDEA_FAIL=1)",
        file: "tests/checkout.spec.ts",
      },
    },
    {
      fixture: "node-test-app",
      tests: {
        config: "npm:test",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 4,
        failed: "intentionally fails (set OPENIDEA_FAIL=1)",
        file: "test/inventory.test.js",
      },
    },
    {
      fixture: "mocha-app",
      setup: npmInstall,
      tests: {
        config: "npm:test",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 4,
        failed: "intentionally fails (set OPENIDEA_FAIL=1)",
        file: "test/pricing.spec.js",
      },
    },
    {
      fixture: "jasmine-app",
      setup: npmInstall,
      tests: {
        config: "npm:test",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 4,
        failed: "intentionally fails (set OPENIDEA_FAIL=1)",
        file: "spec/cartSpec.js",
      },
    },
  ],
  python: [
    {
      fixture: "python-app",
      // A project venv with pytest, as the fixture's README sets it up.
      setup: (root) => {
        execFileSync("python3", ["-m", "venv", ".venv"], { cwd: root, stdio: "ignore" });
        execFileSync(join(root, ".venv", "bin", "pip"), ["install", "-q", "pytest"], { cwd: root, stdio: "ignore" });
      },
      tests: {
        config: "pytest",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        passed: 9,
        failed: "test_intentionally_failing",
        file: "tests/test_models.py",
      },
    },
    {
      // The standard library's unittest, no pytest: `python -m unittest` through the IDE's reporter.
      fixture: "unittest-app",
      tests: {
        config: "unittest",
        failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
        // Three subtests, an expected failure and the other five tests; one skipped.
        passed: 9,
        failed: "test_failing",
        file: "tests/test_stock.py",
      },
    },
  ],
  rust: {
    fixture: "rust-app",
    run: { config: "cargo:run:inventory", prints: "Sold 3 mice, 9 left" },
    tests: {
      config: "cargo:test",
      failing: (c) => args(c, ["--features", "failing-tests"]),
      // `cargo test` stops after the failing unit tests: the integration tests don't run.
      passed: 7,
      failed: "intentionally_failing",
      file: "src/lib.rs",
    },
  },
  go: {
    fixture: "go-app",
    run: { config: "go:run:server", prints: "listening on", stop: true },
    tests: {
      config: "go:test",
      failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
      passed: 3,
      failed: "TestIntentionallyFailing",
      file: "store_test.go",
    },
  },
  java: [
    {
      fixture: "java-app",
      setup: (root) => {
        // The rerun should leave this suite's prior report alone without including its results.
        writeFileSync(
          join(root, "src/test/java/com/example/orders/PassingOrderBookTest.java"),
          `package com.example.orders;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;

class PassingOrderBookTest {
    @Test void startsEmpty() {
        assertEquals(0, new OrderBook().size());
    }
}
`,
        );
        writeFileSync(
          join(root, "src/test/java/com/example/ParentPackageTest.java"),
          `package com.example;

class ParentPackageTest {
    @org.junit.jupiter.api.Test void passes() {}
}
`,
        );
      },
      tests: {
        config: "maven:test",
        failing: (c) => args(c, ["-DopenideaFail=true"]),
        passed: 4,
        failed: "intentionallyFails",
        file: "OrderBookTest.java",
      },
      // The package's own test and those of `com.example.orders`.
      folder: { path: "src/test/java/com/example", passed: 4 },
    },
    // No Maven or Gradle: jdtls builds the project; with java-analyzer installed (CI sets
    // OPENIDEA_SMOKE_JAVA_ANALYZER to its folder) the IDE's Java build does.
    PLAIN_JAVA,
    ...plainJavaWithAnalyzer(),
  ],
  kotlin: {
    fixture: "kotlin-gradle",
    run: { config: "gradle:run", prints: "Lent 'Kotlin in Action' until 2024-01-15" },
    tests: {
      config: "gradle:test",
      failing: (c) => args(c, ["-PopenideaFail"]),
      passed: 3,
      failed: "intentionally failing",
      file: "LibraryTest.kt",
    },
  },
  php: {
    fixture: "php-app",
    setup: (root) =>
      execFileSync("composer", ["install", "--no-interaction", "--no-progress"], { cwd: root, stdio: "ignore" }),
    run: { config: "composer:quote", prints: "Bluebird Electronics: VAT $34.20, clearance fee $5.00" },
    tests: {
      config: "phpunit",
      failing: (c) => env(c, { OPENIDEA_FAIL: "1" }),
      passed: 13,
      failed: "it intentionally fails (set OPENIDEA_FAIL=1)",
      file: "ThresholdCustomsTest.php",
    },
  },
  // The failing run uses the fixture's dedicated `test-failing` step (`zig build` forwards
  // no args to the test binary, so a failing test can't be switched on through the config).
  zig: {
    fixture: "zig-app",
    run: { config: "zig:run", prints: "Total: $134.97" },
    tests: {
      config: "zig:test-failing",
      failing: (c) => c,
      passed: 0,
      failed: "intentionally fails",
      file: "src/failing.zig",
    },
  },
};

let server: Server | null = null;
let disconnect: (() => void) | null = null;
let base = "";

async function close() {
  // As switching projects does: run ids restart with each server.
  resetRuns();
  disconnect?.();
  disconnect = null;
  await server?.close();
  server = null;
  // A language server's own process (jdtls's JVM) can outlive the server's for a moment:
  // deleting its data directory has to wait for it.
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 });
  base = "";
}

afterEach(close);

async function open(c: Pick<Case, "fixture" | "setup" | "env">): Promise<string> {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openidea-smoke-")));
  const root = join(base, c.fixture);
  cpSync(join(repoRoot, "fixtures", c.fixture), root, { recursive: true });
  c.setup?.(root);
  server = await Server.start(join(base, "home"), c.env);
  disconnect = connectDesktop(server);
  const unsubscribe = onIdeEvent("runExited", (e) => onRunExited(e.run, e.code));
  const previous = disconnect;
  disconnect = () => {
    unsubscribe();
    previous();
  };
  await openProject(root);
  const trusted = await commands.projectTrustSet(root, true, false);
  if (trusted.status !== "ok") throw new Error(trusted.error.message);
  useProject.setState({ project: { ...useProject.getState().project!, trusted: true } });
  await loadConfigs();
  return root;
}

function config(id: string): RunConfig {
  const found = useRun.getState().configs.find((c) => c.id === id);
  if (!found)
    throw new Error(
      `no configuration ${id}: ${useRun
        .getState()
        .configs.map((c) => c.id)
        .join(", ")}`,
    );
  return found;
}

/** Runs `config` to its end; returns its session id and output. */
async function runToEnd(config: RunConfig, timeoutMs = 8 * 60_000): Promise<{ id: string; output: string[] }> {
  const output: string[] = [];
  const session = await startRun(config, undefined, undefined, { prepared: true, onLine: (l) => output.push(l) });
  if (!session) throw new Error(`${config.id} didn't start`);
  await waitForExit([session.id], timeoutMs);
  const ended = useRun.getState().sessions.find((s) => s.id === session.id)!;
  expect(ended.status, `${config.id} is still running:\n${output.join("\n")}`).not.toBe("running");
  return { id: session.id, output };
}

async function smoke(c: Case) {
  await open(c);

  if (c.folder) {
    const input = projectContext();
    const produced = produceDirectory({ ...input, path: `${input.root}/${c.folder.path}` });
    const { id, output } = await runToEnd(produced!.config!);
    expect(runtime(id)!.tests!.counts(), output.slice(-80).join("\n")).toMatchObject({
      passed: c.folder.passed,
      failed: 0,
    });
  }

  if (c.run) {
    const output: string[] = [];
    const session = await startRun(config(c.run.config), undefined, undefined, {
      prepared: true,
      onLine: (l) => output.push(l),
    });
    expect(session, "the run starts").toBeTruthy();
    await expect.poll(() => output.join("\n"), { timeout: 5 * 60_000 }).toContain(c.run.prints);
    if (c.run.stop) await stopSession(session!.id);
    await waitForExit([session!.id], 60_000);
    const ended = useRun.getState().sessions.find((s) => s.id === session!.id)!;
    expect(ended.status, output.join("\n")).toBe("finished");
    if (!c.run.stop) expect(ended.exitCode, output.join("\n")).toBe(0);
  }

  // Tests, with the intentionally failing one switched on: one failure, located, the rest passed.
  // Switched on in the saved configuration, as reruns launch the configuration as it is saved now.
  const configured = typeof c.tests.config === "string" ? config(c.tests.config) : c.tests.config();
  const failing = c.tests.failing(configured);
  useRun.setState((s) => ({ configs: s.configs.map((x) => (x.id === failing.id ? failing : x)) }));
  const { id, output } = await runToEnd(failing);
  const tests = runtime(id)!.tests!;
  const log = `\n--- output ---\n${output.slice(-80).join("\n")}`;
  expect(tests.counts(), log).toMatchObject({ passed: c.tests.passed, failed: 1 });
  const failure = tests.firstFailure()!;
  expect(failure.name, log).toBe(c.tests.failed);
  expect(failure.location?.path ?? "", `${JSON.stringify(failure.location)}${log}`).toMatch(
    new RegExp(`${c.tests.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
  );
  expect(failure.output.join("\n"), "the failure's message is kept").not.toBe("");
  expect(failedTests(id)).toHaveLength(1);

  // Rerun Failed Tests runs that one test only.
  const before = useRun.getState().sessions.find((s) => s.id === id)!.startedAt;
  expect(await rerunFailed(id), "Rerun Failed Tests is offered").toBe(true);
  const ended = () => {
    const s = useRun.getState().sessions.find((s) => s.id === id)!;
    return s.startedAt > before && s.endedAt !== null && s.endedAt >= s.startedAt;
  };
  await expect.poll(ended, { timeout: 8 * 60_000 }).toBe(true);
  const rerun = runtime(id)!;
  const again = rerun.tests!;
  const rerunOutput = again.roots.map((r) => `${r.name}: ${nodeStatus(r)}`);
  rerunOutput.push("--- output ---", ...rerun.console.text().split("\n").slice(-80));
  expect(again.counts(), rerunOutput.join("\n")).toMatchObject({ passed: 0, failed: 1 });
  expect(again.firstFailure()?.name).toBe(c.tests.failed);
}

for (const [language, cases] of Object.entries(CASES)) {
  test(language, async () => {
    for (const [i, c] of [cases].flat().entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the previous case's server and run state must be torn down before the next starts.
      if (i > 0) await close();
      // oxlint-disable-next-line no-await-in-loop -- cases share the global server, project and run store, so they run one at a time.
      await smoke(c);
    }
  });
}

test("rust declared Cargo example", async () => {
  await open({ fixture: "rust-cargo-targets" });
  const input = projectContext();
  const path = `${input.root}/examples/aa/bb.rs`;
  const cancelled = nextRequestId();
  await commands.cancelRequest(cancelled);
  expect(await commands.runCargoTargets(path, cancelled)).toMatchObject({
    status: "error",
    error: { kind: "cancelled" },
  });
  const content = await call(commands.fsReadText(path));
  const produced = await produceResolved({ ...input, path, content, line: 0 });
  expect(produced?.config?.args).toEqual(["run", "--package", "cargo-targets", "--example", "bb"]);
  const { id, output } = await runToEnd(produced!.config!);
  expect(output.join("\n")).toContain("declared example");
  expect(useRun.getState().sessions.find((s) => s.id === id)?.exitCode).toBe(0);
});

test("rust Cargo targets declared across content roots", async () => {
  const root = await open({
    fixture: "rust-cargo-targets",
    setup: (root) => {
      const linked = join(root, "../linked");
      mkdirSync(join(root, "a", "src"), { recursive: true });
      mkdirSync(join(linked, "src"), { recursive: true });
      writeFileSync(
        join(root, "a", "Cargo.toml"),
        `[package]
name = "a"
version = "0.1.0"
[workspace]
[[example]]
name = "shared"
path = "../../linked/src/main.rs"
`,
      );
      writeFileSync(join(root, "a", "src/main.rs"), "fn main() {}");
      writeFileSync(join(linked, "Cargo.toml"), '[package]\nname = "b"\nversion = "0.1.0"\n');
      writeFileSync(join(linked, "src/main.rs"), "fn main() {}");
    },
  });
  const linked = join(root, "../linked");
  await call(commands.projectTrustSet(linked, true, false));
  await call(commands.workspaceAttach(linked));
  const result = await call(commands.runCargoTargets(join(linked, "src/main.rs"), nextRequestId()));
  expect(result?.complete).toBe(true);
  expect(result?.targets.map(({ packageName, name, kind }) => [packageName, name, kind])).toEqual([
    ["b", "b", "bin"],
    ["a", "shared", "example"],
  ]);
});

// CI selects a language's cases by its id, so the name is exactly that.
test("scala", async () => {
  const root = await open({ fixture: "scala" });
  // The build's test configuration is discovered like any project's…
  expect(useRun.getState().configs.find((c) => c.id === "sbt:test")?.isTest, "sbt test is discovered").toBe(true);
  // …and the suite's own run is the production the gutter and Run menu offer: one scoped sbt
  // command naming the suite's class.
  const path = `${root}/src/test/scala/com/example/library/LibrarySuite.scala`;
  const content = await call(commands.fsReadText(path));
  const produced = await produceResolved({ ...projectContext(), path, content, line: 4 });
  expect(produced?.config?.args).toEqual(["testOnly com.example.library.LibrarySuite"]);
  // Running it through the store parses MUnit's output into the test tree.
  const { id, output } = await runToEnd(produced!.config!);
  const tests = runtime(id)!.tests!;
  const log = `\n--- output ---\n${output.slice(-80).join("\n")}`;
  expect(
    tests.roots.map((r) => r.name),
    log,
  ).toEqual(["com.example.library.LibrarySuite"]);
  expect(nodeStatus(tests.roots[0]!), log).toBe("passed");
  // The suite's three tests all passed. MUnit names passing tests only in debug log mode, so
  // the tree's counts come from the run's own summaries.
  expect(tests.counts(), log).toMatchObject({ passed: 3, failed: 0 });
});
