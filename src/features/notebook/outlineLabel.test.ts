import { describe, expect, it } from "vitest";
import type { NotebookCell } from "@/bindings";
import { outlineLabelOf, type OutlineLabelEntry } from "./NotebookEditor";

function cell(id: string, cellType: string, source: string): NotebookCell {
  return { id, cellType, source, metadata: {}, attachments: {}, executionCount: null, outputs: [] };
}

describe("a notebook outline label", () => {
  it("uses the first non-blank line, trimmed", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    expect(outlineLabelOf(cell("a", "code", "\n  \n  import pandas as pd\nx = 1"), 0, cache)).toBe(
      "import pandas as pd",
    );
  });

  it("drops a Markdown heading's marks, but keeps a code cell's #", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    expect(outlineLabelOf(cell("md", "markdown", "## Results\nbody"), 0, cache)).toBe("Results");
    expect(outlineLabelOf(cell("code", "code", "## comment"), 1, cache)).toBe("## comment");
  });

  it("truncates labels longer than 80 characters", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    const exact = "x".repeat(80);
    expect(outlineLabelOf(cell("exact", "code", exact), 0, cache)).toBe(exact);
    expect(outlineLabelOf(cell("long", "code", "x".repeat(81)), 1, cache)).toBe(`${"x".repeat(80)}…`);
    expect(outlineLabelOf(cell("heading", "markdown", `# ${"y".repeat(90)}`), 2, cache)).toBe(`${"y".repeat(80)}…`);
  });

  it("numbers blank cells by their current position and caches no fallback", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    const blank = cell("blank", "code", " \n\t\n");
    expect(outlineLabelOf(blank, 0, cache)).toBe("Cell 1");
    const entry = cache.get("blank");
    expect(entry?.label).toBeNull();
    expect(outlineLabelOf(blank, 4, cache)).toBe("Cell 5");
    expect(cache.get("blank")).toBe(entry);
  });

  it("reuses the cached label for an unchanged cell of a new object identity", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    const first = outlineLabelOf(cell("a", "code", "a = 1"), 0, cache);
    const entry = cache.get("a");
    expect(outlineLabelOf(cell("a", "code", "a = 1"), 3, cache)).toBe(first);
    expect(cache.get("a")).toBe(entry);
  });

  it("recomputes when the source or the cell type changes under the same id", () => {
    const cache = new Map<string, OutlineLabelEntry>();
    expect(outlineLabelOf(cell("a", "code", "# Title"), 0, cache)).toBe("# Title");
    expect(outlineLabelOf(cell("a", "code", "a = 2"), 0, cache)).toBe("a = 2");
    expect(outlineLabelOf(cell("a", "markdown", "# Title"), 0, cache)).toBe("Title");
    expect(cache.get("a")).toEqual({ source: "# Title", cellType: "markdown", label: "Title" });
  });
});
