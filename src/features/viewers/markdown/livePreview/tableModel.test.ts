import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { markdownLanguage } from "@codemirror/lang-markdown";
import {
  MAX_TABLE_CELLS,
  escapeTableCell,
  formatCellChange,
  formatColumnAlignment,
  formatDeleteColumn,
  formatDeleteRow,
  formatDeleteTable,
  formatInsertColumn,
  formatInsertRow,
  parseMarkdownTable,
  splitTableSegments,
} from "./tableModel";

const SAMPLE = [
  "| Name | Expression | Notes |",
  "| :--- | :---: | ---: |",
  "| Alpha | `a \\| b` | first \\| row |",
  "| Beta | $5 | second |",
].join("\n");

function hasLezerTable(md: string): boolean {
  const tree = markdownLanguage.parser.parse(md);
  let found = false;
  tree.iterate({
    enter(node) {
      if (node.name === "Table") {
        found = true;
        return false;
      }
    },
  });
  return found;
}

describe("GFM table model", () => {
  it("splits pipe rows using GFM pipe boundaries so currency like $5 never swallows separators", () => {
    const line = "| a | $5 | c | keep \\| pipe |";
    const segs = splitTableSegments(line).map((s) => line.slice(s.start, s.end).trim());
    expect(segs).toEqual(["a", "$5", "c", "keep \\| pipe"]);
  });

  it("parses header, alignments, and body rows with accurate offsets", () => {
    const parsed = parseMarkdownTable(SAMPLE, 10);
    expect(parsed).not.toBeNull();
    expect(parsed!.from).toBe(10);
    expect(parsed!.to).toBe(10 + SAMPLE.length);
    expect(parsed!.alignments).toEqual(["left", "center", "right"]);
    expect(parsed!.rows).toHaveLength(3);
    expect(parsed!.rows[0]!.map((c) => c.trimmed)).toEqual(["Name", "Expression", "Notes"]);
    expect(parsed!.rows[1]!.map((c) => c.trimmed)).toEqual(["Alpha", "`a \\| b`", "first \\| row"]);
    expect(parsed!.rows[2]!.map((c) => c.trimmed)).toEqual(["Beta", "$5", "second"]);
  });

  it("rejects non-table text and tables exceeding MAX_TABLE_CELLS before allocating cells", () => {
    expect(parseMarkdownTable("just a paragraph\nsecond line")).toBeNull();
    expect(parseMarkdownTable("| only header |")).toBeNull();

    // 250 columns × 41 rows = 10,250 > MAX_TABLE_CELLS (10,000)
    const cols = 250;
    const header = `| ${Array.from({ length: cols }, (_, i) => `c${i}`).join(" | ")} |`;
    const delim = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
    const body = Array.from({ length: Math.ceil(MAX_TABLE_CELLS / cols) + 1 }, () => "| x |").join("\n");
    expect(parseMarkdownTable(`${header}\n${delim}\n${body}`)).toBeNull();
  });

  it("applies minimal single-cell edits without touching sibling cells or rows", () => {
    const parsed = parseMarkdownTable(SAMPLE, 0)!;
    const edit = formatCellChange(parsed, 1, 0, "Gamma");
    expect(edit).not.toBeNull();
    const updated = SAMPLE.slice(0, edit!.from) + edit!.insert + SAMPLE.slice(edit!.to);
    expect(updated).toBe(
      [
        "| Name | Expression | Notes |",
        "| :--- | :---: | ---: |",
        "| Gamma | `a \\| b` | first \\| row |",
        "| Beta | $5 | second |",
      ].join("\n"),
    );
  });

  it("escapes literal pipes everywhere (including code and TeX spans) and turns line breaks into <br>", () => {
    expect(escapeTableCell("a | b\n`c | d`")).toBe("a \\| b<br>`c \\| d`");
    expect(escapeTableCell("$x | y$ | z")).toBe("$x \\| y$ \\| z");
    expect(escapeTableCell("already \\| escaped")).toBe("already \\| escaped");
  });

  it("updates column alignment on the delimiter row only and toggles off when repeated", () => {
    const parsed = parseMarkdownTable(SAMPLE, 0)!;
    const edit = formatColumnAlignment(parsed, 0, "right")!;
    const afterRight = SAMPLE.slice(0, edit.from) + edit.insert + SAMPLE.slice(edit.to);
    expect(afterRight.split("\n")[1]).toBe("| ---: | :---: | ---: |");
    // Repeating same alignment resets to none (`---`).
    const parsed2 = parseMarkdownTable(afterRight, 0)!;
    const toggleOff = formatColumnAlignment(parsed2, 0, "right")!;
    const afterReset = afterRight.slice(0, toggleOff.from) + toggleOff.insert + afterRight.slice(toggleOff.to);
    expect(afterReset.split("\n")[1]).toBe("| --- | :---: | ---: |");
  });

  it("inserts and deletes rows while protecting the header row", () => {
    const parsed = parseMarkdownTable(SAMPLE, 0)!;
    expect(formatDeleteRow(parsed, 0)).toBeNull();

    const inserted = formatInsertRow(parsed, 0);
    const withRow = SAMPLE.slice(0, inserted.from) + inserted.insert + SAMPLE.slice(inserted.to);
    expect(withRow.split("\n")).toHaveLength(5);
    expect(withRow.split("\n")[2]).toBe("|  |  |  |");
    expect(inserted.focusRow).toBe(1);

    const deleted = formatDeleteRow(parsed, 1)!;
    const withoutRow = SAMPLE.slice(0, deleted.from) + deleted.insert + SAMPLE.slice(deleted.to);
    expect(withoutRow).toBe(
      ["| Name | Expression | Notes |", "| :--- | :---: | ---: |", "| Beta | $5 | second |"].join("\n"),
    );
  });

  it("inserts and deletes columns while refusing to delete the final column", () => {
    const parsed = parseMarkdownTable(SAMPLE, 0)!;
    const inserted = formatInsertColumn(parsed, 1);
    const withCol = SAMPLE.slice(0, inserted.from) + inserted.insert + SAMPLE.slice(inserted.to);
    expect(withCol.split("\n")[0]).toBe("| Name | Expression |  | Notes |");
    expect(withCol.split("\n")[1]).toBe("| :--- | :---: | --- | ---: |");

    const deleted = formatDeleteColumn(parsed, 2)!;
    const withoutCol = SAMPLE.slice(0, deleted.from) + deleted.insert + SAMPLE.slice(deleted.to);
    expect(withoutCol.split("\n")[0]).toBe("| Name | Expression |");
    expect(withoutCol.split("\n")[1]).toBe("| :--- | :---: |");

    const singleCol = parseMarkdownTable("| Only |\n| --- |\n| Val |", 0)!;
    expect(formatDeleteColumn(singleCol, 0)).toBeNull();
  });

  it("keeps outerless tables valid under the Lezer GFM parser after column edits", () => {
    const outerless = ["A | B", "--- | ---", "x | y"].join("\n");
    const parsed = parseMarkdownTable(outerless, 0)!;

    // Insert column at right edge -> empty edge cell requires outer pipes to remain a valid GFM table.
    const afterInsertRight = formatInsertColumn(parsed, 1).insert;
    expect(hasLezerTable(afterInsertRight)).toBe(true);
    expect(parseMarkdownTable(afterInsertRight, 0)?.alignments).toHaveLength(3);

    // Delete column B -> 1-column table requires outer pipes to remain a valid GFM table.
    const afterDeleteB = formatDeleteColumn(parsed, 1)!.insert;
    expect(hasLezerTable(afterDeleteB)).toBe(true);
    expect(parseMarkdownTable(afterDeleteB, 0)?.alignments).toHaveLength(1);

    // Insert column in the middle -> outerless form stays unambiguous and is preserved.
    const afterInsertMid = formatInsertColumn(parsed, 0).insert;
    expect(afterInsertMid.startsWith("A |  | B")).toBe(true);
    expect(hasLezerTable(afterInsertMid)).toBe(true);

    // Clearing an existing edge cell in an outerless header row rewrites that row with outer pipes,
    // and sequentially clearing an edge cell in the still-outerless body row preserves column positions.
    const clearEdge = formatCellChange(parsed, 0, 1, "")!;
    const afterClearEdge = outerless.slice(0, clearEdge.from) + clearEdge.insert + outerless.slice(clearEdge.to);
    expect(afterClearEdge.split("\n")[0]).toBe("| A |  |");
    expect(hasLezerTable(afterClearEdge)).toBe(true);

    const parsedAfterHeader = parseMarkdownTable(afterClearEdge, 0)!;
    const clearBodyFirst = formatCellChange(parsedAfterHeader, 1, 0, "")!;
    const afterClearBody =
      afterClearEdge.slice(0, clearBodyFirst.from) + clearBodyFirst.insert + afterClearEdge.slice(clearBodyFirst.to);
    expect(afterClearBody.split("\n")[2]).toBe("|  | y |");
    expect(hasLezerTable(afterClearBody)).toBe(true);
    const reparsed = parseMarkdownTable(afterClearBody, 0)!;
    expect(reparsed.rows[0]!.map((c) => c.trimmed)).toEqual(["A", ""]);
    expect(reparsed.rows[1]!.map((c) => c.trimmed)).toEqual(["", "y"]);

    // Deleting col 0 when col 1 starts with Markdown block syntax (`# b`) emits outer pipes.
    const withBlockLead = ["a | # b | c", "--- | --- | ---", "x | y | z"].join("\n");
    const parsedBlock = parseMarkdownTable(withBlockLead, 0)!;
    const afterDeleteLead = formatDeleteColumn(parsedBlock, 0)!.insert;
    expect(afterDeleteLead.split("\n")[0]).toBe("| # b | c |");
    expect(hasLezerTable(afterDeleteLead)).toBe(true);
  });

  it("preserves extra body cells outside the header column count on column insert and delete", () => {
    const withExtra = ["| H1 | H2 |", "| --- | --- |", "| x | y | extra |"].join("\n");
    const parsed = parseMarkdownTable(withExtra, 0)!;
    expect(parsed.rows[1]!.map((c) => c.trimmed)).toEqual(["x", "y"]);
    expect(parsed.rowExtras[1]).toEqual(["extra"]);

    const afterInsert = formatInsertColumn(parsed, 0).insert;
    expect(afterInsert.split("\n")[2]).toBe("| x |  | y | extra |");

    const afterDelete = formatDeleteColumn(parsed, 0)!.insert;
    expect(afterDelete.split("\n")[2]).toBe("| y | extra |");
  });

  it("deletes the full table cleanly including one trailing newline", () => {
    const doc = Text.of(["Before", "", ...SAMPLE.split("\n"), "", "After"]);
    const tableFrom = doc.line(3).from;
    const tableTo = doc.line(6).to;
    const edit = formatDeleteTable(doc, tableFrom, tableTo);
    const next = doc.sliceString(0, edit.from) + edit.insert + doc.sliceString(edit.to);
    expect(next).toBe("Before\n\n\nAfter");
  });
});
