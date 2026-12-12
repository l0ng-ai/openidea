import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import {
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
  "| Alpha | `a | b` | first \\| row |",
  "| Beta | $x | y$ | second |",
].join("\n");

describe("GFM table model", () => {
  it("splits pipe rows while respecting escapes, inline code, and inline math", () => {
    const line = "| Alpha | `a | b` | $x | y$ | keep \\| pipe |";
    const segs = splitTableSegments(line).map((s) => line.slice(s.start, s.end).trim());
    expect(segs).toEqual(["Alpha", "`a | b`", "$x | y$", "keep \\| pipe"]);
  });

  it("parses header, alignments, and body rows with accurate offsets", () => {
    const parsed = parseMarkdownTable(SAMPLE, 10);
    expect(parsed).not.toBeNull();
    expect(parsed!.from).toBe(10);
    expect(parsed!.to).toBe(10 + SAMPLE.length);
    expect(parsed!.alignments).toEqual(["left", "center", "right"]);
    expect(parsed!.rows).toHaveLength(3);
    expect(parsed!.rows[0]!.map((c) => c.trimmed)).toEqual(["Name", "Expression", "Notes"]);
    expect(parsed!.rows[1]!.map((c) => c.trimmed)).toEqual(["Alpha", "`a | b`", "first \\| row"]);
    expect(parsed!.rows[2]!.map((c) => c.trimmed)).toEqual(["Beta", "$x | y$", "second"]);
  });

  it("rejects non-table text", () => {
    expect(parseMarkdownTable("just a paragraph\nsecond line")).toBeNull();
    expect(parseMarkdownTable("| only header |")).toBeNull();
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
        "| Gamma | `a | b` | first \\| row |",
        "| Beta | $x | y$ | second |",
      ].join("\n"),
    );
  });

  it("escapes raw pipes outside code/math and turns line breaks into <br>", () => {
    expect(escapeTableCell("a | b\n`c | d`")).toBe("a \\| b<br>`c | d`");
    expect(escapeTableCell("$x | y$ | z")).toBe("$x | y$ \\| z");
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
      ["| Name | Expression | Notes |", "| :--- | :---: | ---: |", "| Beta | $x | y$ | second |"].join("\n"),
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

  it("deletes the full table cleanly including one trailing newline", () => {
    const doc = Text.of(["Before", "", ...SAMPLE.split("\n"), "", "After"]);
    const tableFrom = doc.line(3).from;
    const tableTo = doc.line(6).to;
    const edit = formatDeleteTable(doc, tableFrom, tableTo);
    const next = doc.sliceString(0, edit.from) + edit.insert + doc.sliceString(edit.to);
    expect(next).toBe("Before\n\n\nAfter");
  });
});
