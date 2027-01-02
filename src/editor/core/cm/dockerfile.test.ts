import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";

async function tokens(source: string) {
  const support = await loadSupport(findLanguageDescription("Dockerfile", "Dockerfile")!);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const result: string[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) =>
    result.push(`${style.replace("tok-", "")} ${source.slice(from, to).trim()}`),
  );
  return result;
}

describe("Dockerfile mode", () => {
  it("highlights instructions, strings, comments, stages and ports", async () => {
    expect(
      await tokens(
        "# syntax=docker/dockerfile:1\nFROM --platform=linux/amd64 node:24 AS build\n" +
          'env A="x y" B=\'z\'\nCMD ["node", "it\'s.js"]\nEXPOSE 80 443/tcp\nRUN # nothing',
      ),
    ).toEqual([
      "comment # syntax=docker/dockerfile:1",
      "keyword FROM",
      "keyword AS",
      "keyword env",
      'string "x y"',
      "string 'z'",
      "keyword CMD",
      'string "node"',
      'string "it\'s.js"',
      "keyword EXPOSE",
      "number 80",
      "number 443",
      "keyword RUN",
      "invalid # nothing",
    ]);
  });

  it.each([
    ["double-quoted", 'LABEL a="x \\\n  y"\nRUN b', ["keyword LABEL", 'string "x', 'string y"', "keyword RUN"]],
    ["single-quoted", "RUN sh -c 'x \\\n  y'\nRUN b", ["keyword RUN", "string 'x", "string y'", "keyword RUN"]],
    [
      "blanks after the backslash",
      'ENV a="x \\  \n\n \t\n y"\nRUN b',
      ["keyword ENV", 'string "x', 'string y"', "keyword RUN"],
    ],
  ])("ends a string continued on the next line at its quote: %s", async (_, source, expected) => {
    expect(await tokens(source)).toEqual(expected);
  });

  it("leaves a comment line out of the string around it", async () => {
    expect(await tokens('RUN echo "a \\\n  # say "hi\n  b" c\nRUN d')).toEqual([
      "keyword RUN",
      'string "a',
      'comment # say "hi',
      'string b"',
      "keyword RUN",
    ]);
  });

  it("starts a new instruction when the line does not end in the escape character", async () => {
    expect(await tokens('RUN echo "a\nRUN b')).toEqual(["keyword RUN", 'string "a', "keyword RUN"]);
    expect(await tokens('RUN echo "a\\\\\nRUN b')).toEqual(["keyword RUN", 'string "a\\\\', "keyword RUN"]);
    expect(await tokens('CMD ["a"\nRUN b')).toEqual(["keyword CMD", 'string "a"', "keyword RUN"]);
  });

  it("does not take a continued line for an instruction", async () => {
    expect(await tokens("RUN a#b && \\\n  copy 'x' \\\n  && add c\nCOPY a b")).toEqual([
      "keyword RUN",
      "string 'x'",
      "keyword COPY",
    ]);
    expect(await tokens("\\\nRUN b")).toEqual(["keyword RUN"]);
  });

  it("knows which quotes are escaped", async () => {
    expect(await tokens("RUN echo it\\'s \"a \\\" b\" 'c\\' d\nRUN e")).toEqual([
      "keyword RUN",
      'string "a \\" b"',
      "string 'c\\'",
      "keyword RUN",
    ]);
    expect(await tokens("RUN echo $'it\\'s' && \\\n  b")).toEqual(["keyword RUN", "string 'it\\'s'"]);
  });

  it("opens no string in a shell comment", async () => {
    expect(await tokens("RUN a # don't \\\n  b\nRUN c")).toEqual(["keyword RUN", "keyword RUN"]);
    expect(await tokens("RUN a;# don't \\\n  make # it's\nRUN c")).toEqual(["keyword RUN", "keyword RUN"]);
    expect(await tokens("RUN a \\\n  make # build it\nRUN c")).toEqual(["keyword RUN", "keyword RUN"]);
    expect(await tokens("RUN a#b ${c#'d'}")).toEqual(["keyword RUN", "string 'd'"]);
  });

  it("follows the escape directive", async () => {
    expect(await tokens('# escape=`\nCOPY a C:\\\nENV P="C:\\" Q="x `\n  y"\nRUN b')).toEqual([
      "comment # escape=`",
      "keyword COPY",
      "keyword ENV",
      'string "C:\\"',
      'string "x',
      'string y"',
      "keyword RUN",
    ]);
    // The shell and JSON have their own escapes.
    expect(await tokens('# escape=`\nRUN a "b \\" c" `\n  "d"\nCMD ["e \\"f"]\nONBUILD RUN "g \\" h"')).toEqual([
      "comment # escape=`",
      "keyword RUN",
      'string "b \\" c"',
      'string "d"',
      "keyword CMD",
      'string "e \\"f"',
      "keyword ONBUILD",
      'string "g \\" h"',
    ]);
    // After a blank line it is an ordinary comment.
    expect(await tokens("\n# escape=`\nRUN a \\\n  copy b\nRUN c `\nRUN d")).toEqual([
      "comment # escape=`",
      "keyword RUN",
      "keyword RUN",
      "keyword RUN",
    ]);
  });
});
