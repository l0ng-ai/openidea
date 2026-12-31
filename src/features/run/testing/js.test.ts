import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { jsParser, parseAll, TestResults } from "./index";
import { failedTestPaths, rerunFailedConfigs } from "./rerun";

const cfg = (args: string[], command = "pnpm", kind = "npm"): RunConfig => ({
  id: "npm:test",
  name: "npm test",
  kind,
  command,
  args,
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
});
const results = (text: string) => {
  const r = new TestResults();
  r.apply(parseAll(jsParser(), text));
  return r;
};
const at = (r: TestResults, ...path: string[]) => r.get(path.join("\u0000"));
const rerun = (config: RunConfig, r: TestResults) =>
  (rerunFailedConfigs(config, failedTestPaths(r)) as RunConfig[]).map((c) => c.args);

/** Vitest 5.0.5, default reporter (code frames left out). */
const DETAILS = (label = (_file: string) => "") => `
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 4 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  ${label("my dir/some file.test.ts")}my dir/some file.test.ts > a > b > c > spaces
AssertionError: expected 1 to be 4 // Object.is equality
 ❯ my dir/some file.test.ts:2:80

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/4]⎯

 FAIL  ${label("my dir/some file.test.ts")}my dir/some file.test.ts > a > x › y
AssertionError: expected 1 to be 5 // Object.is equality
 ❯ my dir/some file.test.ts:2:127

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/4]⎯

 FAIL  ${label("app/(auth)/login.test.ts")}app/(auth)/login.test.ts > login > rejects x > 0
AssertionError: expected 1 to be 2 // Object.is equality
 ❯ app/(auth)/login.test.ts:2:87

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/4]⎯

 FAIL  ${label("app/[id]/page.test.ts")}app/[id]/page.test.ts > top > level
AssertionError: expected 1 to be 3 // Object.is equality
 ❯ app/[id]/page.test.ts:2:37

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[4/4]⎯


 Test Files  3 failed | 1 passed (4)
      Tests  4 failed | 5 passed (9)
   Duration  184ms (transform 57ms)
`;
const VITEST_5 = ` RUN  v5.0.5 /p

 ✓ lib/login.test.ts (2 tests) 1ms
stdout | app/(auth)/login.test.ts > login > rejects x > 0
hello

 ❯ app/[id]/page.test.ts (2 tests | 1 failed) 3ms
   × top > level 3ms
   ✓ plain 0ms
 ❯ app/(auth)/login.test.ts (2 tests | 1 failed) 4ms
   ❯ login (2)
     × rejects x > 0 3ms
     ✓ ok 0ms
 ❯ my dir/some file.test.ts (3 tests | 2 failed) 4ms
   ❯ a (3)
     ❯ b > c (1)
       × spaces 3ms
     × x › y 0ms
     ✓ fine 0ms
${DETAILS()}`;

const TITLES: string[][] = [
  ["app/[id]/page.test.ts", "top > level"],
  ["app/(auth)/login.test.ts", "login", "rejects x > 0"],
  ["my dir/some file.test.ts", "a", "b > c", "spaces"],
  ["my dir/some file.test.ts", "a", "x › y"],
];

describe("Vitest files and titles", () => {
  it("reads them from the tree (Vitest 5)", () => {
    const r = results(VITEST_5);
    expect(r.roots.map((n) => n.name).sort()).toEqual([
      "app/(auth)/login.test.ts",
      "app/[id]/page.test.ts",
      "lib/login.test.ts",
      "my dir/some file.test.ts",
    ]);
    expect(failedTestPaths(r)).toEqual(TITLES);
    for (const [path, line, col] of [
      [TITLES[0]!, 2, 37],
      [TITLES[1]!, 2, 87],
      [TITLES[2]!, 2, 80],
      [TITLES[3]!, 2, 127],
    ] as const)
      expect(at(r, ...path)?.location).toMatchObject({ path: path[0], line, col });
    expect(at(r, ...TITLES[1]!)?.output).toContain("hello");
    expect(at(r, ...TITLES[1]!)?.output).toContain("AssertionError: expected 1 to be 2 // Object.is equality");
    expect(r.counts()).toMatchObject({ failed: 4, passed: 5 });
    expect(r.get("lib/login.test.ts")?.own).toBe("passed");
  });

  it("gives a title the same node when its details come first (stderr)", () => {
    const r = results(` RUN  v5.0.5 /p\n${DETAILS()}${VITEST_5}`);
    expect(failedTestPaths(r)).toHaveLength(4);
  });

  it("leaves out suites Vitest 4 doesn't print, and takes them from the details", () => {
    const r = results(` RUN  v4.0.8 /p

 ❯ app/(auth)/login.test.ts (2 tests | 1 failed) 3ms
     × rejects x > 0 3ms
     ✓ ok 0ms

 FAIL  app/(auth)/login.test.ts > login > rejects x > 0
AssertionError: expected 1 to be 2
`);
    expect(failedTestPaths(r)).toEqual([TITLES[1]]);
  });

  it("reads passing suites of the tree reporter", () => {
    const r = results(` RUN  v5.0.5 /p

 ✓ lib/login.test.ts (2 tests) 1ms
   ✓ login (2)
     ✓ rejects x > 0 0ms
     ✓ ok (2) 0ms
`);
    expect(at(r, "lib/login.test.ts", "login", "rejects x > 0")?.own).toBe("passed");
    expect(at(r, "lib/login.test.ts", "login", "ok (2)")?.own).toBe("passed");
    expect(r.counts().passed).toBe(2);
  });

  it("reads verbose and Vitest 3 lines", () => {
    const verbose = results(` RUN  v5.0.5 /p

 × my dir/some file.test.ts > a > fine 1ms
 ✓ app/(auth)/login.test.ts > login > ok 0ms
`);
    expect(at(verbose, "my dir/some file.test.ts", "a", "fine")?.own).toBe("failed");
    expect(at(verbose, "app/(auth)/login.test.ts", "login", "ok")?.own).toBe("passed");
    const v3 = results(` RUN  v3.2.4 /p

 ❯ app/(auth)/login.test.ts (2 tests | 1 failed) 4ms
   × login > x › y 3ms
   ✓ login > ok 0ms

 FAIL  app/(auth)/login.test.ts > login > x › y
AssertionError: expected 1 to be 2
`);
    expect(failedTestPaths(v3)).toEqual([["app/(auth)/login.test.ts", "login", "x › y"]]);
  });

  it("reads what Vitest prints after a test's duration", () => {
    const v3 = results(` RUN  v3.2.4 /p

 ❯ src/a.test.ts (8 tests | 1 failed | 1 skipped) 816ms 13 MB heap used
   ✓ Cart > flaky 3ms (retry x1)
   ✓ Cart > repeated 0ms (repeat x2)
   ✓ Cart > both 2ms (retry x4) (repeat x1)
   × Cart > always fails 1ms (retry x2)
     → expected 1 to be 2 // Object.is equality
   ✓ Cart > slow flaky  809ms (retry x1)
   ✓ Cart > waits (retry x2) 0ms

 FAIL  src/a.test.ts > Cart > always fails
AssertionError: expected 1 to be 2 // Object.is equality
`);
    expect(v3.get("src/a.test.ts")?.durationMs).toBe(816);
    for (const [name, durationMs] of [
      ["flaky", 3],
      ["repeated", 0],
      ["both", 2],
      ["slow flaky", 809],
      ["waits (retry x2)", 0],
    ] as const)
      expect(at(v3, "src/a.test.ts", "Cart", name), name).toMatchObject({ own: "passed", durationMs });
    expect(failedTestPaths(v3)).toEqual([["src/a.test.ts", "Cart", "always fails"]]);
    expect(v3.counts()).toMatchObject({ failed: 1, passed: 5 });

    const tree = results(` RUN  v5.0.5 /p

 ❯ src/a.test.ts (8 tests | 1 failed | 1 skipped) 812ms
   ❯ Cart (7)
     ✓ flaky 3ms (retry x1)
     × always fails 1ms (retry x2) 12 MB heap used
     ↓ noted 0ms [a [b] c]
   ✓ top flaky 0ms (retry x1)

 FAIL  src/a.test.ts > Cart > always fails
AssertionError: expected 1 to be 2 // Object.is equality
`);
    expect(at(tree, "src/a.test.ts", "Cart", "flaky")?.own).toBe("passed");
    expect(at(tree, "src/a.test.ts", "Cart", "noted")?.own).toBe("skipped");
    expect(at(tree, "src/a.test.ts", "top flaky")?.own).toBe("passed");
    expect(failedTestPaths(tree)).toEqual([["src/a.test.ts", "Cart", "always fails"]]);
    expect(tree.counts().failed).toBe(1);

    const verbose = results(` RUN  v5.0.5 /p

 ✓ src/a.test.ts > Cart > both 4ms (retry x2) (repeat x1) 12 MB heap used
 ✓ src/a.test.ts > Cart > waits (retry x2) 0ms 11 MB heap used
`);
    expect(at(verbose, "src/a.test.ts", "Cart", "both")?.durationMs).toBe(4);
    expect(at(verbose, "src/a.test.ts", "Cart", "waits (retry x2)")?.durationMs).toBe(0);
  });

  it("keeps titles that look like those notes", () => {
    const names = (text: string) => results(text).roots[0]!.children.map((n) => n.name);
    expect(
      names(` RUN  v5.0.5 /p

 ✓ src/a.test.ts > waits (retry x2) 0ms
 ✓ src/a.test.ts > waits 5ms [fast] 1ms
 ✓ src/a.test.ts > caps at 12 MB heap used 1ms 11 MB heap used
 ↓ src/a.test.ts > waits 5ms [slow] 0ms [not today]
 ↓ src/a.test.ts > parses [1, 2]
 ↓ src/a.test.ts > waits 5ms (retry x2)
`),
    ).toEqual([
      "waits (retry x2)",
      "waits 5ms [fast]",
      "caps at 12 MB heap used",
      "waits 5ms [slow]",
      "parses [1, 2]",
      "waits 5ms (retry x2)",
    ]);
    // Neither Vitest 2 nor Jest prints a duration for a fast test, or retries.
    expect(names(" RUN  v2.1.9 /p\n\n × src/a.test.ts > waits 5ms (retry x2)")).toEqual(["waits 5ms (retry x2)"]);
    const jest = results("FAIL src/a.test.js\n  ✕ waits 5ms (retry x2)\n\n  ● waits 5ms (retry x2)\n");
    expect(failedTestPaths(jest)).toEqual([["src/a.test.js", "waits 5ms (retry x2)"]]);
  });

  it("gives a file that cannot be loaded its error", () => {
    const r = results(` RUN  v5.0.5 /p

 ❯ app/(auth)/bad.test.ts (0 test)

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  app/(auth)/bad.test.ts [ app/(auth)/bad.test.ts ]
Error: Cannot find module './nope'
 ❯ app/(auth)/bad.test.ts:1:1
`);
    expect(failedTestPaths(r)).toEqual([["app/(auth)/bad.test.ts"]]);
    expect(r.get("app/(auth)/bad.test.ts")?.output).toContain("Error: Cannot find module './nope'");
  });
});

describe("Vitest projects", () => {
  const PROJECTS = ` RUN  v5.0.5 /p

 ✓ |unit| lib/login.test.ts (2 tests) 1ms
 ❯ |web ui| lib/login.test.ts (2 tests | 1 failed) 1ms
   ❯ login (2)
     × ok 3ms
stdout | app/(auth)/login.test.ts > login > rejects x > 0
hello

 ❯ |web ui| app/(auth)/login.test.ts (2 tests | 1 failed) 4ms
   ❯ login (2)
     × rejects x > 0 3ms

 FAIL  |web ui| lib/login.test.ts > login > ok
AssertionError: expected 1 to be 9
 ❯ lib/login.test.ts:2:8

 FAIL  |web ui| app/(auth)/login.test.ts > login > rejects x > 0
AssertionError: expected 1 to be 2
 ❯ app/(auth)/login.test.ts:2:87

`;
  it("keeps a file's runs apart, under the file", () => {
    const r = results(PROJECTS);
    expect(r.roots.map((n) => n.name)).toEqual(["lib/login.test.ts", "app/(auth)/login.test.ts"]);
    expect(at(r, "lib/login.test.ts", "|unit|")?.own).toBe("passed");
    expect(failedTestPaths(r)).toEqual([
      ["lib/login.test.ts", "|web ui|", "login", "ok"],
      ["app/(auth)/login.test.ts", "|web ui|", "login", "rejects x > 0"],
    ]);
    const output = at(r, "app/(auth)/login.test.ts", "|web ui|", "login", "rejects x > 0")!.output;
    expect(output[0]).toBe("hello");
    expect(r.get("app/(auth)/login.test.ts")!.children).toHaveLength(1);
  });

  it("reruns in the project that failed", () => {
    expect(rerun(cfg(["vitest", "run", "--project", "unit"], "npx", "npm"), results(PROJECTS))).toEqual([
      [
        "vitest",
        "run",
        "lib/login.test.ts",
        "app/(auth)/login.test.ts",
        "-t",
        "^(?:login (?:[>\\u203a] )?ok|login (?:[>\\u203a] )?rejects x > 0)$",
        "--project",
        "web ui",
      ],
    ]);
  });
});

describe("Jest files and titles", () => {
  /** Jest 30.5 \`--verbose\` (code frames left out). */
  const JEST = `FAIL app/[id]/page.test.js
  ✕ top > level (1 ms)
  ✓ plain

  ● top > level

    expect(received).toBe(expected) // Object.is equality

      at Object.toBe (app/[id]/page.test.js:2:37)

FAIL app/(auth)/login.test.js (5.2 s)
  login
    ✕ rejects x > 0 (2 ms)
    ✓ ok

  ● login › rejects x > 0

    expect(received).toBe(expected) // Object.is equality

      at Object.toBe (app/(auth)/login.test.js:2:87)

FAIL src/some file.test.js
  a
    ✕ x › y
    ✓ fine
    b > c
      ✕ spaces

  ● a › x › y

    expect(received).toBe(expected) // Object.is equality

      at Object.toBe (src/some file.test.js:2:127)

  ● a › b > c › spaces

    expect(received).toBe(expected) // Object.is equality

      at Object.toBe (/p/(auth)../../../../../src/some file.test.js:2:80)

PASS lib/login.test.js
  login
    ✓ rejects x > 0
    ✓ ok

Test Suites: 3 failed, 1 passed, 4 total
Tests:       4 failed, 5 passed, 9 total
Time:        0.149 s, estimated 1 s
`;
  it("reads them", () => {
    const r = results(JEST);
    expect(failedTestPaths(r)).toEqual([
      ["app/[id]/page.test.js", "top > level"],
      ["app/(auth)/login.test.js", "login", "rejects x > 0"],
      ["src/some file.test.js", "a", "x › y"],
      ["src/some file.test.js", "a", "b > c", "spaces"],
    ]);
    expect(at(r, "app/(auth)/login.test.js", "login", "rejects x > 0")?.location).toMatchObject({
      path: "app/(auth)/login.test.js",
      line: 2,
      col: 87,
    });
    expect(at(r, "src/some file.test.js", "a", "x › y")?.location).toMatchObject({ path: "src/some file.test.js" });
    // Jest misprints absolute paths with parentheses: no such file.
    expect(at(r, "src/some file.test.js", "a", "b > c", "spaces")?.location).toBeUndefined();
    expect(r.counts()).toMatchObject({ failed: 4, passed: 5 });
  });

  it("leaves out the project's display name", () => {
    const r = results(`PASS unit lib/login.test.js\nFAIL web ui app/(auth)/login.test.js\n  ● login › fails\n`);
    expect(r.roots.map((n) => n.name)).toEqual(["lib/login.test.js", "app/(auth)/login.test.js"]);
  });

  it("doesn't take a file's console output for a failed test", () => {
    const r = results(`PASS lib/login.test.js
  ● Console

    console.log
      hello

Tests:       2 passed, 2 total
`);
    expect(failedTestPaths(r)).toEqual([]);
    expect(r.get("lib/login.test.js")?.own).toBe("passed");
  });
});

describe("rerun of Vitest and Jest tests", () => {
  const paths = [["app/(auth)/login.test.ts", "login", "rejects x", "0"]];
  const args = (config: RunConfig) => (rerunFailedConfigs(config, paths) as RunConfig[]).map((c) => c.args);
  // A title split at its own " > " still matches: the runners join suites and test by a space.
  const name = "^(?:login (?:[>\\u203a] )?rejects x (?:[>\\u203a] )?0)$";

  it("names the file as the runner reads it: Vitest as text, Jest as a pattern", () => {
    expect(args(cfg(["vitest", "run"], "npx"))).toEqual([["vitest", "run", "app/(auth)/login.test.ts", "-t", name]]);
    expect(args(cfg(["jest"], "npx"))).toEqual([["jest", "app/\\(auth\\)/login\\.test\\.ts", "-t", name]]);
  });

  it("names it both ways for a script that may run either", () => {
    expect(args(cfg(["run", "test"]))).toEqual([
      ["run", "test", "app/(auth)/login.test.ts", "app/\\(auth\\)/login\\.test\\.ts", "-t", name],
    ]);
  });

  it("finds the split title", () => {
    const pattern = new RegExp(name);
    expect(pattern.test("login rejects x > 0")).toBe(true);
    expect(pattern.test("login rejects x 0")).toBe(true);
    expect(pattern.test("login rejects x - 0")).toBe(false);
  });
});
