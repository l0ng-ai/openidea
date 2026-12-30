import { describe, expect, it } from "vitest";
import { formatSpans } from "./messageFormat";

const shown = (text: string) =>
  formatSpans(text, [], []).map((s) => [s.kind, text.slice(s.inner.from, s.inner.to)] as const);

describe("formatSpans", () => {
  it("finds code, bold, italic, headings and bullets", () => {
    expect(shown("run `pnpm test`, **not** *now*")).toEqual([
      ["code", "pnpm test"],
      ["strong", "not"],
      ["em", "now"],
    ]);
    expect(shown("## Goal\n- one\n  - two")).toEqual([
      ["heading", "Goal"],
      ["bullet", ""],
      ["bullet", ""],
    ]);
    expect(shown("这是**重点**内容")).toEqual([["strong", "重点"]]);
  });

  it("nests italic and code in bold, and takes nothing from inside code", () => {
    expect(shown("**use `a` *now* too**")).toEqual([
      ["strong", "use `a` *now* too"],
      ["code", "a"],
      ["em", "now"],
    ]);
    expect(shown("`a **b** c`")).toEqual([["code", "a **b** c"]]);
  });

  it.each([
    "__init__",
    "snake_case_names",
    "*.ts",
    "src/**",
    "**kwargs",
    "a * b * c",
    "*.ts and src/*",
    "src/** and **/*.ts",
    "f(*args, **kwargs)",
    "def f(**a, **b):",
    "int *p = *q;",
    "/* a comment */",
    "#12 is a number",
    "- - -",
    "* * *",
    "an open ` and **bold",
    "```",
    "# a comment",
    " * a line of a comment",
    "now=`date`",
    "\\*no\\* and \\`no\\`",
  ])("leaves %s as written", (text) => {
    expect(shown(text)).toEqual([]);
  });

  it("leaves a pasted log as written", () => {
    const log = [
      "2026-12-29 10:02:11 INFO  [main] *** Starting build ***",
      "> Task :app:compileKotlin FAILED",
      "* What went wrong:",
      "Execution failed for task ':app:compileKotlin'.",
      "* Connected to localhost (127.0.0.1) port 8080",
      "make: *** No rule to make target `foo', needed by `bar'.  Stop.",
      "** BUILD FAILED **",
      '  File "/app/__init__.py", line 3, in __call__',
      "# 3 tests failed",
      "--- FAIL: TestLogin (0.00s)",
    ].join("\n");
    expect(shown(log)).toEqual([]);
  });

  it.each([
    "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,3 @@\n ## Usage\n- old **bold** line",
    "@@ -4,2 +4 @@ class A\n- * `old` comment\n- **gone**",
    "- use `npm`\n+ use `pnpm`",
  ])("leaves a pasted diff as written: %j", (diff) => {
    expect(shown(diff)).toEqual([]);
  });

  it("leaves marks that would cut a link, or hide a file, as written", () => {
    const text = "[a *b* c](https://x.y) `@a.ts`";
    const link = { from: 0, to: 22 };
    const file = { from: 24, to: 29 };
    expect(formatSpans(text, [link, file], [file])).toEqual([]);
    expect(formatSpans("**see @a.ts now**", [{ from: 6, to: 11 }], [{ from: 6, to: 11 }])).toHaveLength(1);
  });
});
