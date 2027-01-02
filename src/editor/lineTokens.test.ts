import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";

const disk = new Map<string, string>();
const editors = new Map<string, EditorState>();

const textHighlights = vi.fn();

vi.mock(import("@/platform/ipc"), async (importOriginal) => ({
  ...(await importOriginal()),
  commands: {
    fsReadText: async (path: string) => disk.get(path) ?? Promise.reject(new Error("missing")),
    textHighlights: async (path: string, text: string) => textHighlights(path, text),
  } as never,
  call: ((result: unknown) => result) as never,
}));
vi.mock("@/editor/api", () => ({
  editorsFor: (path: string) => {
    const state = editors.get(path);
    return state ? [{ view: { state } }] : [];
  },
}));

const { clearLineTokens, lineTokens, peekLineTokens, previewColors } = await import("./lineTokens");
const { _resetLanguages, loadLanguageInfos } = await import("@/editor/core/cm/languages");

const SOURCE = ["/**", " * A read-only virtual document (library", " */", 'const lib = "x";'].join("\n");
const classesOf = (text: string, tokens: Array<{ from: number; to: number; cls: string }>) =>
  tokens.map((t) => `${text.slice(t.from, t.to)}:${t.cls}`);

describe("lineTokens", () => {
  beforeEach(() => {
    clearLineTokens();
    disk.clear();
    editors.clear();
  });

  it("colours a line inside a block comment with the whole file as context", async () => {
    disk.set("/p/a.ts", SOURCE);
    const text = "* A read-only virtual document (library";
    const tokens = await lineTokens({ path: "/p/a.ts", line: 1, col: 1 }, text);
    expect(classesOf(text, tokens)).toEqual([`${text}:tok-comment`]);
    expect(peekLineTokens({ path: "/p/a.ts", line: 1, col: 1 }, text)).toBe(tokens);
  });

  it("keeps positions relative to the shown text", async () => {
    disk.set("/p/a.ts", SOURCE);
    const text = 'lib = "x";';
    const tokens = await lineTokens({ path: "/p/a.ts", line: 3, col: 6 }, text);
    expect(classesOf(text, tokens)).toContain('"x":tok-string');
  });

  it("parses the line on its own when the file no longer has it there", async () => {
    disk.set("/p/a.ts", SOURCE);
    const text = "* A read-only virtual document (library";
    const tokens = await lineTokens({ path: "/p/a.ts", line: 0, col: 0 }, text);
    expect(classesOf(text, tokens)).not.toContain(`${text}:tok-comment`);
  });

  it("parses again when the open editor's document changes", async () => {
    editors.set("/p/a.ts", EditorState.create({ doc: SOURCE.replace("/**", "//") }));
    const text = "* A read-only virtual document (library";
    expect(classesOf(text, await lineTokens({ path: "/p/a.ts", line: 1, col: 1 }, text))).not.toContain(
      `${text}:tok-comment`,
    );
    editors.set("/p/a.ts", EditorState.create({ doc: SOURCE }));
    expect(classesOf(text, await lineTokens({ path: "/p/a.ts", line: 1, col: 1 }, text))).toEqual([
      `${text}:tok-comment`,
    ]);
  });

  it("parses a big file in slices, letting other tasks run in between", async () => {
    const body = "const a = 1; // filler line for the parser\n".repeat(8000);
    disk.set("/p/big.ts", `${body}const lib = "x";`);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    const text = 'lib = "x";';
    const tokens = await lineTokens({ path: "/p/big.ts", line: 8000, col: 6 }, text);
    clearInterval(timer);
    expect(classesOf(text, tokens)).toContain('"x":tok-string');
    expect(ticks).toBeGreaterThan(0);
  });

  it("leaves files of unknown languages plain", async () => {
    disk.set("/p/a.unknownext", SOURCE);
    expect(await lineTokens({ path: "/p/a.unknownext", line: 1, col: 1 }, "* A read-only")).toEqual([]);
  });
});

describe("a language without a CodeMirror mode", () => {
  const source = 'resource "a" "b" {\n  count = 3\n}\n';
  const languages = [
    { id: "terraform", extensions: ["tf"], uiMode: null },
    { id: "plaintext", extensions: ["txt"], uiMode: null },
  ];

  beforeEach(async () => {
    clearLineTokens();
    disk.clear();
    editors.clear();
    textHighlights.mockReset();
    // `resource` is a keyword, `count` a property and `3` a number.
    textHighlights.mockReturnValue({
      kinds: ["keyword", "property", "number"],
      data: [0, 8, 0, 21, 26, 1, 29, 30, 2],
    });
    await loadLanguageInfos({ languages: async () => languages } as never);
  });
  afterEach(() => _resetLanguages());

  it("colours result lines with the backend's colours of the whole file, asked for once", async () => {
    disk.set("/p/main.tf", source);
    const tokens = await lineTokens({ path: "/p/main.tf", line: 1, col: 2 }, "count = 3");
    expect(classesOf("count = 3", tokens)).toEqual(["count:tok-propertyName", "3:tok-number"]);
    const first = 'resource "a" "b" {';
    expect(classesOf(first, await lineTokens({ path: "/p/main.tf", line: 0, col: 0 }, first))).toEqual([
      "resource:tok-keyword",
    ]);
    expect(textHighlights.mock.calls).toEqual([["/p/main.tf", source]]);
  });

  it("colours previews", async () => {
    const colorize = await previewColors(source, "/p/main.tf");
    expect(classesOf(source, colorize!(0, 24))).toEqual(["resource:tok-keyword", "cou:tok-propertyName"]);
  });

  it("stays plain when the backend fails", async () => {
    textHighlights.mockRejectedValue(new Error("closed"));
    expect(await previewColors(source, "/p/main.tf")).toBeNull();
  });

  it("doesn't read or send plain text", async () => {
    disk.set("/p/notes.txt", source);
    expect(await lineTokens({ path: "/p/notes.txt", line: 1, col: 2 }, "count = 3")).toEqual([]);
    expect(await previewColors(source, "/p/notes.txt")).toBeNull();
    expect(textHighlights).not.toHaveBeenCalled();
  });
});
