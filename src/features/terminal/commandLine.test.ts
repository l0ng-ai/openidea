// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it } from "vitest";
import type { TerminalSuggestion } from "@/bindings";
import { completionInput, textBeforeCursor, typedWord, type ShellSyntax } from "./commandLine";
import type { PromptEnd } from "./smartCommands";

const terms: Terminal[] = [];
afterEach(() => terms.splice(0).forEach((t) => t.dispose()));

async function prompted(typed: string, cols = 40): Promise<{ term: Terminal; prompt: PromptEnd }> {
  const term = new Terminal({ allowProposedApi: true, cols, rows: 6 });
  terms.push(term);
  const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
  await write("out\r\n$ ");
  const prompt = { marker: term.registerMarker(0)!, x: term.buffer.active.cursorX };
  await write(typed);
  return { term, prompt };
}
const before = async (typed: string, cols?: number) => {
  const { term, prompt } = await prompted(typed, cols);
  return textBeforeCursor(term, prompt);
};

describe("textBeforeCursor", () => {
  it("reads the line up to the cursor, with its trailing blank", async () => {
    expect(await before("")).toBe("");
    expect(await before("ls src ")).toBe("ls src ");
    expect(await before("cat src/main.rs", 10)).toBe("cat src/main.rs");
  });

  it("leaves out an autosuggestion, but stops inside a word", async () => {
    expect(await before("ls s\x1b[90mrc\x1b[0m\x1b[2D")).toBe("ls s");
    // A theme's own colour for it (fish), after typed text with and without highlighting.
    expect(await before("ls s\x1b[38;2;87;95;102mrc\x1b[0m\x1b[2D")).toBe("ls s");
    expect(await before("ls \x1b[36ms\x1b[34mrc\x1b[0m\x1b[2D")).toBe("ls s");
    expect(await before("ls \x1b[36msrc\x1b[0m\x1b[2D")).toBeNull();
    expect(await before("ls src\x1b[2D")).toBeNull();
    expect(await before("ls src\x1b[4D")).toBe("ls");
  });

  it("stays out of the alternate screen and commands of several lines", async () => {
    expect(await before("\x1b[?1049hls s")).toBeNull();
    expect(await before("echo 'a\r\n> b")).toBeNull();
  });
});

describe("typedWord", () => {
  const word = (line: string, syntax: ShellSyntax = "posix") => {
    const w = typedWord(line, syntax);
    return w && [w.raw, w.value, w.command ? "command" : w.directoriesOnly ? "folder" : "path"];
  };

  it.each([
    ["", "", "", "command"],
    ["gi", "gi", "gi", "command"],
    ["ls ", "", "", "path"],
    ["ls src/m", "src/m", "src/m", "path"],
    ["cd s", "s", "s", "folder"],
    ["cd a && ls s", "s", "s", "path"],
    ["a | gr", "gr", "gr", "command"],
    ["a;b", "b", "b", "command"],
    ["(ls", "ls", "ls", "command"],
    ["FOO=1 np", "np", "np", "command"],
    ["sudo ap", "ap", "ap", "command"],
    ["echo a >ou", "ou", "ou", "path"],
    ["cat ~/D", "~/D", "~/D", "path"],
    ["cat 'My Do", "'My Do", "My Do", "path"],
    ["cat 'My Docs/'a", "'My Docs/'a", "My Docs/a", "path"],
    ["cat My\\ Do", "My\\ Do", "My Do", "path"],
    ['cat "a \\"b', '"a \\"b', 'a "b', "path"],
    ["cat a#b", "a#b", "a#b", "path"],
  ])("reads the last word of `%s`", (line, raw, value, kind) => {
    expect(word(line)).toEqual([raw, value, kind]);
    expect(word(line, "fish")).toEqual([raw, value, kind]);
  });

  it.each(["ls $HO", 'ls "$HO', "ls *.t", "ls {a,b", "ls ~ro", "ls '~/a", "ls -l", "FOO=a", "ls # a", "ls a\\"])(
    "leaves `%s` to the shell",
    (line) => expect(word(line)).toBeNull(),
  );

  it("follows each shell's own quoting", () => {
    expect(word("cat 'it\\'s", "fish")).toEqual(["'it\\'s", "it's", "path"]);
    expect(word("cat 'a\\b", "posix")).toEqual(["'a\\b", "a\\b", "path"]);
    expect(word("echo `gi", "posix")).toBeNull();
  });
});

describe("typedWord in cmd", () => {
  it.each([
    ["di", "di", "di", "command"],
    ["type src\\m", "src\\m", "src/m", "path"],
    ["CD /d C:\\Us", "C:\\Us", "C:/Us", "folder"],
    ['type "My Docs\\a', '"My Docs\\a', "My Docs/a", "path"],
    ["type a^&b", "a^&b", "a&b", "path"],
    ["type it's", "it's", "it's", "path"],
    ["type $a[1]#", "$a[1]#", "$a[1]#", "path"],
    ["dir & call bu", "bu", "bu", "command"],
    ["sort < in", "in", "in", "path"],
    ["tool --out=src\\m", "src\\m", "src/m", "path"],
  ])("reads %j", (line, raw, value, kind) => {
    const w = typedWord(line, "cmd");
    expect(w && [w.raw, w.value, w.command ? "command" : w.directoriesOnly ? "folder" : "path"]).toEqual([
      raw,
      value,
      kind,
    ]);
  });

  it.each(["dir /s", "dir -s", "type %TEMP%", 'type "%TEMP%\\a', "del *.t", "type a^", "type ~a"])(
    "leaves %j to cmd",
    (line) => expect(typedWord(line, "cmd")).toBeNull(),
  );
});

describe("completionInput", () => {
  const input = (
    line: string,
    name: string,
    kind: TerminalSuggestion["kind"] = "file",
    syntax: ShellSyntax = "posix",
  ) => completionInput(typedWord(line, syntax)!, { name, kind, description: null }, syntax);
  const backspaces = (n: number) => "\x7f".repeat(n);

  it("types the rest of a plain name", () => {
    expect(input("ls sr", "src", "directory")).toBe("c/");
    expect(input("cat src/m", "main.rs")).toBe("ain.rs");
    expect(input("gi", "git", "command")).toBe("t");
    expect(input("cat ~/D", "Docs", "directory")).toBe("ocs/");
  });

  it("types the word again when its case or quotes change", () => {
    expect(input("cat re", "README.md")).toBe(`${backspaces(2)}README.md`);
    expect(input("cat My", "My Docs", "directory")).toBe(`${backspaces(2)}'My Docs/'`);
    expect(input("cat ~/My", "My Docs", "directory")).toBe(`${backspaces(4)}~/'My Docs/'`);
    expect(input("cat 'My Docs/'a", "a.txt")).toBe(`${backspaces(11)}'My Docs/a.txt'`);
  });

  it("types backslashes and double quotes in cmd", () => {
    expect(input("cd sr", "src", "directory", "cmd")).toBe("c\\");
    expect(input("type src/m", "main.rs", "file", "cmd")).toBe(`${backspaces(5)}src\\main.rs`);
    // No `\\"`, which programs read as a quote.
    expect(input("cd My", "My Docs", "directory", "cmd")).toBe(`${backspaces(2)}"My Docs"`);
    expect(input('type "My Docs"\\a', "a.txt", "file", "cmd")).toBe(`${backspaces(11)}"My Docs\\a.txt"`);
    expect(input("type a", "a&calc", "file", "cmd")).toBe(`${backspaces(1)}"a&calc"`);
    expect(input("del ", "-rf", "file", "cmd")).toBe(".\\-rf");
    expect(input("type a", "a%PATH%", "file", "cmd")).toBeNull();
  });

  it("quotes names a shell would run or read as something else", () => {
    expect(input("cat a", "a$(calc)")).toBe(`${backspaces(1)}'a$(calc)'`);
    expect(input("cat i", "it's")).toBe(`${backspaces(1)}'it'\\''s'`);
    expect(input("cat i", "it's", "file", "fish")).toBe(`${backspaces(1)}'it\\'s'`);
    expect(input("rm ", "-rf")).toBe("./-rf");
    expect(input("cat ", "~a")).toBe("'./~a'");
  });

  it("types what fish offers as options and values, only options unquoted", () => {
    expect(typedWord("ls --a", "fish")?.value).toBe("--a");
    expect(typedWord("ls --a", "posix")).toBeNull();
    expect(input("ls --a", "--all", "argument", "fish")).toBe("ll");
    expect(input("x --f=a", "--f=a b", "argument", "fish")).toBe(`${backspaces(5)}'--f=a b'`);
    expect(input("git show H", "HEAD;x", "argument", "fish")).toBe(`${backspaces(1)}'HEAD;x'`);
  });

  it("refuses names with control characters", () => {
    expect(input("cat a", "a\nrm")).toBeNull();
  });
});
