import { describe, expect, it } from "vitest";
import type { FileTarget } from "@/platform/outputLinks";
import { appendSpans, type Span } from "@/ui/ansi";
import { resolveConsolePath, resolveFileTarget, splitOutputLines } from "./outputLinks";

/**
 * A full split with a fresh leading empty span (which contributes no text), so the incremental
 * cache cannot share a prefix with it.
 */
function fullSplit(output: readonly Span[]) {
  return splitOutputLines([{ text: "" }, ...output.map((span) => ({ ...span }))]);
}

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

  it("reuses finalized lines when same-style spans merge into the last span", () => {
    const first: Span[] = [{ text: "first\nsecond", fg: "var(--ansi-red)" }];
    const firstLines = splitOutputLines(first);
    const second = appendSpans(first, [{ text: " line\nthird", fg: "var(--ansi-red)" }]);
    const lines = splitOutputLines(second);
    expect(lines[0]).toBe(firstLines[0]);
    expect(lines).toEqual(fullSplit(second));
    expect(lines.map((l) => ({ text: l.text, newline: l.newline }))).toEqual([
      { text: "first", newline: true },
      { text: "second line", newline: true },
      { text: "third", newline: false },
    ]);
    expect(lines[1]!.spans).toEqual([{ text: "second line", fg: "var(--ansi-red)" }]);
  });

  it("reuses finalized lines when spans of another style are appended", () => {
    const first: Span[] = [{ text: "alpha\nbeta", fg: "var(--ansi-red)" }];
    const firstLines = splitOutputLines(first);
    const second = appendSpans(first, [{ text: " gamma\n", bg: "var(--ansi-blue)" }]);
    const lines = splitOutputLines(second);
    expect(lines[0]).toBe(firstLines[0]);
    expect(lines).toEqual(fullSplit(second));
    expect(lines.map((l) => ({ text: l.text, newline: l.newline }))).toEqual([
      { text: "alpha", newline: true },
      { text: "beta gamma", newline: true },
    ]);
    expect(lines[1]!.spans).toEqual([
      { text: "beta", fg: "var(--ansi-red)" },
      { text: " gamma", bg: "var(--ansi-blue)" },
    ]);
  });

  it("rebuilds a trailing partial line as same-style spans grow", () => {
    const first: Span[] = [{ text: "loading", fg: "var(--ansi-green)" }];
    const firstLines = splitOutputLines(first);
    expect(firstLines).toMatchObject([{ text: "loading", newline: false }]);

    const second = appendSpans(first, [{ text: "...", fg: "var(--ansi-green)" }]);
    const secondLines = splitOutputLines(second);
    const third = appendSpans(second, [{ text: " done\nnext", fg: "var(--ansi-green)" }]);
    const thirdLines = splitOutputLines(third);
    expect(thirdLines).toEqual(fullSplit(third));
    expect(secondLines).toEqual(fullSplit(second));
    expect(secondLines).toMatchObject([{ text: "loading...", newline: false }]);
    expect(secondLines[0]!.spans).toEqual([{ text: "loading...", fg: "var(--ansi-green)" }]);
    expect(thirdLines.map((l) => ({ text: l.text, newline: l.newline }))).toEqual([
      { text: "loading... done", newline: true },
      { text: "next", newline: false },
    ]);
    expect(thirdLines[0]!.spans).toEqual([{ text: "loading... done", fg: "var(--ansi-green)" }]);
  });

  it("falls back to a full split when the first span is replaced, as after tail() cuts output", () => {
    const first: Span[] = [{ text: "one\ntwo\n" }, { text: "three\n" }, { text: "four" }];
    splitOutputLines(first);
    // tail() keeps later span objects but replaces the cut first span with a new object.
    const cut: Span[] = [{ text: "wo\n" }, first[1]!, first[2]!, { text: "\nfive" }];
    const lines = splitOutputLines(cut);
    expect(lines).toEqual(fullSplit(cut));
    expect(lines.map((l) => ({ text: l.text, newline: l.newline }))).toEqual([
      { text: "wo", newline: true },
      { text: "three", newline: true },
      { text: "four", newline: true },
      { text: "five", newline: false },
    ]);
  });

  it("handles cleared output and a fresh output after it", () => {
    splitOutputLines([{ text: "old\noutput" }]);
    expect(splitOutputLines([])).toEqual([]);
    const restarted: Span[] = [{ text: "fresh\nstart" }];
    const lines = splitOutputLines(restarted);
    expect(lines).toEqual(fullSplit(restarted));
    expect(lines.map((l) => l.text)).toEqual(["fresh", "start"]);
  });

  it("keeps resolving links after the line-link cache evicts old entries", () => {
    const text = Array.from({ length: 2100 }, (_, i) => `path${i}.py:${i + 1}\n`).join("");
    const lines = splitOutputLines([{ text }]);
    expect(lines).toHaveLength(2100);
    expect(lines[0]!.links).toHaveLength(1);
    const [again] = splitOutputLines([{ text: "path0.py:1\n" }]);
    expect(again!.links).toEqual(lines[0]!.links);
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
