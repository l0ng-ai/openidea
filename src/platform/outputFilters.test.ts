import { describe, expect, it, vi } from "vitest";
import { applyOutputFilters, compileOutputFilter, compileOutputFilters } from "./outputFilters";
import { findOutputLinks } from "./outputLinks";
import { validateExternalTools } from "./workflowSettings";

const find = (text: string, ...patterns: string[]) =>
  applyOutputFilters(text, findOutputLinks(text), compileOutputFilters(patterns)).map((l) => ({
    text: text.slice(l.start, l.end),
    ...(l.kind === "file" ? l.target : { url: l.url }),
  }));

describe("output filters", () => {
  it("links a format the console does not know", () => {
    const text = "src/a.c line 12";
    expect(findOutputLinks(text)).toEqual([]);
    expect(find(text, "$FILE_PATH$ line $LINE$")).toEqual([{ text, path: "src/a.c", line: 12, resolve: "path" }]);
  });

  it("takes the macros in any order", () => {
    expect(find("at line 12, col 3 of Makefile", "line $LINE$, col $COLUMN$ of $FILE_PATH$")).toEqual([
      { text: "line 12, col 3 of Makefile", path: "Makefile", line: 12, col: 3, resolve: "path" },
    ]);
  });

  it("links a file without a position", () => {
    expect(find("Generated: out/报告.txt", "Generated: $FILE_PATH$")).toEqual([
      { text: "Generated: out/报告.txt", path: "out/报告.txt", resolve: "path" },
    ]);
  });

  it("replaces the console's own links it overlaps and keeps the others", () => {
    const text = "/p/file.conf:42:10 WARNING: see https://example.com/a";
    expect(find(text, "$FILE_PATH$:$LINE$:$COLUMN$ WARNING")).toEqual([
      { text: "/p/file.conf:42:10 WARNING", path: "/p/file.conf", line: 42, col: 10, resolve: "path" },
      { text: "https://example.com/a", url: "https://example.com/a" },
    ]);
  });

  it("links every match on a line, the earlier filter first", () => {
    const links = find("a.c line 1; b.c line 2", "$FILE_PATH$ line $LINE$", "$FILE_PATH$ line");
    expect(links.map((l) => l.text)).toEqual(["a.c line 1", "b.c line 2"]);
    expect(links[1]).toMatchObject({ path: "; b.c", fallbackPath: "b.c", line: 2 });
  });

  it.each([
    ["Error in src/a.c line 3", { path: "Error in src/a.c", fallbackPath: "src/a.c" }],
    ["Error in /My Project/a.c line 3", { path: "/My Project/a.c", fallbackPath: "Project/a.c" }],
    ["Error in C:\\My Project\\a.c line 3", { path: "C:\\My Project\\a.c", fallbackPath: "Project\\a.c" }],
    ["Error (src/a.c line 3)", { path: "Error (src/a.c", fallbackPath: "src/a.c" }],
    ["Error in app/(shop)/a.tsx line 3", { fallbackPath: "app/(shop)/a.tsx" }],
    ["see /tmp/a and src/b.c line 3", { path: "/tmp/a and src/b.c", fallbackPath: "src/b.c" }],
    ["../a.c line 3", { path: "../a.c" }],
  ])("finds the path in %s", (text, target) => {
    expect(find(text, "$FILE_PATH$ line $LINE$")).toEqual([expect.objectContaining({ ...target, line: 3 })]);
  });

  it("ends the path at the first text the filter allows", () => {
    expect(find("a.c line 1 (see line 5)", "$FILE_PATH$ line $LINE$")[0]).toMatchObject({ path: "a.c", line: 1 });
    expect(find("Wrote out/a.txt in 3s", "Wrote $FILE_PATH$")[0]).toMatchObject({ path: "out/a.txt" });
    expect(find("Wrote out/a b.txt", "Wrote $FILE_PATH$$")[0]).toMatchObject({ path: "out/a b.txt" });
    expect(find("src/a.c#3", "$FILE_PATH$#$LINE$|$FILE$")[0]).toMatchObject({ path: "src/a.c", line: 3 });
    expect(find("src/a.c", "$FILE_PATH$(:$LINE$)?")[0]).toEqual({ text: "src/a.c", path: "src/a.c", resolve: "path" });
  });

  it("leaves the punctuation around a path out", () => {
    for (const text of [
      "at line 12 of src/a.c.",
      "(at line 12 of src/a.c)",
      "(at line 12 of src/a.c).",
      "at line 12 of src/a.c, 3 more",
    ])
      expect(find(text, "line $LINE$ of $FILE_PATH$")[0]).toMatchObject({ path: "src/a.c", line: 12 });
    expect(find("(line 1 of app/(shop)/x.ts)", "line $LINE$ of $FILE_PATH$")[0]).toMatchObject({
      path: "app/(shop)/x.ts",
    });
    expect(find("line 1 of app/(shop)", "line $LINE$ of $FILE_PATH$")[0]).toMatchObject({ path: "app/(shop)" });
  });

  it("keeps the links to other files named before the path", () => {
    for (const other of ["src/x.c(3,4)", "src/x.c:3:4"])
      expect(find(`${other} includes src/b.c line 9`, "$FILE_PATH$ line $LINE$").map((l) => l.text)).toEqual([
        other,
        "src/b.c line 9",
      ]);
  });

  it.each([
    ["GET http://localhost:3000/src/x.js:12:5 failed", "$FILE_PATH$:$LINE$:$COLUMN$.*"],
    ["file:///p/a.c:3:4", "$FILE_PATH$:$LINE$:$COLUMN$.*"],
    ["see https://example.com/a line 3", "$FILE_PATH$ line $LINE$"],
  ])("keeps the console's link to the URL in %s", (text, pattern) => {
    expect(find(text, pattern)).toEqual(find(text));
    expect(find(text)).toHaveLength(1);
  });

  it("links a file named after a URL", () => {
    const links = find("https://example.com/a in src/b.c line 3", "$FILE_PATH$ line $LINE$");
    expect(links.map((l) => l.text)).toEqual(["https://example.com/a", "src/b.c line 3"]);
  });

  it.each([
    ["Error (src/a.c) line 3", "src/a.c"],
    ["[src/a.c] line 3", "src/a.c"],
    ["src/a.c, line 3", "src/a.c"],
    ["(shop)/a.tsx line 3", "(shop)/a.tsx"],
    ["app/(shop) line 3", "app/(shop)"],
  ])("leaves the brackets around the path out: %s", (text, path) => {
    const [link] = find(text, "$FILE_PATH$ line $LINE$") as { path: string; fallbackPath?: string }[];
    expect(link!.fallbackPath ?? link!.path).toBe(path);
  });

  it("takes a quote inside a name, but not around the path", () => {
    expect(find("/Users/o'brien/a.c line 3", "$FILE_PATH$ line $LINE$")[0]).toMatchObject({
      path: "/Users/o'brien/a.c",
    });
    expect(find("'src/a.c' line 3", "$FILE_PATH$. line $LINE$")[0]).toMatchObject({ path: "src/a.c" });
  });

  it.each([
    ".*$FILE_PATH$:$LINE$",
    "^.*$FILE_PATH$:$LINE$",
    "error.*$FILE_PATH$:$LINE$",
    "error .+$FILE_PATH$:$LINE$",
    "(.*)$FILE_PATH$:$LINE$",
    ".*($FILE_PATH$):$LINE$",
    "\\w+ .*\\b$FILE_PATH$:$LINE$",
  ])("finds the whole path after a wildcard: %s", (pattern) => {
    const [link] = find("error at src/a.c:12", pattern);
    expect(link).toMatchObject({ line: 12 });
    expect(link).toSatisfy((l: { path?: string; fallbackPath?: string }) => (l.fallbackPath ?? l.path) === "src/a.c");
  });

  it("gives up on a filter that takes too long", () => {
    const filters = compileOutputFilters(["$FILE_PATH$ line $LINE$"]);
    const run = () => applyOutputFilters("src/a.c line 12", [], filters).length;
    let now = 0;
    let step = 150;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += step));
    expect([run(), run(), run(), run()]).toEqual([1, 1, 1, 1]);
    step = 250;
    expect([run(), run(), run(), run()]).toEqual([1, 1, 1, 0]);
    clock.mockRestore();
  });

  it("stays fast on a long line that does not match", () => {
    const started = performance.now();
    expect(find("a ".repeat(249) + "1", "$FILE_PATH$ line $LINE$:$COLUMN$.*")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(find("a.c line 1" + " ".repeat(500), "$FILE_PATH$ line $LINE$")).toEqual([]);
  });

  it("keeps a quoted path with spaces whole", () => {
    expect(find("'My App/a.c' near 'x', line 3", "'$FILE_PATH$' near .*, line $LINE$")[0]).toMatchObject({
      path: "My App/a.c",
      line: 3,
    });
  });

  it("does not take a Windows drive for a separator", () => {
    expect(find("C:\\src\\a.c(12)", "$FILE_PATH$\\($LINE$\\)")[0]).toMatchObject({ path: "C:\\src\\a.c", line: 12 });
  });

  it.each(["$FILE_PATH$ (", "line $LINE$", "$FILE_PATH$ $FILE_PATH$", ""])("rejects %j", (pattern) => {
    expect(compileOutputFilter(pattern)).toBeNull();
    expect(find("src/a.c:1:2", pattern)).toEqual(find("src/a.c:1:2"));
  });

  it("returns the same links when nothing matches", () => {
    const links = findOutputLinks("src/a.c:1:2 ok");
    expect(applyOutputFilters("src/a.c:1:2 ok", links, compileOutputFilters(["$FILE_PATH$ line $LINE$"]))).toBe(links);
  });

  it("reads the filters of a saved tool and starts without any", () => {
    const read = (outputFilters?: unknown) =>
      validateExternalTools([{ name: "Lint", outputFilters }])[0]!.outputFilters;
    expect(read(["$FILE_PATH$", 1, " "])).toEqual(["$FILE_PATH$"]);
    expect(read()).toEqual([]);
    expect(read("$FILE_PATH$")).toEqual([]);
  });
});
