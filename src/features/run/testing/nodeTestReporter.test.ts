// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodeOutput, nodeStatus, parseAll, TestResults } from "./index";
import { withNodeTestReporter } from "./nodeTest";
import { recordsParser } from "./records";
import { failedTestPaths } from "./rerun";

const project = mkdtempSync(join(tmpdir(), "node-test-reporter-"));
afterAll(() => rmSync(project, { recursive: true, force: true }));

/** `node --test` on one file, the way the IDE runs it: its exit code and test tree. */
function run(file: string, source: string) {
  writeFileSync(join(project, file), `import { describe, it } from "node:test";\n${source}`);
  const { NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env as Record<string, string>;
  const result = spawnSync(process.execPath, ["--test", file], {
    cwd: project,
    env: withNodeTestReporter(env),
    encoding: "utf8",
  });
  const tree = new TestResults();
  tree.apply(parseAll(recordsParser(), result.stdout));
  const node = (...path: string[]) => tree.get([file, ...path].join("\u0000"))!;
  return { exit: result.status, tree, node };
}

describe("the node:test reporter", () => {
  it("doesn't fail a run over a todo test, keeping what the test threw", () => {
    const { exit, tree, node } = run(
      "todo.test.mjs",
      `it("option", { todo: true }, () => { throw new Error("not written"); });
       it("reason", { todo: "later" }, () => { throw new Error("not written"); });
       it("context", (t) => { t.todo(); throw new Error("not written"); });
       describe("suite", () => {
         it.todo("method", () => { throw new Error("not written"); });
         it("passes", () => {});
       });`,
    );
    expect(exit).toBe(0);
    for (const path of [["option"], ["reason"], ["context"], ["suite", "method"]]) {
      expect(node(...path).own).toBe("skipped");
      expect(nodeOutput(node(...path)).join("\n")).toContain("Error: not written");
    }
    expect(nodeStatus(node("suite"))).toBe("passed");
    expect(tree.counts()).toMatchObject({ passed: 1, failed: 0, skipped: 4 });
    expect(failedTestPaths(tree)).toEqual([]);
  });

  it("still fails a test beside a todo one", () => {
    const { exit, tree, node } = run(
      "mixed.test.mjs",
      `describe("suite", () => {
         it.todo("todo", () => { throw new Error("not written"); });
         it("broken", () => { throw new Error("broken"); });
       });`,
    );
    expect(exit).toBe(1);
    expect(nodeStatus(node("suite"))).toBe("failed");
    expect(failedTestPaths(tree)).toEqual([["mixed.test.mjs", "suite", "broken"]]);
  });
});
