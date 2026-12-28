import { describe, expect, it } from "vitest";
import type { FileTarget } from "@/platform/outputLinks";
import { resolveConsolePath, resolveFileTarget, splitOutputLines } from "./outputLinks";

describe("splitOutputLines", () => {
  it("splits ANSI spans across newlines, keeping styles, empty lines and trailing newlines", () => {
    const output = [
      { text: "first\nsec", fg: "var(--ansi-red)" },
      { text: "ond\n", bg: "var(--ansi-blue)" },
      { text: "\nthird" },
      { text: "!" },
    ];
    const lines = splitOutputLines(output);
    expect(lines.map((l) => ({ text: l.text, newline: l.newline }))).toEqual([
      { text: "first", newline: true },
      { text: "second", newline: true },
      { text: "", newline: true },
      { text: "third!", newline: false },
    ]);
    expect(lines[0]!.spans).toEqual([{ text: "first", fg: "var(--ansi-red)" }]);
    expect(lines[1]!.spans).toEqual([
      { text: "sec", fg: "var(--ansi-red)" },
      { text: "ond", bg: "var(--ansi-blue)" },
    ]);
    expect(lines[2]!.spans).toEqual([]);
    expect(lines[3]!.spans).toEqual([{ text: "third" }, { text: "!" }]);
    const rendered = lines.map((l) => l.text + (l.newline ? "\n" : "")).join("");
    expect(rendered).toBe(output.map((s) => s.text).join(""));
  });

  it("keeps a trailing newline without adding a line after it", () => {
    expect(splitOutputLines([{ text: "hi\n" }])).toMatchObject([{ text: "hi", newline: true }]);
    expect(splitOutputLines([{ text: "\n" }])).toMatchObject([{ text: "", newline: true, spans: [] }]);
    expect(splitOutputLines([])).toEqual([]);
  });

  it("finds a Python traceback's file link and a path:line token", () => {
    const lines = splitOutputLines([
      { text: "Traceback (most recent call last):\n" },
      { text: '  File "/proj/app.py", line 12, in f\n', fg: "var(--ansi-red)" },
      { text: "path.py:12\n" },
      { text: "plain text without links\n" },
    ]);
    expect(lines[0]!.links).toEqual([]);
    expect(lines[1]!.links).toHaveLength(1);
    const traceback = lines[1]!.links[0]!;
    expect(traceback.kind).toBe("file");
    if (traceback.kind !== "file") throw new Error("expected a file link");
    expect(lines[1]!.text.slice(traceback.start, traceback.end)).toBe('File "/proj/app.py", line 12');
    expect(traceback.target).toEqual({ path: "/proj/app.py", line: 12, resolve: "path" });
    expect(lines[2]!.links).toHaveLength(1);
    const token = lines[2]!.links[0]!;
    expect(token.kind).toBe("file");
    if (token.kind !== "file") throw new Error("expected a file link");
    expect(lines[2]!.text.slice(token.start, token.end)).toBe("path.py:12");
    expect(token.target).toEqual({ path: "path.py", line: 12, resolve: "path" });
    expect(lines[3]!.links).toEqual([]);
  });

  it("leaves targets the console cannot resolve unlinked", () => {
    const [frame] = splitOutputLines([{ text: "at com.acme.Foo.bar(Foo.kt:22)" }]);
    expect(frame!.links).toEqual([]);
  });
});

describe("resolveConsolePath", () => {
  it("resolves relative paths against the project root and keeps absolute ones", () => {
    expect(resolveConsolePath("app.py", "/proj")).toBe("/proj/app.py");
    expect(resolveConsolePath("./src/../app.py", "/proj")).toBe("/proj/app.py");
    expect(resolveConsolePath("/abs/app.py", "/proj")).toBe("/abs/app.py");
    expect(resolveConsolePath("/abs/app.py", null)).toBe("/abs/app.py");
    expect(resolveConsolePath("app.py", null)).toBeNull();
    expect(resolveConsolePath("", "/proj")).toBeNull();
  });

  it("normalises Windows paths and roots", () => {
    expect(resolveConsolePath("C:\\proj\\app.py", "/proj")).toBe("C:/proj/app.py");
    expect(resolveConsolePath("src\\app.py", "C:\\proj")).toBe("C:/proj/src/app.py");
  });
});

describe("resolveFileTarget", () => {
  it("resolves printed paths and ignores name-only targets", async () => {
    expect(await resolveFileTarget({ path: "app.py", line: 12, resolve: "path" }, "/proj")).toBe("/proj/app.py");
    const frame: FileTarget = { path: "com/acme/Foo.kt", line: 22, resolve: "name", className: "com.acme.Foo" };
    expect(await resolveFileTarget(frame, "/proj")).toBeNull();
  });

  it("uses the fallback path when the primary path cannot be resolved", async () => {
    const target: FileTarget = { path: "app.py", fallbackPath: "/abs/app.py", line: 3, resolve: "path" };
    expect(await resolveFileTarget(target, null)).toBe("/abs/app.py");
  });
});
