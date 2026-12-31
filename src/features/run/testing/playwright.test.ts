import { afterEach, describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { testBasesFor } from "../context";
import { detectRunTargets, targetConfig } from "../targets";
import { createTestParser, frameworkFor, nodeOutput, parseAll, TestResults, withTestReporting } from "./index";
import { failedTestPaths, rerunFailedConfigs, testsConfigs } from "./rerun";
import { clearTestStates, recordTestStates, testState } from "./states";

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: over.kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: "js-debug",
  ...over,
});

/** `npm run e2e` whose script is `playwright test` (detection records the runner). */
const script = cfg({ id: "npm:e2e", kind: "npm", command: "npm", args: ["run", "e2e"], testRunner: "playwright" });
/** The configuration detected for a `playwright.config.ts` no script runs. */
const npx = cfg({ id: "playwright", kind: "node", command: "npx", args: ["playwright", "test"] });

function results(text: string, config: RunConfig = script) {
  const r = new TestResults();
  r.apply(parseAll(createTestParser(config), text));
  return r;
}

const key = (...path: string[]) => path.join("\u0000");

// `npx playwright test --reporter=list` in a Windows console (no UTF-8 marks), as printed.
const WINDOWS = `
Running 5 tests using 1 worker

  ok 1 tests\\cart.spec.ts:4:3 › cart › adds items (2ms)
  ok 2 tests\\cart.spec.ts:8:5 › cart › totals › sums (0ms)
  x  3 tests\\cart.spec.ts:12:3 › cart › fails (1ms)
  -  4 tests\\cart.spec.ts:15:8 › cart › skipped one
hello from test
  ok 5 tests\\cart.spec.ts:18:1 › top level (0ms)


  1) tests\\cart.spec.ts:12:3 › cart › fails ───────────────────────────────────────

    Error: expect(received).toBe(expected) // Object.is equality

    Expected: 2
    Received: 1

      11 |   });
      12 |   test("fails", () => {
    > 13 |     expect(1).toBe(2);
         |               ^
      14 |   });
        at C:\\work\\shop\\tests\\cart.spec.ts:13:15

  1 failed
    tests\\cart.spec.ts:12:3 › cart › fails ───────────────────────────────────────
  1 skipped
  3 passed (563ms)
`;

// macOS / Linux, with projects and a retried test.
const PROJECTS = `
Running 4 tests using 2 workers

  ✓  1 [chromium] › e2e/home.spec.ts:3:5 › home › has title (1.2s)
  ✘  2 [firefox] › e2e/home.spec.ts:3:5 › home › has title (5.0s)
  ✓  3 [firefox] › e2e/home.spec.ts:3:5 › home › has title (retry #1) (980ms)
  ✘  4 [chromium] › e2e/home.spec.ts:9:5 › home › links @smoke (1.0m)

  1) [chromium] › e2e/home.spec.ts:9:5 › home › links @smoke ──────────────────────

    Error: Timed out 5000ms waiting for expect(locator).toBeVisible()

  1 failed
    [chromium] › e2e/home.spec.ts:9:5 › home › links @smoke ────────────────────────
  1 flaky
    [firefox] › e2e/home.spec.ts:3:5 › home › has title ────────────────────────────
  1 passed (1.1m)
`;

describe("Playwright list reporter", () => {
  it("builds the tree from file, describe chain and title, with durations and locations", () => {
    const r = results(WINDOWS);
    expect(r.counts()).toMatchObject({ passed: 3, failed: 1, skipped: 1 });
    expect(r.roots.map((n) => n.name)).toEqual(["tests/cart.spec.ts"]);
    const sums = r.get(key("tests/cart.spec.ts", "cart", "totals", "sums"))!;
    expect(sums.own).toBe("passed");
    expect(sums.durationMs).toBe(0);
    expect(sums.location).toEqual({ path: "tests/cart.spec.ts", line: 8, col: 5, resolve: "path" });
    expect(r.get(key("tests/cart.spec.ts", "cart", "skipped one"))?.own).toBe("skipped");
    expect(r.get(key("tests/cart.spec.ts", "top level"))?.own).toBe("passed");
    expect(r.summary).toMatchObject({ passed: 3, failed: 1, skipped: 1, durationMs: 563 });
  });

  it("keeps a failure's details, up to the summary", () => {
    const r = results(WINDOWS);
    const failure = r.firstFailure()!;
    expect(failure.path).toEqual(["tests/cart.spec.ts", "cart", "fails"]);
    expect(failure.location).toMatchObject({ path: "tests/cart.spec.ts", line: 12 });
    const output = nodeOutput(failure).join("\n");
    expect(output).toContain("Expected: 2");
    expect(output).toContain("at C:\\work\\shop\\tests\\cart.spec.ts:13:15");
    expect(output).not.toContain("1 skipped");
  });

  it("groups by project; a test that passed only on a retry (flaky) stays failed", () => {
    const r = results(PROJECTS);
    expect(r.get(key("e2e/home.spec.ts", "[chromium]", "home", "has title"))?.own).toBe("passed");
    const firefox = r.get(key("e2e/home.spec.ts", "[firefox]", "home", "has title"))!;
    expect(firefox.own).toBe("failed");
    expect(firefox.durationMs).toBe(980);
    const links = r.get(key("e2e/home.spec.ts", "[chromium]", "home", "links @smoke"))!;
    expect(links.own).toBe("failed");
    expect(links.durationMs).toBe(60_000);
    expect(nodeOutput(links).join("\n")).toContain("Timed out 5000ms");
    expect(r.counts()).toMatchObject({ passed: 1, failed: 2 });
  });
});

// Printed by Playwright 1.64: the header of a failure ends with the steps it happened in, and has no rule when
// it is wider than 100 columns.
const STEPS = `
Running 5 tests using 1 worker

  ✘  1 [chromium] › tests/cart.spec.ts:4:3 › cart › opens (4ms)
  ✘  2 [chromium] › tests/cart.spec.ts:4:3 › cart › opens (retry #1) (15ms)
  ✘  3 [chromium] › tests/cart.spec.ts:11:3 › cart › tagged @smoke (3ms)
  ✘  4 [chromium] › tests/cart.spec.ts:31:1 › top › level (4ms)
  ✘  5 [chromium] › tests/cart.spec.ts:36:1 › a very long title that goes on and on until the line is wider than the terminal (6ms)
  ✘  6 [chromium] › tests/cart.spec.ts:41:1 › no step (4ms)


  1) [chromium] › tests/cart.spec.ts:4:3 › cart › opens › open the cart › check the total ──────────

    Error: in nested steps

    Retry #1 ───────────────────────────────────────────────────────────────────────────────────────

    Error: in nested steps again

  2) [chromium] › tests/cart.spec.ts:11:3 › cart › tagged @smoke › open the cart ───────────────────

    Error: in a tagged test

  3) [chromium] › tests/cart.spec.ts:31:1 › top › level › a › b ────────────────────────────────────

    Error: in a step with a separator

  4) [chromium] › tests/cart.spec.ts:36:1 › a very long title that goes on and on until the line is wider than the terminal › a step

    Error: under a wide header

  5) [chromium] › tests/cart.spec.ts:41:1 › no step ────────────────────────────────────────────────

    Error: outside steps

  5 failed
`;

describe("Playwright failures inside test.step", () => {
  const file = "tests/cart.spec.ts";
  /** The error lines of every node that has output, by its path. */
  const errors = (r: TestResults) => {
    const found: Record<string, string[]> = {};
    const visit = (n: TestResults["roots"][number]) => {
      const lines = n.output.map((l) => l.trim()).filter((l) => l.startsWith("Error: "));
      if (lines.length) found[n.path.join("/")] = lines;
      n.children.forEach(visit);
    };
    r.roots.forEach(visit);
    return found;
  };

  it("belong to the test, not to a test named after the step", () => {
    const r = results(STEPS);
    const at = `${file}/[chromium]`;
    expect(errors(r)).toEqual({
      [`${at}/cart/opens`]: ["Error: in nested steps", "Error: in nested steps again"],
      [`${at}/cart/tagged @smoke`]: ["Error: in a tagged test"],
      [`${at}/top/level`]: ["Error: in a step with a separator"],
      [`${at}/a very long title that goes on and on until the line is wider than the terminal`]: [
        "Error: under a wide header",
      ],
      [`${at}/no step`]: ["Error: outside steps"],
    });
    expect(r.get(key(file, "[chromium]", "cart", "opens"))!.children).toEqual([]);
    expect(r.counts()).toMatchObject({ passed: 0, failed: 5 });
  });

  it("are told from a test of the same titles by the line it is declared at", () => {
    // `test("opens")` with a step "cart", and `describe("opens")` with a test "cart".
    const r = results(`
  ✘  1 ${file}:1:1 › opens (4ms)
  ✘  2 ${file}:5:3 › opens › cart (4ms)

  1) ${file}:1:1 › opens › cart ────────────

    Error: in the step

  2) ${file}:5:3 › opens › cart ────────────

    Error: in the test

  2 failed
`);
    expect(errors(r)).toEqual({
      [`${file}/opens`]: ["Error: in the step"],
      [`${file}/opens/cart`]: ["Error: in the test"],
    });
  });

  it("keep numbered lines of the error", () => {
    const r = results(`
  ✘  1 ${file}:1:1 › opens (4ms)
  ✓  2 ${file}:5:1 › closes (1ms)

  1) ${file}:1:1 › opens › read the list ────────────

    Error: list differs
    1) first
    2) ${file}:5:1 › closes
  3) other.spec.ts:1:1 › not run here
    Error: after the list

  1 failed
`);
    expect(errors(r)).toEqual({ [`${file}/opens`]: ["Error: list differs", "Error: after the list"] });
  });
});

describe("Playwright configurations", () => {
  it("are recognised by the recorded runner or the command line", () => {
    expect(frameworkFor(script)).toBe("playwright");
    expect(frameworkFor(npx)).toBe("playwright");
    expect(frameworkFor({ kind: "shell", command: "pnpm exec playwright test --ui", args: [] })).toBe("playwright");
    expect(frameworkFor({ kind: "npm", command: "npm", args: ["run", "test"] })).toBe("js");
  });

  it("report through the list reporter unless the configuration chose one", () => {
    expect(withTestReporting(script).args).toEqual(["run", "e2e", "--", "--reporter=list"]);
    expect(withTestReporting(npx).args).toEqual(["playwright", "test", "--reporter=list"]);
    const chosen = { ...npx, args: ["playwright", "test", "--reporter=dot"] };
    expect(withTestReporting(chosen)).toBe(chosen);
  });

  it("rerun failed tests by file and title, per project", async () => {
    const one = await rerunFailedConfigs(script, failedTestPaths(results(WINDOWS)));
    expect(one.map((c) => c.args)).toEqual([
      ["run", "e2e", "--", "tests/cart.spec.ts", "--grep", "(?:^| )(?:cart(?: @\\S+)* fails)(?: @\\S+)*$"],
    ]);
    expect(new RegExp(one[0]!.args.at(-1)!).test(" cart.spec.ts cart fails @slow")).toBe(true);
    expect(new RegExp(one[0]!.args.at(-1)!).test(" cart.spec.ts cart fails later")).toBe(false);

    const paths = [
      ["e2e/a.spec.ts", "[chromium]", "a", "one"],
      ["e2e/b.spec.ts", "[firefox]", "b.c", "two"],
    ];
    const split = await testsConfigs({ ...npx, args: ["playwright", "test", "--project=webkit"] }, paths, "2 tests");
    expect(split.map((c) => [c.name, c.args])).toEqual([
      [
        "2 tests (chromium)",
        [
          "playwright",
          "test",
          "e2e/a.spec.ts",
          "--grep",
          "(?:^| )(?:a(?: @\\S+)* one)(?: @\\S+)*$",
          "--project",
          "chromium",
        ],
      ],
      [
        "2 tests (firefox)",
        [
          "playwright",
          "test",
          "e2e/b.spec.ts",
          "--grep",
          "(?:^| )(?:b\\.c(?: @\\S+)* two)(?: @\\S+)*$",
          "--project",
          "firefox",
        ],
      ],
    ]);
  });
});

describe("Playwright tags", () => {
  afterEach(clearTestStates);

  const file = "tests/cart.spec.ts";
  const spec = `import { test, expect } from "@playwright/test";
test.describe("cart", { tag: "@cart" }, () => {
  test("adds", { tag: "@smoke" }, () => {});
  test("removes @slow", { tag: ["@smoke", "@slow"] }, () => {});
  test("links @smoke", () => {});
  test("links", () => {});
  test.describe("totals", () => {
    test("sums", { tag: "@a.b" }, () => {});
  });
});
test("top", { tag: "@smoke" }, () => {});
test("plain", () => {});
`;
  // Printed by Playwright 1.64 for `spec`: the tags come after the title, the describe block's first.
  const TAGGED = `
  ✘  1 tests/cart.spec.ts:3:3 › cart › adds @cart @smoke (3ms)
  ✘  2 tests/cart.spec.ts:4:3 › cart › removes @slow @cart @smoke (3ms)
  ✘  3 tests/cart.spec.ts:5:3 › cart › links @smoke @cart (3ms)
  ✓  4 tests/cart.spec.ts:6:3 › cart › links @cart (1ms)
  ✘  5 tests/cart.spec.ts:8:5 › cart › totals › sums @cart @a.b (3ms)
  ✘  6 tests/cart.spec.ts:11:1 › top @smoke (4ms)
  ✓  7 tests/cart.spec.ts:12:1 › plain (3ms)
`;
  const state = (...path: string[]) => testState({ path, file });

  it("color the icons of tests by their title in the source", () => {
    recordTestStates(results(TAGGED));
    const states = detectRunTargets(spec, file).map((t) => [t.path.join("/"), state(...t.path)]);
    expect(states).toEqual([
      ["cart", "failed"],
      ["cart/adds", "failed"],
      ["cart/removes @slow", "failed"],
      ["cart/links @smoke", "failed"],
      ["cart/links", "passed"],
      ["cart/totals", "failed"],
      ["cart/totals/sums", "failed"],
      ["top", "failed"],
      ["plain", "passed"],
    ]);
  });

  it("in a title are part of it, whatever the order of the results", () => {
    const lines = ["  ✘  1 tests/a.spec.ts:1:1 › links @smoke (3ms)", "  -  2 tests/a.spec.ts:2:1 › links"];
    for (const text of [lines, [...lines].reverse()]) {
      clearTestStates();
      recordTestStates(results(text.join("\n")));
      expect(testState({ path: ["links @smoke"], file: "tests/a.spec.ts" })).toBe("failed");
      expect(testState({ path: ["links"], file: "tests/a.spec.ts" })).toBeNull();
    }
    recordTestStates(
      results("  ✘  1 tests/b.spec.ts:1:1 › mails a @b now (3ms)\n  ✘  2 tests/b.spec.ts:2:1 › @c (3ms)"),
    );
    expect(testState({ path: ["mails a"], file: "tests/b.spec.ts" })).toBeNull();
    expect(testState({ path: ["@c"], file: "tests/b.spec.ts" })).toBe("failed");
  });

  it("leave a title without a result when either of two tests may have it", () => {
    // `test("adds", { tag: ["@x", "@y"] })` and `test("adds @a")`.
    recordTestStates(
      results("  ✘  1 tests/cart.spec.ts:1:1 › adds @x @y (3ms)\n  ✓  2 tests/cart.spec.ts:2:1 › adds @a (3ms)"),
    );
    expect(state("adds")).toBeNull();
    expect(state("adds @a")).toBe("passed");
  });

  it("added or removed between runs keep the last result", () => {
    recordTestStates(results("  ✘  1 tests/cart.spec.ts:3:3 › adds @smoke (3ms)"));
    expect(state("adds")).toBe("failed");
    recordTestStates(results("  ✓  1 tests/cart.spec.ts:3:3 › adds (3ms)"));
    expect(state("adds")).toBe("passed");
    recordTestStates(results("  ✘  1 tests/cart.spec.ts:3:3 › adds @slow (3ms)"));
    expect(state("adds")).toBe("failed");
  });

  it("select a rerun's tests where Playwright's grep text has them: after the title that declares them", async () => {
    // `<file> <title> <tags>…`, as `--grep` sees the tests of `spec`.
    const greps = [
      " cart.spec.ts cart @cart adds @smoke",
      " cart.spec.ts cart @cart removes @slow @smoke @slow",
      " cart.spec.ts cart @cart links @smoke",
      " cart.spec.ts cart @cart totals sums @a.b",
      " cart.spec.ts top @smoke",
    ];
    const paths = failedTestPaths(results(TAGGED));
    expect(paths).toHaveLength(greps.length);
    const reruns = await Promise.all(paths.map((path) => testsConfigs(npx, [path], "one test")));
    for (const [i, [rerun]] of reruns.entries()) {
      const re = new RegExp(rerun!.args.at(-1)!);
      expect(greps.filter((g) => re.test(g))).toEqual([greps[i]]);
      expect(re.test(" cart.spec.ts plain")).toBe(false);
    }
    const [links] = await testsConfigs(npx, [[file, "links @smoke"]], "one test");
    const re = new RegExp(links!.args.at(-1)!);
    expect(re.test(" cart.spec.ts links @smoke")).toBe(true);
    expect(re.test(" cart.spec.ts links @smoker")).toBe(false);
    expect(re.test(" cart.spec.ts links @slow")).toBe(false);
  });
});

describe("Playwright gutter targets", () => {
  const spec = [
    'import { test, expect } from "@playwright/test";', // 0
    "",
    "test.describe('cart', () => {", // 2
    "  test.describe.serial('totals', () => {", // 3
    "    test('sums', async ({ page }) => {});", // 4
    "    test.fixme('rounds', async () => {});", // 5
    "  });",
    "  test.fail('known bug', async () => {", // 7
    "    await test.step('opens', async () => {});",
    "  });",
    "});",
  ].join("\n");

  it("finds test.describe blocks and modified tests, not steps", () => {
    expect(detectRunTargets(spec, "e2e/cart.spec.ts").map((t) => [t.line, t.kind, t.path.join("/")])).toEqual([
      [2, "suite", "cart"],
      [3, "suite", "cart/totals"],
      [4, "test", "cart/totals/sums"],
      [5, "test", "cart/totals/rounds"],
      [7, "test", "cart/known bug"],
    ]);
  });

  it("run a test or describe block by its declaration line", () => {
    const [cart, , sums] = detectRunTargets(spec, "e2e/cart.spec.ts");
    expect(targetConfig(sums!, "e2e/cart.spec.ts", [script], spec)?.args).toEqual([
      "run",
      "e2e",
      "--",
      "e2e/cart.spec.ts:5",
    ]);
    const web = { ...npx, cwd: "web", module: "web" };
    expect(targetConfig(cart!, "web/e2e/cart.spec.ts", [web], spec)?.args).toEqual([
      "playwright",
      "test",
      "e2e/cart.spec.ts:3",
    ]);
  });

  it("take node test configurations as bases only when they run Playwright", () => {
    // Jest as imported from JetBrains (`npx jest`): not a base for gutter runs, as before.
    const jest = cfg({ id: "jest", kind: "node", command: "npx", args: ["jest"] });
    expect(testBasesFor("src/cart.test.ts", [jest], "test('adds', () => {});")).toEqual([]);
    expect(testBasesFor("e2e/cart.spec.ts", [jest, npx], spec).map((c) => c.id)).toEqual(["playwright"]);
  });
  it("send specs to Playwright and other tests to the project's other runner", () => {
    const vitest = cfg({ id: "npm:test", kind: "npm", command: "npm", args: ["run", "test"] });
    const configs = [vitest, npx];
    expect(testBasesFor("e2e/cart.spec.ts", configs, spec).map((c) => c.id)).toEqual(["playwright"]);
    const unit = "import { test } from 'vitest';\ntest('adds', () => {});";
    expect(testBasesFor("src/cart.test.ts", configs, unit).map((c) => c.id)).toEqual(["npm:test"]);
    expect(testBasesFor("src/cart.test.ts", configs).map((c) => c.id)).toEqual(["npm:test", "playwright"]);
  });
});
