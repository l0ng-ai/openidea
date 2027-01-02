import { describe, expect, it } from "vitest";
import { findGroupedLink } from "./groupedLinks";

/** `text:path:line[:col]` of every line of `output` that has a grouped location. */
function locations(output: string): string[] {
  const lines = output.split("\n");
  return lines.flatMap((text, i) => {
    let at = i;
    const link = findGroupedLink(text, () => lines[--at] ?? null);
    if (!link) return [];
    expect(text.slice(link.start, link.end)).toBe(link.text);
    return [[link.text, link.path, link.line, link.col].filter((v) => v !== undefined).join(" ")];
  });
}

describe("findGroupedLink", () => {
  it("reads ESLint's results", () => {
    const output = `
/w/src/app.js
   1:7  warning  'a' is assigned a value but never used  no-unused-vars
  12:1  error    'foo' is not defined                    no-undef

/w/src/my dir/b.js
  3:1  error  'foo' is not defined  no-undef

✖ 3 problems (2 errors, 1 warning)
  0 errors and 1 warning potentially fixable with the \`--fix\` option.
`;
    expect(locations(output)).toEqual([
      "1:7 /w/src/app.js 1 7",
      "12:1 /w/src/app.js 12 1",
      "3:1 /w/src/my dir/b.js 3 1",
    ]);
  });

  it("reads Stylelint's results past a message it wrapped, and Ruff's grouped ones", () => {
    const stylelint = `
src/a.css
  1:12  ✖  Expected "#FFFFFF" to be    color-hex-length
           "#FFF"
  6:2   ✖  Empty block                 block-no-empty`;
    expect(locations(stylelint)).toEqual(["1:12 src/a.css 1 12", "6:2 src/a.css 6 2"]);
    expect(locations("src/a.py:\n  1:8 F401 [*] `os` imported but unused")).toEqual(["1:8 src/a.py 1 8"]);
  });

  it("reads ripgrep's results with context, columns and empty lines", () => {
    const output = `src/app.js
2-var b = 2
3:foo(b);
--
20:
21-

src/my dir/b.js
2:5:var b = 2

README.md
7:see 12:30
`;
    expect(locations(output)).toEqual([
      "3 src/app.js 3",
      "20 src/app.js 20",
      "2:5 src/my dir/b.js 2 5",
      "7 README.md 7",
    ]);
  });

  it("reads the rows after an ESLint message of several lines", () => {
    const output = `/w/C.jsx
   5:3  error  Error: Calling setState during render may trigger an infinite loop

Calling setState during render is an error.

/w/C.jsx:5:3
> 5 |   set(a);
    |   ^^^ Found setState() in render
src/a.ts
  6 | }  react-hooks/set-state-in-render
  12:1  error  'foo' is not defined  no-undef

✖ 2 problems (2 errors, 0 warnings)
  12:30  lunch`;
    expect(locations(output)).toEqual(["5:3 /w/C.jsx 5 3", "12:1 /w/C.jsx 12 1"]);
    const long = (n: number) => `a.js\n  5:3  error  x\n${"text\n".repeat(n - 1)}end  rule\n  6:1  error  y`;
    expect(locations(long(60))).toHaveLength(2);
    expect(locations(long(61))).toHaveLength(1);
  });

  it.each([
    "/w/bin/cli",
    "/w/Bob's files/b.js",
    "/w/C# demo/b.js",
    "<text>",
    "my dir/b.py:",
    "~/w $ uptime",
    "Found 1 error.\n~/w $ uptime\n",
    "Found 1 error.\n~/w $ uptime\n  up",
  ])("does not take the file of the group before for %j", (header) => {
    expect(locations(`/w/a.js\n  1:7  error  x  r\n\n${header}\n  3:1  error  y  r`)).toEqual(["1:7 /w/a.js 1 7"]);
  });

  it("reads the rows after a message whose last line isn't indented", () => {
    const output = "/w/a.js\n  1:7  error  First\n\nLast line.  some-rule\n  3:1  error  y  r";
    expect(locations(output)).toEqual(["1:7 /w/a.js 1 7", "3:1 /w/a.js 3 1"]);
  });

  it("reads ripgrep's matches that start with a time or a number, and git's function lines", () => {
    expect(locations("app.log\n5:10:32:07 started\n12:10:32:07 started\n7: 80: x")).toEqual([
      "5 app.log 5",
      "12 app.log 12",
      "7 app.log 7",
    ]);
    expect(locations("src/a.js\n10=function foo() {\n12:  bar();")).toEqual(["12 src/a.js 12"]);
  });

  it("reads Windows, home and non-ASCII paths", () => {
    expect(locations("C:\\w\\my app\\a.js\n  1:7  error  x")).toEqual(["1:7 C:\\w\\my app\\a.js 1 7"]);
    expect(locations("src\\a.ts\n3:x")).toEqual(["3 src\\a.ts 3"]);
    expect(locations("~/w/a.ts\n3:x")).toEqual(["3 ~/w/a.ts 3"]);
    expect(locations("src/组件/列表.vue\n3:x")).toEqual(["3 src/组件/列表.vue 3"]);
  });

  it.each([
    ["no line above", "12:5:x"],
    ["a sentence", "Running tests in src/a.ts\n12:x"],
    ["a word", "Building\n12:x"],
    ["a word with a colon", "Results:\n  12:5  x"],
    ["a command after a prompt", "/w/app $ cat notes.txt\n12:x"],
    ["a command after a prompt without a space", "~/w/app$ grep -n x notes.txt\n12:x"],
    ["a path without an extension", "/w/app\n12:x"],
    ["a branch", "origin/main\n  10:32  x"],
    ["a path git quoted", String.raw`"src/\347\273\204.js"` + "\n1:x"],
    ["a command", "~/bin/tool.sh notes.txt\n12:x"],
    ["a URL", "https://a.dev/x.js\n  12:5  x"],
    ["a location", "src/a.ts:3\n  12:5  x"],
    ["a folder", "src/app/\n12:x"],
    ["a date", "12/24/2026\n12:x"],
    ["a version", "1.2.3\n12:x"],
    ["times of a log", "src/a.ts\n10:32:07 started"],
    ["a blank line between", "src/a.ts\n\n12:x"],
    ["a blank line before the first indented row", "src/a.ts\n\n  12:5  x"],
    ["other text between", "src/a.ts\nfound:\n12:x"],
    ["no location", "src/a.ts\n12 x\n  12: x"],
  ])("finds nothing under %s", (_, output) => {
    expect(locations(output)).toEqual([]);
  });

  it("gives up on a file too far above", () => {
    const under = (n: number) => locations(`src/a.ts\n${"1:x\n".repeat(n)}`).length;
    expect(under(1000)).toBe(1000);
    expect(under(1200)).toBe(1000);
  });
});
