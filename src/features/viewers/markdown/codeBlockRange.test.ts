import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { type RenderedCodeBlock, resolveCodeBlockRange, scanFencedCodeBlocks } from "./codeBlockRange";

const mermaid = (text: string): RenderedCodeBlock => ({ language: "mermaid", text });
const lines = (from: number, to: number) => ({ start: { line: from, character: 0 }, end: { line: to, character: 0 } });

/** Replaces the block's body the way commands.mdx tells plugins to. */
function writeBack(source: string[], rendered: RenderedCodeBlock[], index: number, text: string): string[] {
  const doc = Text.of(source);
  const { contentRange, linePrefix } = resolveCodeBlockRange(doc, rendered, index)!;
  const at = (p: { line: number; character: number }) => doc.line(p.line + 1).from + p.character;
  const insert = text
    .split("\n")
    .map((line) => `${linePrefix}${line}\n`)
    .join("");
  return doc.replace(at(contentRange!.start), at(contentRange!.end), Text.of(insert.split("\n"))).toJSON();
}

describe("resolveCodeBlockRange", () => {
  it("resolves the lines and info string of a top-level fence", () => {
    const doc = Text.of(["# Title", "", "```mermaid title=flow", "flowchart LR", "  A --> B", "```", "", "After"]);
    expect(resolveCodeBlockRange(doc, [mermaid("flowchart LR\n  A --> B")], 0)).toEqual({
      info: "mermaid title=flow",
      startLine: 2,
      endLine: 5,
      contentRange: lines(3, 5),
      linePrefix: "",
    });
  });

  it("gives an empty fence an empty range at its closing line", () => {
    expect(resolveCodeBlockRange(Text.of(["```mermaid", "```"]), [mermaid("")], 0)).toMatchObject({
      endLine: 1,
      contentRange: lines(1, 1),
    });
  });

  it.each([
    ["list", ["- one", "", "  ```mermaid", "  A", "  ```", "", "- two", "", "  ```mermaid", "  B", "  ```"], "  "],
    ["ordered list", ["1. ```mermaid", "   A", "   ```", "2. ```mermaid", "   B", "   ```"], "   "],
    ["quote", ["> ```mermaid", "> A", "> ```", ">", "> ```mermaid", "> B", "> ```"], "> "],
    ["quote without spaces", [">```mermaid", ">A", ">```", ">", ">```mermaid", ">B", ">```"], "> "],
    ["list in a quote", ["> - ```mermaid", ">   A", ">   ```", "> - ```mermaid", ">   B", ">   ```"], ">   "],
    ["quote in a list", ["- > ```mermaid", "  > A", "  > ```", "- > ```mermaid", "  > B", "  > ```"], "  > "],
  ])("tells two blocks of one language apart in a %s and keeps the container on write-back", (_, source, prefix) => {
    const rendered = [mermaid("A"), mermaid("B")];
    const at = source.findIndex((line) => line.endsWith("B"));
    expect(resolveCodeBlockRange(Text.of(source), rendered, 1)).toMatchObject({
      startLine: at - 1,
      endLine: at + 1,
      contentRange: lines(at, at + 1),
      linePrefix: prefix,
    });
    const next = writeBack(source, rendered, 1, "C\n  D");
    expect(next).toEqual([...source.slice(0, at), `${prefix}C`, `${prefix}  D`, ...source.slice(at + 1)]);
    expect(scanFencedCodeBlocks(Text.of(next)).map((block) => block.text)).toEqual(["A", "C\n  D"]);
  });

  it("tells identical blocks apart by their order", () => {
    const doc = Text.of(["~~~mermaid", "A", "~~~", "```mermaid", "A", "```"]);
    const rendered = [mermaid("A"), mermaid("A")];
    expect(resolveCodeBlockRange(doc, rendered, 0)?.startLine).toBe(0);
    expect(resolveCodeBlockRange(doc, rendered, 1)?.startLine).toBe(3);
  });

  it("returns null when no block, or not exactly the rendered ones, match", () => {
    const doc = Text.of(["```mermaid", "A", "```", "```mermaid", "A", "```"]);
    expect(resolveCodeBlockRange(doc, [mermaid("edited")], 0)).toBeNull();
    expect(resolveCodeBlockRange(doc, [{ language: "sql", text: "A" }], 0)).toBeNull();
    expect(resolveCodeBlockRange(doc, [mermaid("A")], 0)).toBeNull();
    expect(resolveCodeBlockRange(doc, [], -1)).toBeNull();
    expect(resolveCodeBlockRange(null, [mermaid("A")], 0)).toBeNull();
  });

  it("handles unclosed fences at the end of the document", () => {
    expect(resolveCodeBlockRange(Text.of(["```mermaid", "A", "  B"]), [mermaid("A\n  B")], 0)).toMatchObject({
      endLine: 2,
      contentRange: { start: { line: 1, character: 0 }, end: { line: 2, character: 3 } },
    });
    expect(resolveCodeBlockRange(Text.of(["```mermaid"]), [mermaid("")], 0)?.contentRange).toBeNull();
  });
});

describe("scanFencedCodeBlocks", () => {
  it("skips inline spans of three backticks", () => {
    const blocks = scanFencedCodeBlocks(Text.of(["```not a fence```", "```sql", "SELECT 1;", "```"]));
    expect(blocks).toMatchObject([{ language: "sql", startLine: 1, endLine: 3 }]);
  });

  it("ends an unclosed fence with its quote", () => {
    const blocks = scanFencedCodeBlocks(Text.of(["> ```sql", "> A", "", "```sql", "B", "```"]));
    expect(blocks).toMatchObject([
      { text: "A", endLine: 1 },
      { text: "B", startLine: 3, endLine: 5 },
    ]);
  });
});
