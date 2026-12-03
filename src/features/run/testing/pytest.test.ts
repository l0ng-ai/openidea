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
