import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";

async function tokens(source: string) {
  const support = await loadSupport(findLanguageDescription("PowerShell", "a.ps1")!);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const result: string[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) =>
    result.push(`${style.replace("tok-", "")} ${source.slice(from, to)}`),
  );
  return result;
}

/** The colors of a line after `script`, which has a string and a comment only when read as code. */
const codeAfter = async (script: string) => (await tokens(`${script}\n'x' # it's`)).slice(-2);
const CODE = ["string 'x'", "comment # it's"];

describe("PowerShell mode", () => {
  it.each([
    ["single-quoted", "$a = 'x\n\n  it''s y'\n$b", ["string 'x", "string   it''s y'"]],
    ["double-quoted", '$a = "x `" ""\n  y"\n$b', ['string "x `" ""', 'string   y"']],
    ["typographic", "$a = “x\n  y”\n$b", ["string “x", "string   y”"]],
  ])("goes on to the closing quote on a later line: %s", async (_, source, strings) => {
    const result = await tokens(source);
    expect(result.filter((token) => token.startsWith("string"))).toEqual(strings);
    expect(result.at(-1)).toBe("variableName $b");
  });

  it("colors variables and expressions in a string", async () => {
    expect(await tokens('"a $env:TEMP-b ${c d}\n$(f @(1) ")") 5$ `$e"')).toEqual([
      'string "a ',
      "variableName $env:TEMP",
      "string -b ",
      "variableName ${c d}",
      "punctuation $(",
      "variableName f",
      "punctuation @(",
      "number 1",
      "punctuation )",
      'string ")"',
      "punctuation )",
      'string  5$ `$e"',
    ]);
  });

  it("ends a here-string only at the start of a line", async () => {
    const scripts = [`@"  \nit's "x" $(id ')')\n "@\n"@`, `@'\n"$(\n '@\n'@`];
    expect(await Promise.all(scripts.map(codeAfter))).toEqual(scripts.map(() => CODE));
  });

  it("reads the end of a here-string whose start is not parsed", async () => {
    expect(await codeAfter('text\n"@')).toEqual(CODE);
    expect(await tokens("'@types/node'")).toEqual(["string '@types/node'"]);
  });

  it("opens no string at an escaped quote, in a word with # or after --%", async () => {
    const scripts = [
      "echo `\" `# `'",
      "echo C#'a\nb'",
      "start https://a.b/#'c\nd'",
      "cd .\\C#'a\nb'",
      "cd $root/C#'a\nb'",
      "${a`}'b}",
      '"$(echo `( `) )"',
      'cmd --% /c "a | b" it\'s',
    ];
    expect(await Promise.all(scripts.map(codeAfter))).toEqual(scripts.map(() => CODE));
    expect(await tokens('cmd --% "a | b" | c "d"')).toContain('string "d"');
    expect(await tokens("$a[0]--% 3 + 'b'")).toContain("string 'b'");
  });

  it("reads # after a variable, a string or a number as a comment", async () => {
    const scripts = [
      "$a#",
      '"a"#',
      "$a = 5#",
      "(b)#",
      "$a/$b#",
      "$a = 5kb#",
      "$a = 0xFF#",
      "“x y”#",
      "enum E {\n Red#",
      "enum E { A; B#",
      "[Parameter(Mandatory#",
    ];
    const last = await Promise.all(scripts.map(async (script) => (await tokens(`${script}it's`)).at(-1)));
    expect(last).toEqual(scripts.map(() => "comment #it's"));
  });

  it("finds the end of a string on a line too long for CodeMirror", async () => {
    expect(await codeAfter(`$a = "${"$b ".repeat(5000)}"`)).toEqual(CODE);
    expect(await codeAfter(`f '${"a".repeat(12_000)}' -b @"\nit's\n"@`)).toEqual(CODE);
    expect(await tokens(`${"$a + ".repeat(5000)}"x"`)).not.toContainEqual(expect.stringMatching(/^string/));
  });
});
