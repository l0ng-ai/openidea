/**
 * Pure GFM pipe-table parser and minimal-diff editor helpers for Markdown Live Preview.
 *
 * Follows GFM table cell boundaries (splitting on unescaped `|` so currency like `$5`
 * never swallows separators, and escaping literal `|` as `\|` on commit). Enforces a cell
 * budget before allocating the grid, preserves extra body cells beyond the header column
 * count on column edits, and emits outer pipes when an outerless edit would become
 * ambiguous under GFM.
 */
import type { Text } from "@codemirror/state";

/** Maximum `rows * columns` expanded into an interactive table widget; larger tables stay as source. */
export const MAX_TABLE_CELLS = 10_000;

export type ColumnAlign = "none" | "left" | "center" | "right";

export interface TableCellSpan {
  /** Text inside the cell boundaries (between pipes), including padding spaces. */
  raw: string;
  /** Trimmed cell content displayed in the inline cell editor. */
  trimmed: string;
  /** Document offset right after the opening pipe (or line lead). */
  from: number;
  /** Document offset right before the closing pipe (or line end). */
  to: number;
  /** Document offset of the trimmed cell content start (or insertion point for an empty cell). */
  contentFrom: number;
  /** Document offset of the trimmed cell content end. */
  contentTo: number;
}

export interface ParsedTable {
  from: number;
  to: number;
  /** Shared leading whitespace (e.g. indentation inside a list or blockquote). */
  lead: string;
  /** Whether the table rows use outer leading/trailing pipes (`| a | b |`). */
  hasOuterPipes: boolean;
  /** Column alignments parsed from the delimiter row (row index 1 in source). */
  alignments: ColumnAlign[];
  /** Document range of the delimiter line. */
  delimiterFrom: number;
  delimiterTo: number;
  /** Row 0 is the header row; rows 1..N are body rows. All rows are normalized to `colCount`. */
  rows: TableCellSpan[][];
  /** Extra raw body cells beyond `colCount` (hidden by GFM, preserved across column mutations). */
  rowExtras: string[][];
  /** Per-row outer pipe flags (tracks mixed-pipe tables where header and body differ). */
  rowHasLeadingPipe: boolean[];
  rowHasTrailingPipe: boolean[];
  /** Line ranges for each logical row (row 0 = header line, rows 1..N = body lines). */
  rowLines: Array<{ from: number; to: number }>;
}

export interface TableEditResult {
  from: number;
  to: number;
  insert: string;
  focusRow?: number;
  focusCol?: number;
}

/** Splits a GFM table line into cell segment ranges `[start, end)` at unescaped `|` boundaries. */
export function splitTableSegments(line: string): Array<{ start: number; end: number }> {
  const lead = line.length - line.trimStart().length;
  const trail = line.trimEnd().length;
  if (lead >= trail) return [];

  const startsWithPipe = line[lead] === "|";
  let pos = startsWithPipe ? lead + 1 : lead;
  let segStart = pos;
  const segments: Array<{ start: number; end: number }> = [];

  while (pos < trail) {
    const ch = line[pos]!;
    if (ch === "\\" && pos + 1 < trail) {
      pos += 2;
      continue;
    }
    if (ch === "|") {
      segments.push({ start: segStart, end: pos });
      segStart = pos + 1;
    }
    pos++;
  }

  // Trailing pipe closes the final cell; omit empty trailing segment after an outer pipe.
  const endsWithUnescapedPipe =
    trail > lead && line[trail - 1] === "|" && countPrecedingBackslashes(line, trail - 1) % 2 === 0;
  if (!endsWithUnescapedPipe) {
    segments.push({ start: segStart, end: trail });
  }
  return segments;
}

function countPrecedingBackslashes(s: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && s[i] === "\\"; i--) count++;
  return count;
}

function parseDelimiterCell(raw: string): ColumnAlign | null {
  const t = raw.trim();
  if (!t) return null;
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  const inner = t.slice(left ? 1 : 0, right ? t.length - 1 : t.length);
  if (!inner.length || !/^-+$/.test(inner)) return null;
  if (left && right) return "center";
  if (left) return "left";
  if (right) return "right";
  return "none";
}

function parseRowCells(line: string, lineFrom: number, colCount: number): { cells: TableCellSpan[]; extras: string[] } {
  const segs = splitTableSegments(line);
  const cells: TableCellSpan[] = [];
  for (let i = 0; i < colCount; i++) {
    const seg = segs[i];
    if (seg) {
      const raw = line.slice(seg.start, seg.end);
      const trimmed = raw.trim();
      const leftPad = raw.length - raw.trimStart().length;
      const from = lineFrom + seg.start;
      const to = lineFrom + seg.end;
      const contentFrom = trimmed.length ? from + leftPad : Math.min(from + 1, to);
      const contentTo = trimmed.length ? contentFrom + trimmed.length : contentFrom;
      cells.push({ raw, trimmed, from, to, contentFrom, contentTo });
    } else {
      const end = lineFrom + line.trimEnd().length;
      cells.push({ raw: "", trimmed: "", from: end, to: end, contentFrom: end, contentTo: end });
    }
  }
  const extras = segs.length > colCount ? segs.slice(colCount).map((seg) => line.slice(seg.start, seg.end).trim()) : [];
  return { cells, extras };
}

function lineHasLeadingPipe(line: string): boolean {
  return line.trimStart().startsWith("|");
}

function lineHasTrailingPipe(line: string): boolean {
  const trimmed = line.trimEnd();
  return (
    trimmed.length > 0 && trimmed.endsWith("|") && countPrecedingBackslashes(trimmed, trimmed.length - 1) % 2 === 0
  );
}

/** Parses a GFM pipe table substring starting at `baseOffset` in the document. */
export function parseMarkdownTable(source: string, baseOffset = 0): ParsedTable | null {
  const lines = source.split("\n");
  if (lines.length < 2) return null;

  const headerLine = lines[0]!;
  const delimLine = lines[1]!;
  const delimSegs = splitTableSegments(delimLine);
  if (!delimSegs.length) return null;

  const alignments: ColumnAlign[] = [];
  for (const seg of delimSegs) {
    const align = parseDelimiterCell(delimLine.slice(seg.start, seg.end));
    if (!align) return null;
    alignments.push(align);
  }

  const headerSegs = splitTableSegments(headerLine);
  if (!headerSegs.length) return null;
  const colCount = Math.max(alignments.length, headerSegs.length);
  while (alignments.length < colCount) alignments.push("none");

  // Enforce the expanded cell budget before padding rows or allocating cell records.
  let rowCount = 1;
  for (let i = 2; i < lines.length; i++) {
    if (lines[i]!.trim()) rowCount++;
  }
  if (rowCount * colCount > MAX_TABLE_CELLS) return null;

  const lead = headerLine.slice(0, headerLine.length - headerLine.trimStart().length);
  const hasOuterPipes = lineHasLeadingPipe(headerLine) && lineHasTrailingPipe(headerLine);

  const rows: TableCellSpan[][] = [];
  const rowExtras: string[][] = [];
  const rowHasLeadingPipe: boolean[] = [];
  const rowHasTrailingPipe: boolean[] = [];
  const rowLines: Array<{ from: number; to: number }> = [];

  let offset = baseOffset;
  const headerFrom = offset;
  const headerTo = offset + headerLine.length;
  const parsedHeader = parseRowCells(headerLine, headerFrom, colCount);
  rows.push(parsedHeader.cells);
  rowExtras.push(parsedHeader.extras);
  rowHasLeadingPipe.push(lineHasLeadingPipe(headerLine));
  rowHasTrailingPipe.push(lineHasTrailingPipe(headerLine));
  rowLines.push({ from: headerFrom, to: headerTo });
  offset = headerTo + 1;

  const delimiterFrom = offset;
  const delimiterTo = offset + delimLine.length;
  offset = delimiterTo + 1;

  for (let i = 2; i < lines.length; i++) {
    const line = lines[i]!;
    const lineFrom = offset;
    const lineTo = offset + line.length;
    offset = lineTo + 1;
    if (!line.trim()) continue;
    const parsedRow = parseRowCells(line, lineFrom, colCount);
    rows.push(parsedRow.cells);
    rowExtras.push(parsedRow.extras);
    rowHasLeadingPipe.push(lineHasLeadingPipe(line));
    rowHasTrailingPipe.push(lineHasTrailingPipe(line));
    rowLines.push({ from: lineFrom, to: lineTo });
  }

  return {
    from: baseOffset,
    to: baseOffset + source.length,
    lead,
    hasOuterPipes,
    alignments,
    delimiterFrom,
    delimiterTo,
    rows,
    rowExtras,
    rowHasLeadingPipe,
    rowHasTrailingPipe,
    rowLines,
  };
}

/** Escapes all unescaped `|` as `\|` (per GFM table rules, including code/TeX spans) and converts newlines to `<br>`. */
export function escapeTableCell(text: string): string {
  const singleLine = text.replace(/\r?\n/g, "<br>");
  let out = "";
  for (let i = 0; i < singleLine.length; i++) {
    const ch = singleLine[i]!;
    if (ch === "\\" && i + 1 < singleLine.length) {
      out += ch + singleLine[i + 1]!;
      i++;
      continue;
    }
    if (ch === "|") {
      out += "\\|";
    } else {
      out += ch;
    }
  }
  return out;
}

function delimiterToken(align: ColumnAlign): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

function serializeRow(cells: readonly string[], lead: string, outerPipes: boolean): string {
  const body = cells.map((c) => ` ${c} `).join("|");
  return outerPipes ? `${lead}|${body}|` : `${lead}${cells.join(" | ")}`;
}

const LEADING_BLOCK_SYNTAX = /^(?:#{1,6}(?:[ \t]|$)|>|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|`{3,}|~{3,}|<)/;

function startsWithBlockSyntax(cell: string): boolean {
  return LEADING_BLOCK_SYNTAX.test(cell.trimStart());
}

function rowNeedsOuterPipes(cells: readonly string[], colCount: number, preferredOuterPipes: boolean): boolean {
  if (preferredOuterPipes || colCount <= 1) return true;
  const first = cells[0]?.trim() ?? "";
  const last = cells.at(-1)?.trim() ?? "";
  return !first || !last || startsWithBlockSyntax(first);
}

function needsExplicitOuterPipes(
  rows: readonly (readonly string[])[],
  colCount: number,
  preferredOuterPipes: boolean,
): boolean {
  if (preferredOuterPipes || colCount <= 1) return true;
  return rows.some((row) => rowNeedsOuterPipes(row, colCount, false));
}

function serializeTable(
  rows: readonly (readonly string[])[],
  alignments: readonly ColumnAlign[],
  lead: string,
  outerPipes: boolean,
  rowExtras?: readonly (readonly string[])[],
): string {
  const fullRows = rows.map((row, idx) => {
    const extras = rowExtras?.[idx];
    return extras && extras.length ? [...row, ...extras] : row;
  });
  const useOuter = needsExplicitOuterPipes(fullRows, alignments.length, outerPipes);
  const out: string[] = [];
  out.push(serializeRow(fullRows[0] ?? [], lead, useOuter));
  out.push(
    serializeRow(
      alignments.map((a) => delimiterToken(a)),
      lead,
      useOuter,
    ),
  );
  for (let i = 1; i < fullRows.length; i++) {
    out.push(serializeRow(fullRows[i]!, lead, useOuter));
  }
  return out.join("\n");
}

/**
 * Produces a minimal single-cell change when editing cell `(row, col)`.
 * Preserves all surrounding rows, pipes, and alignment formatting untouched.
 */
export function formatCellChange(
  table: ParsedTable,
  row: number,
  col: number,
  nextRaw: string,
): TableEditResult | null {
  const targetRow = table.rows[row];
  const cell = targetRow?.[col];
  if (!targetRow || !cell) return null;

  const escaped = escapeTableCell(nextRaw.trim());
  if (escaped === cell.trimmed) return null;

  const hasLeadingPipe = table.rowHasLeadingPipe[row] ?? table.hasOuterPipes;
  const hasTrailingPipe = table.rowHasTrailingPipe[row] ?? table.hasOuterPipes;
  const extras = table.rowExtras[row] ?? [];
  const needsLeadingRewrite = !hasLeadingPipe && col === 0 && (!escaped || startsWithBlockSyntax(escaped));
  const needsTrailingRewrite = !hasTrailingPipe && col === targetRow.length - 1 && !escaped && extras.length === 0;

  // If the source row had fewer pipes than `colCount`, or editing an outerless edge cell on this
  // row would shift columns or introduce block syntax under GFM, rewrite just this row with outer pipes.
  if ((cell.from === cell.to && cell.raw === "") || needsLeadingRewrite || needsTrailingRewrite) {
    const line = table.rowLines[row]!;
    const cells = [...targetRow.map((c, idx) => (idx === col ? escaped : c.trimmed)), ...extras];
    const useOuter = rowNeedsOuterPipes(cells, table.alignments.length, hasLeadingPipe && hasTrailingPipe);
    return { from: line.from, to: line.to, insert: serializeRow(cells, table.lead, useOuter) };
  }

  const needsLeadingSpace = hasLeadingPipe || col > 0;
  const needsTrailingSpace = hasTrailingPipe || col < targetRow.length - 1;
  const padded = escaped
    ? `${needsLeadingSpace ? " " : ""}${escaped}${needsTrailingSpace ? " " : ""}`
    : needsLeadingSpace && needsTrailingSpace
      ? "  "
      : " ";
  return { from: cell.from, to: cell.to, insert: padded };
}

/** Sets the alignment of column `col`, modifying only the delimiter row. */
export function formatColumnAlignment(table: ParsedTable, col: number, align: ColumnAlign): TableEditResult | null {
  if (col < 0 || col >= table.alignments.length) return null;
  const nextAlign: ColumnAlign = table.alignments[col] === align ? "none" : align;
  const nextAlignments = table.alignments.map((a, i) => (i === col ? nextAlign : a));
  const useOuter = table.hasOuterPipes || nextAlignments.length <= 1;
  const line = serializeRow(
    nextAlignments.map((a) => delimiterToken(a)),
    table.lead,
    useOuter,
  );
  return { from: table.delimiterFrom, to: table.delimiterTo, insert: line };
}

/** Inserts an empty row immediately after `afterRow` (0 = right under header). */
export function formatInsertRow(table: ParsedTable, afterRow: number): TableEditResult {
  const colCount = table.alignments.length;
  const clamped = Math.max(0, Math.min(afterRow, table.rows.length - 1));
  const blankRow = serializeRow(
    Array.from({ length: colCount }, () => ""),
    table.lead,
    table.hasOuterPipes || colCount <= 1,
  );
  // Row 0 is above the delimiter line, so inserting after row 0 inserts after the delimiter line.
  const insertAt = clamped === 0 ? table.delimiterTo : table.rowLines[clamped]!.to;
  return {
    from: insertAt,
    to: insertAt,
    insert: `\n${blankRow}`,
    focusRow: clamped + 1,
    focusCol: 0,
  };
}

/** Deletes body row `row` (cannot delete header row 0). */
export function formatDeleteRow(table: ParsedTable, row: number): TableEditResult | null {
  if (row <= 0 || row >= table.rows.length) return null;
  const line = table.rowLines[row]!;
  // Remove the preceding newline + the row line itself.
  const from = Math.max(table.from, line.from - 1);
  const nextFocusRow = Math.min(row, table.rows.length - 2);
  return {
    from,
    to: line.to,
    insert: "",
    focusRow: Math.max(0, nextFocusRow),
    focusCol: 0,
  };
}

/** Inserts a new empty column right after `afterCol`, preserving extra body cells beyond `colCount`. */
export function formatInsertColumn(table: ParsedTable, afterCol: number): TableEditResult {
  const insertIdx = Math.max(0, Math.min(afterCol + 1, table.alignments.length));
  const nextAlignments = [
    ...table.alignments.slice(0, insertIdx),
    "none" as ColumnAlign,
    ...table.alignments.slice(insertIdx),
  ];
  const nextRows = table.rows.map((row) => {
    const texts = row.map((c) => c.trimmed);
    return [...texts.slice(0, insertIdx), "", ...texts.slice(insertIdx)];
  });
  return {
    from: table.from,
    to: table.to,
    insert: serializeTable(nextRows, nextAlignments, table.lead, table.hasOuterPipes, table.rowExtras),
    focusRow: 0,
    focusCol: insertIdx,
  };
}

/** Deletes column `col` (refuses when only 1 column remains), preserving extra body cells beyond `colCount`. */
export function formatDeleteColumn(table: ParsedTable, col: number): TableEditResult | null {
  if (table.alignments.length <= 1 || col < 0 || col >= table.alignments.length) return null;
  const nextAlignments = table.alignments.filter((_, i) => i !== col);
  const nextRows = table.rows.map((row) => row.filter((_, i) => i !== col).map((c) => c.trimmed));
  return {
    from: table.from,
    to: table.to,
    insert: serializeTable(nextRows, nextAlignments, table.lead, table.hasOuterPipes, table.rowExtras),
    focusRow: 0,
    focusCol: Math.min(col, nextAlignments.length - 1),
  };
}

/** Deletes the entire table block (including one trailing newline when present). */
export function formatDeleteTable(doc: Text, from: number, to: number): TableEditResult {
  const clampedFrom = Math.max(0, Math.min(from, doc.length));
  let clampedTo = Math.max(clampedFrom, Math.min(to, doc.length));
  if (clampedTo < doc.length && doc.sliceString(clampedTo, clampedTo + 1) === "\n") {
    clampedTo += 1;
  }
  return { from: clampedFrom, to: clampedTo, insert: "" };
}
