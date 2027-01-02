import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { parseAll, TestResults, cargoParser } from "./index";
import { failedTestPaths, rerunFailedConfigs } from "./rerun";
import { clearTestStates, recordTestStates, testState } from "./states";

const cfg = (args: string[]): RunConfig => ({
  id: "cargo:test",
  name: "cargo test",
  kind: "cargo",
  command: "cargo",
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
});
const results = (text: string) => {
  const r = new TestResults();
  r.apply(parseAll(cargoParser(), text));
  return r;
};
const at = (r: TestResults, ...path: string[]) => r.get(path.join("\u0000"));
const rerun = (args: string[], paths: string[][]) =>
  (rerunFailedConfigs(cfg(args), paths) as RunConfig[]).map((c) => c.args);

/** `cargo test --workspace --no-fail-fast`, cargo 1.93 (shortened). */
const WORKSPACE = `     Running unittests src/lib.rs (target/debug/deps/a-c6705b7afdcf2f66)

running 3 tests
test tests::fine ... ok
test tests::it_works ... ok
test tests::rejects - should panic ... FAILED

failures:

---- tests::rejects stdout ----
note: test did not panic as expected at a/src/lib.rs:17:8

failures:
    tests::rejects

test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p a --lib\`
     Running tests/api.rs (target/debug/deps/api-4e58f68e08a5f164)

running 1 test
test health ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

     Running unittests src/lib.rs (target/debug/deps/renamed-416a716cb37122c5)

running 2 tests
test tests::it_works ... FAILED
test tests::rejects - should panic ... ok

failures:

---- tests::it_works stdout ----

thread 'tests::it_works' (9260509) panicked at b-two/src/lib.rs:5:9:
assertion \`left == right\` failed: crate b

failures:
    tests::it_works

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p b-two --lib\`
     Running tests/api.rs (target/debug/deps/api-675d0af232c755e9)

running 1 test
test health ... FAILED

failures:

---- health stdout ----

thread 'health' (9260837) panicked at b-two/tests/api.rs:3:5:
b

failures:
    health

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p b-two --test api\`
   Doc-tests a

running 2 tests
test a/src/lib.rs - ok (line 1) ... ok
test a/src/lib.rs - ok (line 4) - should panic ... FAILED

failures:

---- a/src/lib.rs - ok (line 4) stdout ----
Test executable succeeded, but it's marked \`should_panic\`.

failures:
    a/src/lib.rs - ok (line 4)

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.43s

error: doctest failed, to rerun pass \`-p a --doc\`
error: 4 targets failed:
    \`-p a --lib\`
    \`-p b-two --lib\`
    \`-p b-two --test api\`
    \`-p a --doc\`
`;

describe("cargo test binaries of a workspace", () => {
  it("keeps the tests of each crate and target apart", () => {
    const r = results(WORKSPACE);
    expect(r.roots.map((n) => n.name)).toEqual([
      "src/lib.rs (-p a --lib)",
      "tests/api.rs (api)",
      "src/lib.rs (-p b-two --lib)",
      "tests/api.rs (-p b-two --test api)",
      "Doc-tests a",
    ]);
    expect(at(r, "src/lib.rs (-p a --lib)", "tests", "it_works")?.own).toBe("passed");
    expect(at(r, "src/lib.rs (-p b-two --lib)", "tests", "it_works")?.own).toBe("failed");
    expect(at(r, "src/lib.rs (-p b-two --lib)", "tests", "it_works")?.output.join("\n")).toContain("crate b");
    expect(at(r, "tests/api.rs (api)", "health")?.own).toBe("passed");
    expect(at(r, "tests/api.rs (-p b-two --test api)", "health")).toMatchObject({
      own: "failed",
      location: { path: "b-two/tests/api.rs", line: 3 },
    });
    expect(r.counts()).toMatchObject({ passed: 5, failed: 4 });
  });

  it("names crates with a target of the same file while nothing failed", () => {
    const ok = "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s";
    const run = (exe: string, file: string) => `     Running ${file} (${exe})\n\ntest t ... ok\n\n${ok}\n`;
    const r = results(
      run("target/debug/deps/a-11", "unittests src/lib.rs") +
        run("target/debug/deps/api-aa", "tests/api.rs") +
        run("target\\debug\\deps\\b-22.exe", "unittests src\\lib.rs") +
        run("target/debug/deps/api-bb", "tests/api.rs"),
    );
    expect(r.roots.map((n) => n.name)).toEqual([
      "src/lib.rs (a)",
      "tests/api.rs (api)",
      "src\\lib.rs (b)",
      "tests/api.rs (api-bb)",
    ]);
  });

  it("drops libtest's suffix from a test's name", () => {
    const r = results(WORKSPACE);
    const rejects = at(r, "src/lib.rs (-p a --lib)", "tests", "rejects");
    expect(rejects?.own).toBe("failed");
    expect(rejects?.output.join("\n")).toContain("did not panic as expected");
    const doc = r.get("Doc-tests a")!.children.map((c) => [c.name, c.own]);
    expect(doc).toEqual([
      ["a/src/lib.rs - ok (line 1)", "passed"],
      ["a/src/lib.rs - ok (line 4)", "failed"],
    ]);
    const kept = results("test tests/ui/x.rs - should fail to compile ... ok\n");
    expect(kept.roots[0]?.name).toBe("tests/ui/x.rs - should fail to compile");
  });

  it("marks a should_panic test in the gutter, and not a module named like its crate", () => {
    recordTestStates(results(WORKSPACE));
    expect(testState({ path: ["tests", "rejects"] })).toBe("failed");
    expect(testState({ path: ["api"] })).toBeNull();
    clearTestStates();
  });

  it("reruns each target's failed tests in that target only", () => {
    expect(
      rerun(["test", "--workspace", "--no-fail-fast", "--", "--nocapture"], failedTestPaths(results(WORKSPACE))),
    ).toEqual([
      ["test", "--no-fail-fast", "-p", "a", "--lib", "--", "--nocapture", "tests::rejects", "--exact"],
      ["test", "--no-fail-fast", "-p", "b-two", "--lib", "--", "--nocapture", "tests::it_works", "--exact"],
      ["test", "--no-fail-fast", "-p", "b-two", "--test", "api", "--", "--nocapture", "health", "--exact"],
    ]);
  });
});

describe("cargo reruns", () => {
  it("replaces the previous selection and keeps the options", () => {
    const base = "+nightly test tests::old -p a --lib -j 2 -- tests::old other --exact --test-threads 1 --skip slow";
    expect(rerun(base.split(" "), [["src/lib.rs (-p b --lib)", "tests", "new"]])).toEqual([
      "+nightly test -j 2 -p b --lib -- --test-threads 1 --skip slow tests::new --exact".split(" "),
    ]);
  });

  it("keeps the run's packages when it selects features: not every package has them", () => {
    expect(rerun(["test", "--workspace", "--features", "x"], [["src/lib.rs (-p b --lib)", "t"]])).toEqual([
      ["test", "--workspace", "--features", "x", "--lib", "--", "t", "--exact"],
    ]);
  });

  it.each([
    ["src/lib.rs (a)", ["--lib"]],
    ["src\\lib.rs (a)", ["--lib"]],
    ["src/main.rs (my_tool)", ["--bin", "my[-_]tool"]],
    ["src/bin/my-tool.rs (my_tool)", ["--bin", "my[-_]tool"]],
    ["tests/my-api.rs (my_api-bb)", ["--test", "my[-_]api"]],
    ["src/bin/my-tool/main.rs (my_tool-bb)", ["--bin", "my[-_]tool"]],
    ["tests/my-api/main.rs (my_api-bb)", ["--test", "my[-_]api"]],
  ])("selects the target of %s without its package's name", (root, target) => {
    expect(rerun(["test", "-p", "x"], [[root, "t"]])).toEqual([["test", "-p", "x", ...target, "--", "t", "--exact"]]);
  });

  it("keeps the targets of the run when the binary's is unknown", () => {
    expect(rerun(["test", "--all-targets"], [["tools/gen.rs (gen)", "t"]])).toEqual([
      ["test", "--all-targets", "--", "t", "--exact"],
    ]);
  });

  it("nothing to rerun when only doctests failed", () => {
    expect(rerun(["test"], [["Doc-tests a", "src/lib.rs - foo (line 3)"]])).toEqual([]);
  });
});

describe("cargo nextest", () => {
  /** cargo-nextest 0.9.152. */
  const NEXTEST = `    Starting 8 tests across 5 binaries
        FAIL [   0.007s] (1/8) b-two::api health
        FAIL [   0.008s] (2/8) c::bin/c rejects
        PASS [   0.008s] ( 3/8) a tests::it_works
        FAIL [   0.008s] (5/8) b-two tests::it_works
────────────
     Summary [   0.009s] 8 tests run: 4 passed, 4 failed, 0 skipped
        FAIL [   0.007s] (1/8) b-two::api health
`;
  it("reads lines with a progress counter", () => {
    const r = results(NEXTEST);
    expect(r.roots.map((n) => n.name)).toEqual(["b-two::api", "c::bin/c", "a", "b-two"]);
    expect(at(r, "a", "tests", "it_works")?.own).toBe("passed");
    expect(at(r, "b-two", "tests", "it_works")?.own).toBe("failed");
  });

  /** cargo-nextest 0.9.154, `--status-level all`, without the tests' output. */
  const OUTCOMES = `        SKIP [         ] (─────) app tests::ignored
  TRY 1 FAIL [   0.019s] (─────) app tests::flaky
  TRY 1 FAIL [   0.029s] (─────) app tests::retry_fails
     SIGABRT [   0.030s] ( 1/13) app tests::aborts
     SIGKILL [   0.039s] ( 2/13) app tests::killed
  TRY 1 FAIL [   0.040s] (─────) app tests::flaky_strict
  TRY 1 KILL [   0.039s] (─────) app tests::retry_killed
        PASS [   0.040s] ( 3/13) app tests::passes
        FAIL [   0.048s] ( 4/13) app tests::fails
  TRY 2 PASS [   0.029s] ( 5/13) app tests::flaky
  TRY 2 FAIL [   0.023s] (─────) app tests::retry_fails
  TRY 2 PASS [   0.015s] ( 6/13) app tests::flaky_strict
           - test configured to fail if flaky
  TRY 2 KILL [   0.018s] (─────) app tests::retry_killed
  TRY 3 FAIL [   0.009s] ( 7/13) app tests::retry_fails
  TRY 3 KILL [   0.014s] ( 8/13) app tests::retry_killed
   LEAK-FAIL [   0.149s] ( 9/13) app tests::leak_fail
 FAIL + LEAK [   0.237s] (10/13) app tests::fails_leaking
        LEAK [   0.256s] (11/13) app tests::leaks
 TERMINATING [>  1.000s] (─────) app tests::times_out
 TERMINATING [>  1.000s] (─────) app tests::time_pass
TIMEOUT-PASS [   1.017s] (12/13) app tests::time_pass
     TIMEOUT [   1.016s] (13/13) app tests::times_out
────────────
`;
  const SUMMARY = `     Summary [   1.021s] 13 tests run: 4 passed (1 flaky, 1 leaky), 8 failed (1 due to being leaky), 1 timed out, 1 skipped
 SLOW+TMPASS [   1.017s] (12/13) app tests::time_pass
   FLAKY 2/3 [   0.029s] ( 5/13) app tests::flaky
 FLKY-FL 2/3 [   0.015s] ( 6/13) app tests::flaky_strict
`;
  const FAILED = "retry_fails aborts killed fails retry_killed leak_fail fails_leaking times_out".split(" ");
  const own = (r: TestResults) => Object.fromEntries(r.get("app\u0000tests")!.children.map((n) => [n.name, n.own]));

  it("tells tests that passed from failed ones by every status", () => {
    const expected = {
      ignored: "skipped",
      ...Object.fromEntries(FAILED.map((name) => [name, "failed"])),
      ...{ passes: "passed", flaky: "passed", flaky_strict: "failed", leaks: "passed", time_pass: "passed" },
    };
    expect(own(results(OUTCOMES))).toEqual(expected);
    const r = results(OUTCOMES + SUMMARY);
    expect(own(r)).toEqual(expected);
    expect(r.summary).toEqual({ passed: 4, failed: 9, skipped: 1, durationMs: 1021 });
    expect(r.counts()).toMatchObject({ passed: 4, failed: 9, skipped: 1, total: 14 });
  });

  it.each(["XFAIL", "ABORT", "ABORT SIG 64"])("reads %s as a failure", (status) => {
    expect(own(results(`${status.padStart(12)} [   0.010s] (1/1) app tests::a`))).toEqual({ a: "failed" });
  });

  it("waits for the last attempt without a progress counter", () => {
    const attempts = `  TRY 1 FAIL [   0.012s] app tests::flaky
  TRY 1 FAIL [   0.012s] app tests::fails
  TRY 2 START [         ] app tests::flaky
  TRY 2 PASS [   0.010s] app tests::flaky
  TRY 2 SIG 64 [   0.011s] app tests::fails
`;
    expect(own(results(attempts))).toEqual({ flaky: "passed" });
    const summary = `     Summary [   0.060s] 2 tests run: 1 passed (1 flaky), 1 failed, 10 skipped
   FLAKY 2/2 [   0.010s] app tests::flaky
  TRY 2 SIG 64 [   0.011s] app tests::fails`;
    expect(own(results(attempts + summary))).toEqual({ flaky: "passed", fails: "failed" });
  });

  it("reads the summary of a run stopped by a failure", () => {
    const r = results("     Summary [   0.022s] 3/13 tests run: 1 passed, 1 failed, 1 exec failed, 2 skipped");
    expect(r.summary).toMatchObject({ passed: 1, failed: 2, skipped: 2, durationMs: 22 });
  });

  it("finds the binary behind a stress iteration", () => {
    const r = results(`        PASS [   0.015s] [ 1/10] (1/1) app tests::a
        FAIL [   0.015s] [10/10] (1/1) app tests::a
        PASS [   0.015s] [3] (1/1) app tests::b`);
    expect(own(r)).toEqual({ a: "failed", b: "passed" });
  });

  it("reads a stress run without a progress counter", () => {
    const r = results(`  TRY 1 FAIL [   0.010s] [1/2] app tests::a
  TRY 2 PASS [   0.010s] [1/2] app tests::a
  TRY 1 FAIL [   0.010s] [2/2] app tests::a
  TRY 2 FAIL [   0.010s] [2/2] app tests::a
     Summary [   0.051s] 2/2 stress run iterations: 1 passed, 1 failed
  TRY 2 FAIL [   0.010s] [2/2] app tests::a`);
    expect(own(r)).toEqual({ a: "failed" });
    expect(r.summary).toEqual({ durationMs: 51 });
    expect(r.counts()).toMatchObject({ passed: 0, failed: 1, total: 1 });
  });

  it("ignores setup scripts and slow test notices", () => {
    const r = results(`  SETUP PASS [   0.015s] (1/1) db: ./start-db
        SLOW [> 60.000s] (───) app tests::a
  TRY 2 SLOW [> 60.000s] (───) app tests::a`);
    expect(r.isEmpty).toBe(true);
  });

  it.each([
    ["a", ["-p", "a", "--lib"]],
    ["b-two::api", ["-p", "b-two", "--test", "api"]],
    ["c::bin/c", ["-p", "c", "--bin", "c"]],
  ])("selects the binary %s as the debugger's build can", (root, selector) => {
    expect(rerun(["nextest", "run", "--workspace"], [[root, "t"]])).toEqual([
      ["nextest", "run", ...selector, "--", "t", "--exact"],
    ]);
  });

  it("reruns the failed tests of their binaries, in one run", () => {
    expect(
      rerun(
        ["nextest", "run", "old", "--workspace", "-E", "test(x)", "--no-fail-fast", "--", "tests::old", "--exact"],
        failedTestPaths(results(NEXTEST)),
      ),
    ).toEqual([
      [
        "nextest",
        "run",
        "--workspace",
        "--no-fail-fast",
        "-E",
        "(binary_id(=b-two::api) & test(=health)) | (binary_id(=c::bin/c) & test(=rejects)) | (binary_id(=b-two) & test(=tests::it_works))",
      ],
    ]);
  });
});

/** `cargo bench --workspace --no-fail-fast`, cargo 1.93 (shortened). */
const BENCH = `     Running unittests src/lib.rs (target/release/deps/a-300010c2bc30a84b)

running 6 tests
test tests::plain ... ignored
test tests::boom    ... FAILED
test tests::bytes   ... bench:         290.56 ns/iter (+/- 565.60) = 3448 MB/s
test tests::large   ... bench:     170,994.06 ns/iter (+/- 210,985.47)
test tests::skipped ... ignored, slow
test tests::small   ... bench:         209 ns/iter (+/- 27)

failures:

---- tests::boom stdout ----

thread 'main' (16509679) panicked at a/src/lib.rs:14:41:
no

failures:
    tests::boom

test result: FAILED. 0 passed; 1 failed; 2 ignored; 3 measured; 0 filtered out; finished in 12.03s

error: bench failed, to rerun pass \`-p a --lib\`
     Running benches/speed.rs (target/release/deps/speed-9976b20a5538e6cc)

running 1 test
test outer ... bench:           2.20 ns/iter (+/- 2.70)

test result: ok. 0 passed; 0 failed; 0 ignored; 1 measured; 0 filtered out; finished in 0.56s
`;

describe("cargo bench", () => {
  const lib = "src/lib.rs (-p a --lib)";

  it("lists the benchmarks with their measurements", () => {
    const r = results(BENCH);
    expect(r.roots.map((n) => n.name)).toEqual([lib, "benches/speed.rs (speed)"]);
    expect(at(r, lib, "tests")?.children.map((n) => [n.name, n.own])).toEqual([
      ["plain", "skipped"],
      ["boom", "failed"],
      ["bytes", "passed"],
      ["large", "passed"],
      ["skipped", "skipped"],
      ["small", "passed"],
    ]);
    expect(at(r, lib, "tests", "large")?.output).toEqual([
      "test tests::large   ... bench:     170,994.06 ns/iter (+/- 210,985.47)",
    ]);
    expect(at(r, "benches/speed.rs (speed)", "outer")?.own).toBe("passed");
    expect(r.counts()).toMatchObject({ passed: 4, failed: 1, skipped: 2, total: 7 });
  });

  it("keeps the failure of a benchmark with its result and reruns it by name", () => {
    const r = results(BENCH);
    expect(at(r, lib, "tests", "boom")?.location).toMatchObject({ path: "a/src/lib.rs", line: 14, col: 41 });
    expect(rerun(["bench", "--workspace"], failedTestPaths(r))).toEqual([
      ["bench", "-p", "a", "--lib", "--", "tests::boom", "--exact"],
    ]);
  });

  it("reads the padded name of a benchmark that should panic", () => {
    const r = results(`test tests::p       - should panic ... FAILED
test tests::skipped ... bench:           0.23 ns/iter (+/- 0.01)

failures:

---- tests::p stdout ----
note: test did not panic as expected at src/lib.rs:16:33
`);
    expect(at(r, "tests")?.children.map((n) => [n.name, n.own])).toEqual([
      ["p", "failed"],
      ["skipped", "passed"],
    ]);
    expect(at(r, "tests", "p")?.output.join()).toContain("did not panic as expected");
  });

  it("does not take a benchmark without a measurement for a result", () => {
    expect(results("test fast ... bench\ntest fast ... bench:\ntest fast ... benchmarked").roots).toEqual([]);
  });
});

/** `cargo test -- --nocapture --test-threads=1`, cargo 1.100 (backtrace notes left out). */
const SERIAL = `     Running unittests src/lib.rs (target/debug/deps/demo-f5c2b31a1143b418)

running 12 tests
test tests::a_prints ... hello
ok
bye
ok
test tests::b_partial ... no newlineok
test tests::c_quiet ... ok
test tests::d_fails ... before

thread 'tests::d_fails' (47625745) panicked at src/lib.rs:6:49:
assertion \`left == right\` failed: sums
  left: 1
 right: 2
FAILED
test tests::e_should - should panic ... 
thread 'tests::e_should' (47625747) panicked at src/lib.rs:7:45:
expected
ok
test tests::f_ignored ... ignored
test tests::g_reason ... ignored, slow
test tests::h_blank ... 
ok
test tests::i_result ... x
Error: "bad"
FAILED
test tests::j_nopanic - should panic ... y
FAILED
test tests::k_wrongpanic - should panic ... 
thread 'tests::k_wrongpanic' (47625751) panicked at src/lib.rs:13:67:
other
FAILED
test tests::l_partial_fail ... ok

thread 'tests::l_partial_fail' (47625752) panicked at src/lib.rs:14:51:
boom
halfFAILED

failures:

---- tests::j_nopanic stdout ----
note: test did not panic as expected at src/lib.rs:12:32
---- tests::k_wrongpanic stdout ----
note: panic did not contain expected string
      panic message: "other"
 expected substring: "zzz"

failures:
    tests::d_fails
    tests::i_result
    tests::j_nopanic
    tests::k_wrongpanic
    tests::l_partial_fail

test result: FAILED. 5 passed; 5 failed; 2 ignored; 0 measured; 0 filtered out; finished in 0.00s

error: test failed, to rerun pass \`-p demo --lib\`
`;

describe("cargo test --nocapture", () => {
  const lib = "src/lib.rs (-p demo --lib)";
  const statusesOf = (r: TestResults, ...root: string[]) =>
    Object.fromEntries((at(r, ...root, "tests")?.children ?? []).map((n) => [n.name, n.own]));

  it("reads the status after what the test printed", () => {
    const r = results(SERIAL);
    expect(r.roots.map((n) => n.name)).toEqual([lib]);
    expect(statusesOf(r, lib)).toEqual({
      a_prints: "passed",
      b_partial: "passed",
      c_quiet: "passed",
      d_fails: "failed",
      e_should: "passed",
      f_ignored: "skipped",
      g_reason: "skipped",
      h_blank: "passed",
      i_result: "failed",
      j_nopanic: "failed",
      k_wrongpanic: "failed",
      l_partial_fail: "failed",
    });
    expect(r.counts()).toMatchObject({ passed: 5, failed: 5, skipped: 2, total: 12 });
  });

  it("shows what each test printed, without its status", () => {
    const r = results(SERIAL);
    expect(at(r, lib, "tests", "a_prints")?.output).toEqual(["hello", "ok", "bye"]);
    expect(at(r, lib, "tests", "b_partial")?.output).toEqual(["no newline"]);
    expect(at(r, lib, "tests", "c_quiet")?.output).toEqual([]);
    expect(at(r, lib, "tests", "i_result")?.output).toEqual(["x", 'Error: "bad"']);
    expect(at(r, lib, "tests", "d_fails")?.output).toContain("  left: 1");
  });

  it("links a failed test to its panic, and not one that should panic", () => {
    const r = results(SERIAL);
    expect(at(r, lib, "tests", "d_fails")?.location).toMatchObject({ path: "src/lib.rs", line: 6, col: 49 });
    expect(at(r, lib, "tests", "e_should")?.location).toBeUndefined();
  });

  it("shows the test that prints as running until the next one", () => {
    const parser = cargoParser();
    const r = new TestResults();
    const feed = (...lines: string[]) => lines.forEach((line) => r.apply(parser.feed(line)));
    feed("running 2 tests", "test a ... look", "working");
    expect(at(r, "a")?.own).toBe("running");
    feed("ok", "test b ... x");
    expect(at(r, "a")).toMatchObject({ own: "passed", output: ["look", "working"] });
    expect(at(r, "b")?.own).toBe("running");
  });

  it("gives no status to a test that ended the process", () => {
    const crash = (name: string) => `     Running tests/${name}.rs (target/debug/deps/${name}-aa)

running 2 tests
test aborts ... printed
ok
bye
`;
    const r = results((crash("one") + crash("two")).trimEnd());
    r.finish(101);
    for (const root of ["tests/one.rs (one)", "tests/two.rs (two)"]) {
      expect(at(r, root, "aborts")?.own).toBe("skipped");
      expect(at(r, root, "aborts")?.output.slice(0, 3)).toEqual(["printed", "ok", "bye"]);
    }
  });

  it("follows the binary's new name while its last test is open", () => {
    const r = results(`     Running unittests src/lib.rs (target/debug/deps/demo-aa)
running 1 test
test a ... x
error: test failed, to rerun pass \`--lib\`
     Running unittests src/lib.rs (target/debug/deps/demo-aa)
FAILED
`);
    expect(r.roots.map((n) => n.name)).toEqual(["src/lib.rs (demo)"]);
    const named = results(`     Running unittests src/lib.rs (target/debug/deps/demo-aa)
running 1 test
test a ... x
error: test failed, to rerun pass \`-p demo --lib\`
FAILED

failures:
`);
    expect(named.roots.map((n) => n.name)).toEqual([lib]);
    expect(at(named, lib, "a")).toMatchObject({ own: "failed", output: ["x"] });
  });

  it("finds a result after another test's unfinished line", () => {
    const r = results(`running 2 tests
no newlinehalftest tests::a ... ok
step 1 test tests::b - should panic ... FAILED
run the test suite ... ok
latest news ... ok

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
a test tests::late ... ok
`);
    expect(at(r, "tests")?.children.map((n) => [n.name, n.own])).toEqual([
      ["a", "passed"],
      ["b", "failed"],
    ]);
    expect(r.roots.map((n) => n.name)).toEqual(["tests"]);
  });

  it("reads the measurement of a benchmark that prints", () => {
    const r = results(`running 2 tests
test large   ... hello
bench:         176.28 ns/iter (+/- 7.05)
test small ... bench:           0.23 ns/iter (+/- 0.01)
`);
    expect(at(r, "large")).toMatchObject({
      own: "passed",
      output: ["hello", "bench:         176.28 ns/iter (+/- 7.05)"],
    });
    expect(at(r, "small")?.own).toBe("passed");
  });

  it("lists the output of a test as it comes, and drops it on Clear All", () => {
    const parser = cargoParser();
    const r = new TestResults();
    const feed = (...lines: string[]) => lines.forEach((line) => r.apply(parser.feed(line)));
    feed("running 2 tests", "test a ... health ok", "line");
    expect(at(r, "a")).toMatchObject({ own: "running", output: ["health ok", "line"] });
    feed("half ok");
    r.clearOutput();
    parser.clearOutput?.();
    feed("test b ... ok");
    expect(at(r, "a")).toMatchObject({ own: "passed", output: [] });
  });

  it("links a failed test to the last panic of its own thread", () => {
    const r = results(`running 1 test
test tests::a ... 
thread 'worker' panicked at src/pool.rs:1:2:
thread 'tests::a' (7) panicked at src/parser.rs:40:9:
thread 'tests::a' (7) panicked at src/lib.rs:88:5:
thread 'worker' panicked at src/pool.rs:3:4:
FAILED

failures:
`);
    expect(at(r, "tests", "a")?.location).toMatchObject({ path: "src/lib.rs", line: 88 });
  });

  it("closes the last test before libtest's own lists", () => {
    const r = results(`running 2 tests (shuffle seed: 42)
test tests::skips_ignored ... x
ok
test tests::z ... hi
ok

successes:

successes:
    tests::skips_ignored
    tests::z
`);
    expect(statusesOf(r)).toEqual({ skips_ignored: "passed", z: "passed" });
    expect(at(r, "tests", "z")?.output).toEqual(["hi"]);
  });

  it("keeps a libtest run printed by a test in its output", () => {
    const r = results(`running 2 tests
test tests::runs_cargo ... 
running 1 test
test inner ... x
bye

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

ok
test tests::next ... hello
ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`);
    expect(statusesOf(r)).toEqual({ runs_cargo: "passed", next: "passed" });
    expect(r.roots.map((n) => n.name)).toEqual(["tests"]);
    expect(r.summary).toMatchObject({ passed: 2 });
  });

  it("keeps the status of a test when the next result ends another line", () => {
    const r = results(`running 3 tests
test tests::a ... hello
ok
no newlinetest tests::b ... FAILED
test tests::c ... ok
`);
    expect(statusesOf(r)).toEqual({ a: "passed", b: "failed", c: "passed" });
  });

  it("puts the failures under their binary when the next one is announced early", () => {
    const r = results(`     Running unittests src/lib.rs (target/debug/deps/a-11)
running 1 test
test tests::it ... ok
error: test failed, to rerun pass \`-p a --lib\`
     Running unittests src/lib.rs (target/debug/deps/b-22)
FAILED

failures:

---- tests::it stdout ----
note: test did not panic as expected at a/src/lib.rs:1:1

failures:
    tests::it

running 1 test
test tests::it ... ok
`);
    expect(at(r, "src/lib.rs (-p a --lib)", "tests", "it")?.own).toBe("failed");
    expect(at(r, "src/lib.rs (b)", "tests", "it")?.own).toBe("passed");
  });

  it("does not fail a test for a message that ends like a status", () => {
    const r = results(`running 3 tests
test tests::a ... hello
ok
upload FAILED
test tests::b ... attempt 1 FAILED, retrying... ok
test tests::c ... attempt 1 FAILED
ok

test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`);
    expect(statusesOf(r)).toEqual({ a: "passed", b: "passed", c: "passed" });
  });

  it("reads the end of the run after a test whose status is lost", () => {
    const r = results(`running 2 tests
test tests::a ... ok
test tests::b ... okhello

failures:
    tests::a

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
`);
    expect(at(r, "tests", "a")?.own).toBe("failed");
    expect(r.summary).toMatchObject({ passed: 1, failed: 1, durationMs: 10 });
  });

  it("does not take the files trybuild checks for tests", () => {
    expect(results("running 1 test\ntest tests/ui/bad.rs ... mismatch\ntest ui ... FAILED").roots).toHaveLength(1);
  });

  it("takes only libtest's lines for tests", () => {
    expect(results("test the parser ... hello\nok\ntest result: maybe").roots).toEqual([]);
  });
});
