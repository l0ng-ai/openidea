import { describe, expect, it } from "vitest";
import { parseAll, pytestParser, TestResults, withTestReporting } from "./index";
import { failedTestPaths, rerunFailedConfig } from "./rerun";

const results = (text: string) => {
  const r = new TestResults();
  r.apply(parseAll(pytestParser(), text));
  return r;
};
const at = (r: TestResults, ...path: string[]) => r.get(path.join("\u0000"));
const output = (r: TestResults, ...path: string[]) => at(r, ...path)?.output.join("\n") ?? "";
/** What Rerun Failed passes to pytest. */
const rerunIds = async (r: TestResults) =>
  (await rerunFailedConfig(
    withTestReporting({
      id: "p",
      name: "p",
      kind: "pytest",
      command: "pytest",
      args: [],
      env: {},
    } as never),
    failedTestPaths(r),
  ))!.args.slice(1);

/** pytest 9.2 (line breaks and traceback bodies shortened). */
const ERRORS = `==================================== ERRORS ====================================
_______________________ ERROR collecting api/test_bad.py _______________________
ImportError while importing test module 'api/test_bad.py'.
api/test_bad.py:1: in <module>
    import nowhere_to_be_found
E   ModuleNotFoundError: No module named 'nowhere_to_be_found'
_________________________ ERROR at setup of test_setup _________________________

E       RuntimeError: no database

api/test_b.py:6: RuntimeError
________________________ ERROR at teardown of test_both ________________________

E       RuntimeError: left open

api/test_b.py:12: RuntimeError
_________________________ ERROR at setup of test_setup _________________________

E       RuntimeError: no queue

api/test_c.py:6: RuntimeError
`;
const FAILURES = `=================================== FAILURES ===================================
_________________________________ test_create __________________________________

>       assert "api" == ""
E       AssertionError: assert 'api' == ''

api/test_b.py:17: AssertionError
----------------------------- Captured stdout call -----------------------------
from api
_____________________________ TestUser.test_create _____________________________

E       AssertionError: assert 'api class' == ''

api/test_b.py:23: AssertionError
__________________________________ test_both ___________________________________

E       AssertionError: assert 'call' == ''

api/test_b.py:35: AssertionError
_ test_long[a very long parameter value that leaves pytest no room to underline the title] _

a = 1
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _
E       AssertionError: assert 'a very long ...ine the title' == ''

api/test_b.py:40: AssertionError
_____________________________ TestUser.test_create _____________________________

E       AssertionError: assert 'unit class' == ''

unit/test_a.py:10: AssertionError
______________________________ test_eval[5 - 1-5] ______________________________

E       AssertionError: assert (5 == (5 + 100) or '5 - 1' == '3 - 1'

unit/test_a.py:15: AssertionError
_____________________________ test_eval[x] - [y-1] _____________________________

E       AssertionError: assert (7 == (1 + 100) or 'x] - [y' == '3 - 1'

unit/test_a.py:15: AssertionError
___________________________ test_eval[a PASSED b-1] ____________________________

E       AssertionError: assert (10 == (1 + 100) or 'a PASSED b' == '3 - 1'

unit/test_a.py:15: AssertionError
`;
const PASSES = `==================================== PASSES ====================================
_________________________________ test_create __________________________________
----------------------------- Captured stdout call -----------------------------
from c
_________________________________ test_create __________________________________
----------------------------- Captured stdout call -----------------------------
from unit
`;
const FAILED_SUMMARY = `FAILED api/test_b.py::test_create - AssertionError: assert 'api' == ''
FAILED api/test_b.py::TestUser::test_create - AssertionError: assert 'api cla...
FAILED api/test_b.py::test_both - AssertionError: assert 'call' == ''
FAILED api/test_b.py::test_long[a very long parameter value that leaves pytest no room to underline the title]
FAILED unit/test_a.py::TestUser::test_create - AssertionError: assert 'unit c...
FAILED unit/test_a.py::test_eval[5 - 1-5] - AssertionError: assert (5 == (5 +...
FAILED unit/test_a.py::test_eval[x] - [y-1] - AssertionError: assert (7 == (1...
FAILED unit/test_a.py::test_eval[a PASSED b-1] - AssertionError: assert (10 =...
`;
const ERROR_SUMMARY = `ERROR api/test_bad.py
ERROR api/test_b.py::test_setup - RuntimeError: no database
ERROR api/test_b.py::test_both - RuntimeError: left open
ERROR api/test_c.py::test_setup - RuntimeError: no queue
`;
const SUMMARY = "=========================== short test summary info ============================\n";
const TOTAL = "==================== 8 failed, 4 passed, 4 errors in 0.03s =====================\n";

const VERBOSE = `api/test_b.py::test_create FAILED                                        [  7%]
api/test_b.py::TestUser::test_create FAILED                              [ 14%]
api/test_b.py::test_setup ERROR                                          [ 21%]
api/test_b.py::test_both FAILED                                          [ 35%]
api/test_b.py::test_both ERROR                                           [ 35%]
api/test_b.py::test_long[a very long parameter value that leaves pytest no room to underline the title] FAILED [ 42%]
api/test_c.py::test_create PASSED                                        [ 50%]
api/test_c.py::test_setup ERROR                                          [ 57%]
unit/test_a.py::test_create PASSED                                       [ 64%]
unit/test_a.py::TestUser::test_create FAILED                             [ 71%]
unit/test_a.py::test_eval[3 - 1-2] PASSED                                [ 78%]
unit/test_a.py::test_eval[5 - 1-5] FAILED                                [ 85%]
unit/test_a.py::test_eval[x] - [y-1] FAILED                              [ 92%]
unit/test_a.py::test_eval[a PASSED b-1] FAILED                           [100%]

`;
/** `pytest -n 2`: the workers' order, not the files'. */
const XDIST = `api/test_c.py::test_setup 
api/test_b.py::test_setup 
[gw1] [  7%] ERROR api/test_b.py::test_setup 
[gw0] [ 14%] FAILED api/test_b.py::test_create 
[gw0] [ 28%] FAILED api/test_b.py::TestUser::test_create 
[gw1] [ 35%] FAILED api/test_b.py::test_both 
[gw1] [ 35%] ERROR api/test_b.py::test_both 
[gw0] [ 42%] FAILED api/test_b.py::test_long[a very long parameter value that leaves pytest no room to underline the title] 
[gw1] [ 50%] PASSED api/test_c.py::test_create 
[gw0] [ 57%] ERROR api/test_c.py::test_setup 
[gw1] [ 64%] FAILED unit/test_a.py::TestUser::test_create 
[gw0] [ 71%] PASSED unit/test_a.py::test_create 
[gw1] [ 78%] PASSED unit/test_a.py::test_eval[3 - 1-2] 
[gw0] [ 85%] FAILED unit/test_a.py::test_eval[5 - 1-5] 
[gw1] [ 92%] FAILED unit/test_a.py::test_eval[x] - [y-1] 
[gw0] [100%] FAILED unit/test_a.py::test_eval[a PASSED b-1] 

`;
const DOTS = `api/test_b.py FFE.EFEF                                                   [ 42%]
api/test_c.py .E                                                         [ 57%]
unit/test_a.py .F.FFF                                                    [100%]

`;
/** `-s`: what a test prints comes between its id and its outcome, so some ids are only in the summary. */
const PRINTING = `api/test_b.py::test_create from api
FAILED
api/test_b.py::TestUser::test_create from api class
FAILED
api/test_b.py::test_setup ERROR
api/test_b.py::test_both FAILED
api/test_b.py::test_both ERROR
api/test_c.py::test_setup ERROR
unit/test_a.py::TestUser::test_create FAILED
unit/test_a.py::test_eval[3 - 1-2] PASSED
unit/test_a.py::test_eval[5 - 1-5] FAILED
`;

const RUNS: Record<string, string> = {
  verbose: VERBOSE + ERRORS + FAILURES + SUMMARY + FAILED_SUMMARY + ERROR_SUMMARY + TOTAL,
  "verbose without a short summary": VERBOSE + ERRORS + FAILURES + TOTAL,
  "verbose, -s": PRINTING + ERRORS + FAILURES + SUMMARY + FAILED_SUMMARY + ERROR_SUMMARY + TOTAL,
  "progress dots": DOTS + ERRORS + FAILURES + SUMMARY + FAILED_SUMMARY + ERROR_SUMMARY + TOTAL,
  "-q (no closing line of equals signs)": DOTS + ERRORS + FAILURES + SUMMARY + FAILED_SUMMARY + ERROR_SUMMARY,
  "-rA": `${DOTS + ERRORS + FAILURES + PASSES + SUMMARY}PASSED api/test_c.py::test_create
PASSED unit/test_a.py::test_create
PASSED unit/test_a.py::test_eval[3 - 1-2]
${ERROR_SUMMARY + FAILED_SUMMARY + TOTAL}`,
  xdist: XDIST + ERRORS + FAILURES + SUMMARY + FAILED_SUMMARY + ERROR_SUMMARY + TOTAL,
};

describe("pytest failures belong to the test that failed", () => {
  for (const [name, text] of Object.entries(RUNS)) {
    it(name, async () => {
      const r = results(text);
      expect(output(r, "api/test_b.py", "test_create")).toContain("assert 'api' == ''");
      expect(output(r, "api/test_b.py", "test_create")).not.toContain("class");
      expect(at(r, "api/test_b.py", "test_create")?.location).toMatchObject({
        path: "api/test_b.py",
        line: 17,
      });
      expect(output(r, "api/test_b.py", "TestUser", "test_create")).toContain("'api class'");
      expect(output(r, "unit/test_a.py", "TestUser", "test_create")).toContain("'unit class'");
      expect(output(r, "unit/test_a.py", "test_create")).not.toContain("assert");
      expect(output(r, "api/test_c.py", "test_create")).not.toContain("assert");

      expect(output(r, "api/test_b.py", "test_setup")).toContain("no database");
      expect(output(r, "api/test_c.py", "test_setup")).toContain("no queue");
      expect(at(r, "api/test_c.py", "test_setup")?.location).toMatchObject({
        path: "api/test_c.py",
        line: 6,
      });
      const both = output(r, "api/test_b.py", "test_both");
      expect(both).toContain("left open");
      expect(both).toContain("'call'");
      expect(both).not.toContain("a very long");
      expect(output(r, "api/test_bad.py")).toContain("nowhere_to_be_found");

      const cases = at(r, "unit/test_a.py", "test_eval")!.children.map((c) => c.name);
      expect(cases.filter((c) => c !== "[3 - 1-2]")).toEqual(["[5 - 1-5]", "[x] - [y-1]", "[a PASSED b-1]"]);
      expect(output(r, "unit/test_a.py", "test_eval", "[x] - [y-1]")).toContain("assert (7 ==");
      expect(output(r, "unit/test_a.py", "test_eval", "[a PASSED b-1]")).toContain("assert (10 ==");

      expect(r.roots.map((n) => n.name).sort()).toEqual([
        "api/test_b.py",
        "api/test_bad.py",
        "api/test_c.py",
        "unit/test_a.py",
      ]);
      expect((await rerunIds(r)).sort()).toEqual([
        "api/test_b.py::TestUser::test_create",
        "api/test_b.py::test_both",
        "api/test_b.py::test_create",
        "api/test_b.py::test_long[a very long parameter value that leaves pytest no room to underline the title]",
        "api/test_b.py::test_setup",
        "api/test_bad.py",
        "api/test_c.py::test_setup",
        "unit/test_a.py::TestUser::test_create",
        "unit/test_a.py::test_eval[5 - 1-5]",
        "unit/test_a.py::test_eval[a PASSED b-1]",
        "unit/test_a.py::test_eval[x] - [y-1]",
      ]);
    });
  }

  it("shows a passing test's captured output with -rA", () => {
    const r = results(RUNS["-rA"]!);
    expect(output(r, "unit/test_a.py", "test_create")).toContain("from unit");
    expect(output(r, "api/test_c.py", "test_create")).toContain("from c");
  });

  it("leaves captured output out when it could be another passing test's", () => {
    const r = results(`a/test_x.py ..                                                           [100%]

==================================== PASSES ====================================
_________________________________ test_create __________________________________
----------------------------- Captured stdout call -----------------------------
from one of them
${SUMMARY}PASSED a/test_x.py::test_create
PASSED a/test_y.py::test_create
============================== 2 passed in 0.01s ===============================
`);
    expect(output(r, "a/test_x.py", "test_create")).toBe("");
    expect(output(r, "a/test_y.py", "test_create")).toBe("");
    expect(r.counts()).toMatchObject({ passed: 2, failed: 0 });
  });

  it("never fails a passing test for its captured output (-rP prints no ids)", () => {
    const r = results(`a/test_x.py .                                                            [100%]

==================================== PASSES ====================================
_________________________________ test_create __________________________________
----------------------------- Captured stdout call -----------------------------
hello
============================== 1 passed in 0.01s ===============================
`);
    expect(r.counts()).toMatchObject({ passed: 1, failed: 0 });
  });

  it("collection errors are named from the root directory, their ids from the working directory", async () => {
    const r = results(`==================================== ERRORS ====================================
_______________________ ERROR collecting api/test_bad.py _______________________
test_bad.py:1: in <module>
E   ModuleNotFoundError: No module named 'nowhere_to_be_found'
${SUMMARY}ERROR test_bad.py - ModuleNotFoundError: No module named 'nowhere_to_be_found'
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
=============================== 1 error in 0.04s ===============================
`);
    expect(r.roots.map((n) => [n.name, n.own])).toEqual([["test_bad.py", "failed"]]);
    expect(output(r, "test_bad.py")).toContain("nowhere_to_be_found");
    expect(await rerunIds(r)).toEqual(["test_bad.py"]);
  });

  it("two files of one name that can't be collected keep their own errors", () => {
    const r = results(`==================================== ERRORS ====================================
_______________________ ERROR collecting api/test_bad.py _______________________
E   NameError: api
_________________________ ERROR collecting test_bad.py _________________________
E   NameError: root
${SUMMARY}ERROR api/test_bad.py - NameError: api
ERROR test_bad.py - NameError: root
============================== 2 errors in 0.04s ===============================
`);
    expect(output(r, "api/test_bad.py")).toBe("E   NameError: api");
    expect(output(r, "test_bad.py")).toBe("E   NameError: root");
  });

  it("finds the file a test was inherited in (-vv)", async () => {
    const r = results(`test_b.py::TestB::test_get <- test_base.py FAILED                         [ 50%]
test_c.py::TestB::test_get <- test_base.py FAILED                         [100%]

=================================== FAILURES ===================================
________________________________ TestB.test_get ________________________________

E       assert 'b' == ''

test_base.py:3: AssertionError
________________________________ TestB.test_get ________________________________

E       assert 'c' == ''

test_base.py:3: AssertionError
============================== 2 failed in 0.01s ===============================
`);
    expect(output(r, "test_b.py", "TestB", "test_get")).toContain("'b'");
    expect(output(r, "test_c.py", "TestB", "test_get")).toContain("'c'");
    expect(await rerunIds(r)).toEqual(["test_b.py::TestB::test_get", "test_c.py::TestB::test_get"]);
  });

  it("an interrupted run with no ids reports failures under their title", () => {
    const r = results(`${DOTS}=================================== FAILURES ===================================
_____________________________ TestUser.test_create _____________________________

E       AssertionError: assert 'api class' == ''
`);
    expect(at(r, "TestUser", "test_create")?.own).toBe("failed");
    expect(output(r, "TestUser", "test_create")).toContain("api class");
  });
});

/** The `test_a.py` below, run by pytest 9.2 (traceback bodies shortened): `test_u` and `test_msg` are `TestCase` methods. */
const SUBTEST_SECTIONS = `
=================================== FAILURES ===================================
___________________________ T.test_msg [a - b] (i=1) ___________________________

E           AssertionError: boom - x

test_a.py:11: AssertionError
__________________________________ T.test_msg __________________________________

E       AssertionError: own

test_a.py:12: AssertionError
----------------------------- Captured stdout call -----------------------------
SUBFAILED[a - b] (i=1)                            [ 16%]
________________________________ T.test_u (i=1) ________________________________

E               AssertionError: 1 == 1

test_a.py:7: AssertionError
____________________________ test_sub [even] (i=1) _____________________________

E               assert 1 != 1

test_a.py:22: AssertionError
___________________________________ test_sub ___________________________________
contains 1 failed subtest
___________________________ test_par[a b] (p='a b') ____________________________

E           AssertionError: assert 'a b' == 'c'

test_a.py:35: AssertionError
________________________________ test_par[a b] _________________________________
contains 1 failed subtest
=========================== short test summary info ============================
SUBFAILED[a - b] (i=1) test_a.py::T::test_msg - AssertionError: boom - x
FAILED test_a.py::T::test_msg - AssertionError: own
SUBFAILED(i=1) test_a.py::T::test_u - AssertionError: 1 == 1
SUBFAILED[even] (i=1) test_a.py::test_sub - assert 1 != 1
FAILED test_a.py::test_sub - contains 1 failed subtest
SUBFAILED(p='a b') test_a.py::test_par[a b] - AssertionError: assert 'a b' ==...
FAILED test_a.py::test_par[a b] - contains 1 failed subtest
`;
const SUBTEST_TOTAL = "============== 7 failed, 4 passed, 4 subtests passed in 0.05s ==============\n";
/** The pytest-subtests plugin (pytest < 9): a test with failed subtests passes, and the words come last. */
const plugin = (text: string) =>
  text
    .replace(/^SUBFAILED(\S.*?[\])]) (?=test_a)/gm, "$1 SUBFAIL ")
    .replace(/^FAILED test_a.py::test_.*\n/gm, "")
    .replace(/^_+ test_\S+(?: b\])? _+\ncontains 1 failed subtest\n/gm, "");

const SUBTEST_RUNS: Record<string, string> = {
  verbose: `test_a.py::T::test_clean PASSED                                          [ 14%]
test_a.py::T::test_msg FAILED                                            [ 28%]
test_a.py::T::test_u PASSED                                              [ 42%]
test_a.py::test_sub SUBPASSED[even] (i=0)                                [ 57%]
test_a.py::test_sub SUBFAILED[even] (i=1)                                [ 57%]
test_a.py::test_sub FAILED                                               [ 57%]
test_a.py::test_par[a b] SUBFAILED(p='a b')                              [ 71%]
test_a.py::test_par[a b] FAILED                                          [ 71%]
test_a.py::test_par[c] SUBPASSED(p='c PASSED d')                         [ 85%]
test_a.py::test_par[c] PASSED                                            [ 85%]
test_a.py::test_skip SUBSKIPPED[s] (no)                                  [100%]
test_a.py::test_skip PASSED                                              [100%]
${SUBTEST_SECTIONS}${SUBTEST_TOTAL}`,
  xdist: `[gw1] [ 14%] SUBPASSED(i='0') test_a.py::T::test_clean 
[gw1] [ 14%] PASSED test_a.py::T::test_clean 
[gw0] [ 28%] SUBFAILED[a - b] (i=1) test_a.py::T::test_msg 
[gw0] [ 28%] FAILED test_a.py::T::test_msg 
[gw1] [ 42%] SUBFAILED(i=1) test_a.py::T::test_u 
[gw1] [ 42%] PASSED test_a.py::T::test_u 
[gw0] [ 57%] SUBFAILED[even] (i=1) test_a.py::test_sub 
[gw0] [ 57%] FAILED test_a.py::test_sub 
[gw0] [ 71%] SUBFAILED(p='a b') test_a.py::test_par[a b] 
[gw0] [ 71%] FAILED test_a.py::test_par[a b] 
[gw0] [ 85%] PASSED test_a.py::test_par[c] 
[gw0] [100%] PASSED test_a.py::test_skip 
${SUBTEST_SECTIONS}${SUBTEST_TOTAL}`,
  "progress letters": `test_a.py .F.uFuF..                                                      [100%]
${SUBTEST_SECTIONS}${SUBTEST_TOTAL}`,
  "pytest-subtests plugin": `test_a.py::T::test_clean PASSED                                          [ 14%]
test_a.py::T::test_msg FAILED                                            [ 28%]
test_a.py::T::test_u PASSED                                              [ 42%]
test_a.py::test_sub [even] (i=0) SUBPASS                                 [ 57%]
test_a.py::test_sub [even] (i=1) SUBFAIL                                 [ 57%]
test_a.py::test_sub PASSED                                               [ 57%]
test_a.py::test_par[a b] (p='a b') SUBFAIL                               [ 71%]
test_a.py::test_par[a b] PASSED                                          [ 71%]
test_a.py::test_par[c] (p='c PASSED d') SUBPASS                          [ 85%]
test_a.py::test_par[c] PASSED                                            [ 85%]
test_a.py::test_skip [s] SUBSKIP (no)                                    [100%]
test_a.py::test_skip PASSED                                              [100%]
${plugin(SUBTEST_SECTIONS)}============== 5 failed, 6 passed, 4 subtests passed in 0.06s ==============
`,
};

describe("pytest subtests", () => {
  for (const [name, text] of Object.entries(SUBTEST_RUNS)) {
    it(`a failed subtest fails its test: ${name}`, async () => {
      const r = results(text);
      expect(r.roots.map((n) => n.name)).toEqual(["test_a.py"]);
      expect((await rerunIds(r)).sort()).toEqual([
        "test_a.py::T::test_msg",
        "test_a.py::T::test_u",
        "test_a.py::test_par[a b]",
        "test_a.py::test_sub",
      ]);
      expect(at(r, "test_a.py", "T", "test_u")?.output[0]).toBe("T.test_u (i=1)");
      expect(output(r, "test_a.py", "T", "test_u")).toContain("1 == 1");
      expect(at(r, "test_a.py", "T", "test_u")?.location).toMatchObject({ path: "test_a.py", line: 7 });
      const msg = output(r, "test_a.py", "T", "test_msg");
      expect(msg).toContain("T.test_msg [a - b] (i=1)");
      expect(msg).toContain("boom - x");
      expect(msg).toContain("AssertionError: own");
      expect(output(r, "test_a.py", "test_sub")).toContain("assert 1 != 1");
      expect(output(r, "test_a.py", "test_par", "[a b]")).toContain("'a b' == 'c'");
      expect(at(r, "test_a.py", "test_par", "[a b]")?.location?.line).toBe(35);
      // Subtests aren't tests of their own: 7 tests ran.
      expect(r.counts()).toMatchObject({ passed: 3, failed: 4 });
    });
  }

  it("passed and skipped subtests leave their test's own result", () => {
    const r = results(`test_a.py::test_ok SUBPASSED[a PASSED b]                                 [ 50%]
test_a.py::test_ok SUBSKIPPED[s] (no)                                    [ 50%]
test_a.py::test_ok SUBXFAIL(i=1) (known)                                 [ 50%]
test_a.py::test_ok SKIPPED (later)                                       [ 50%]
test_a.py::test_case[x SUBFAILED(i=1)] PASSED                            [100%]
`);
    expect(at(r, "test_a.py")!.children.map((n) => n.name)).toEqual(["test_ok", "test_case"]);
    expect(at(r, "test_a.py", "test_ok")?.own).toBe("skipped");
    expect(at(r, "test_a.py", "test_case", "[x SUBFAILED(i=1)]")?.own).toBe("passed");
  });

  it("reads each progress column style after a failed subtest", () => {
    for (const progress of ["", "   [ 33%]", "   [ 4/10]", "   412.1us"]) {
      const r = results(`test_a.py::test_sub SUBFAILED[even] (i=1)${progress}

=================================== FAILURES ===================================
____________________________ test_sub [even] (i=1) _____________________________
E               assert 1 != 1
`);
      expect(r.roots.map((n) => n.name)).toEqual(["test_a.py"]);
      expect(output(r, "test_a.py", "test_sub")).toContain("assert 1 != 1");
    }
  });

  it("subtests with one name in two files go to the test each belongs to", () => {
    const section = (file: string) => `____________________________ test_sub (i=1) _____________________________
E   from ${file}

${file}:3: AssertionError
`;
    const r = results(`a.py u.                                                                  [ 50%]
b.py u.                                                                  [100%]

=================================== FAILURES ===================================
${section("a.py")}${section("b.py")}${SUMMARY}SUBFAILED(i=1) a.py::test_sub - from a.py
SUBFAILED(i=1) b.py::test_sub - from b.py
============================== 2 failed, 2 passed in 0.01s ===============================
`);
    expect(output(r, "a.py", "test_sub")).toContain("from a.py");
    expect(output(r, "b.py", "test_sub")).toContain("from b.py");
    expect(r.counts()).toMatchObject({ passed: 0, failed: 2 });
  });

  it("a file keeps its result when tests were rerun (pytest-rerunfailures)", () => {
    const r = results(`test_a.py R..                                                            [ 50%]
test_b.py RRF                                                            [ 75%]
test_c.py Rs                                                             [100%]
`);
    expect(r.roots.map((n) => [n.name, n.own])).toEqual([
      ["test_a.py", "passed"],
      ["test_b.py", "failed"],
      ["test_c.py", "skipped"],
    ]);
  });

  it("leaves a file without a result while its failed subtests aren't named", () => {
    const r = results("test_a.py ..                    [ 40%]\ntest_b.py u.                    [ 80%]\n");
    expect(r.roots.map((n) => [n.name, n.own])).toEqual([["test_a.py", "passed"]]);
  });

  it("counts a test skipped after a failed subtest once", () => {
    const r = results(`test_a.py::test_x SUBFAILED(i=1)                                         [ 50%]
test_a.py::test_x SKIPPED (later)                                        [ 50%]
test_a.py::test_y PASSED                                                 [100%]
=================== 1 failed, 1 passed, 1 skipped in 0.01s ====================
`);
    expect(r.counts()).toMatchObject({ passed: 1, failed: 1, skipped: 0, total: 2 });
  });

  it("keeps a failure's lines that look like progress", () => {
    const r = results(`test_a.py::test_x FAILED                                                 [100%]

=================================== FAILURES ===================================
____________________________________ test_x ____________________________________
----------------------------- Captured stdout call -----------------------------
setup.py -
`);
    expect(output(r, "test_a.py", "test_x")).toContain("setup.py -");
    expect(r.roots.map((n) => n.name)).toEqual(["test_a.py"]);
  });

  it("reads a pytest banner and result lines a test printed inside a failure section", () => {
    const r = results(`test_a.py::test_x FAILED                                                 [100%]

=================================== FAILURES ===================================
____________________________________ test_x ____________________________________
=================================== FAILURES ===================================
____________________________________ test_y ____________________________________
test_a.py::test_y FAILED
============================== 2 failed in 0.01s ===============================
`);
    expect(at(r, "test_a.py", "test_x")?.own).toBe("failed");
    expect(at(r, "test_a.py", "test_y")?.own).toBe("failed");
    expect(r.counts()).toMatchObject({ passed: 0, failed: 2, total: 2 });
  });

  it("reads a short summary line a test printed inside a failure section", () => {
    const r = results(`test_a.py::test_x FAILED                                                 [100%]

=================================== FAILURES ===================================
____________________________________ test_x ____________________________________
FAILED test_a.py::test_x - boom
============================== 1 failed in 0.01s ===============================
`);
    expect(at(r, "test_a.py", "test_x")?.own).toBe("failed");
    expect(r.roots.map((n) => n.name)).toEqual(["test_a.py"]);
    expect(r.counts()).toMatchObject({ passed: 0, failed: 1, total: 1 });
  });

  it("keeps captured lines that lack a result prefix as failure output", () => {
    const long = `${"A".repeat(4096)} tests/other.py ${"B".repeat(4096)}`;
    const r = results(`test_a.py::test_x FAILED                                                 [100%]

=================================== FAILURES ===================================
____________________________________ test_x ____________________________________
${long}
note: test_a.py::test_y PASSED
ERROR tests/other.py
_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _
= not a summary
============================== 1 failed in 0.01s ===============================
`);
    const out = output(r, "test_a.py", "test_x");
    expect(out).toContain(long);
    expect(out).toContain("note: test_a.py::test_y PASSED");
    expect(out).toContain("ERROR tests/other.py");
    expect(out).toContain("_ _ _ _");
    expect(out).toContain("= not a summary");
    expect(at(r, "test_a.py")!.children.map((n) => n.name)).toEqual(["test_x"]);
    expect(r.counts()).toMatchObject({ passed: 0, failed: 1, total: 1 });
  });

  it("a passing test opens at its def whatever file its output names (-rA)", () => {
    const r = results(`test_a.py::test_ok PASSED                                                [100%]

==================================== PASSES ====================================
___________________________________ test_ok ____________________________________
lib/foo.py:10: DeprecationWarning: x
${SUMMARY}PASSED test_a.py::test_ok
============================== 1 passed in 0.01s ===============================
`);
    expect(output(r, "test_a.py", "test_ok")).toContain("lib/foo.py:10");
    expect(at(r, "test_a.py", "test_ok")?.location).toMatchObject({ path: "test_a.py", test: ["test_ok"] });
  });

  it("doesn't take printed text for a test or a file (-s)", () => {
    const r = results(`test_a.py::test_x working... SUBFAILED(i=1)
test_a.py::test_x working... (i=1) SUBFAIL
run.py -F
manage.py -x
test_a.py::test_x FAILED
`);
    expect(r.roots.map((n) => n.name)).toEqual(["test_a.py"]);
    expect(at(r, "test_a.py")!.children.map((n) => n.name)).toEqual(["test_x"]);
  });
});
