import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { resolveCodeBlockRange, scanFencedCodeBlocks } from "./codeBlockRange";

describe("codeBlockRange", () => {
  it("resolves exact 0-based lines and contentRange for top-level fences", () => {
    const doc = Text.of([
      "# Architecture",
      "",
      "```mermaid title=flow",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "After",
    ]);

    const resolved = resolveCodeBlockRange(doc, {
      range: { line: 2, endLine: 5 },
      language: "mermaid",
      text: "flowchart LR\n  A --> B",
    });

    expect(resolved).toEqual({
      info: "mermaid title=flow",
      language: "mermaid",
      startLine: 2,
      endLine: 5,
      contentRange: {
        start: { line: 3, col: 0 },
        end: { line: 5, col: 0 },
      },
    });
  });

  it("handles empty fences with an empty contentRange at the closing fence line", () => {
    const doc = Text.of(["```mermaid", "```"]);
    const resolved = resolveCodeBlockRange(doc, {
      range: { line: 0, endLine: 1 },
      language: "mermaid",
      text: "",
    });
    expect(resolved).toEqual({
      info: "mermaid",
      language: "mermaid",
      startLine: 0,
      endLine: 1,
      contentRange: {
        start: { line: 1, col: 0 },
        end: { line: 1, col: 0 },
      },
    });
  });

  it("supports tilde fences, blockquotes, and duplicate blocks by occurrence", () => {
    const doc = Text.of([
      "> ~~~mermaid",
      "> graph TD",
      ">   A --> B",
      "> ~~~",
      ">",
      "> ~~~mermaid",
      "> graph TD",
      ">   A --> B",
      "> ~~~",
    ]);

    const first = resolveCodeBlockRange(doc, {
      range: { line: 0, endLine: 8 },
      language: "mermaid",
      text: "graph TD\n  A --> B",
      occurrence: 0,
    });
    const second = resolveCodeBlockRange(doc, {
      range: { line: 0, endLine: 8 },
      language: "mermaid",
      text: "graph TD\n  A --> B",
      occurrence: 1,
    });

    expect(first?.startLine).toBe(0);
    expect(first?.endLine).toBe(3);
    expect(second?.startLine).toBe(5);
    expect(second?.endLine).toBe(8);
  });

  it("ignores inline triple-backtick spans with backticks in the info string", () => {
    const doc = Text.of(["```not a fence```", "```sql", "SELECT 1;", "```"]);
    const blocks = scanFencedCodeBlocks(doc);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.language).toBe("sql");
    expect(blocks[0]?.startLine).toBe(1);
    expect(blocks[0]?.endLine).toBe(3);
  });

  it("handles unclosed fences reaching EOF", () => {
    const doc = Text.of(["```mermaid", "flowchart LR", "  A --> B"]);
    const resolved = resolveCodeBlockRange(doc, {
      language: "mermaid",
      text: "flowchart LR\n  A --> B",
    });
    expect(resolved).toEqual({
      info: "mermaid",
      language: "mermaid",
      startLine: 0,
      endLine: 2,
      contentRange: {
        start: { line: 1, col: 0 },
        end: { line: 2, col: 9 },
      },
    });
  });
});
