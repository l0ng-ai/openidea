/**
 * `.csv` / `.tsv` files as a table (DataGrip's CSV editor): the delimiter and the header row
 * guessed from the text, then the rows parsed with the result grid's own CSV reader.
 */
import { parseDelimited } from "./model";

export const isCsvPath = (path: string) => /\.(csv|tsv)$/i.test(path);

const DELIMITERS = [",", ";", "\t", "|"];
/** Enough lines to judge by, cut where a quoted field may run on. */
export const DELIMITER_SAMPLE_CHARS = 64 * 1024;
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i;

/** Tab for `.tsv`; for `.csv` the candidate that splits the first lines into the most equal, widest rows. */
export function detectDelimiter(text: string, path: string): string {
  if (/\.tsv$/i.test(path)) return "\t";
  const cut =
    text.length > DELIMITER_SAMPLE_CHARS
      ? text.slice(0, text.lastIndexOf("\n", DELIMITER_SAMPLE_CHARS) + 1 || DELIMITER_SAMPLE_CHARS)
      : text;
  let best = { delimiter: ",", score: 0 };
  for (const delimiter of DELIMITERS) {
    const rows = parseDelimited(cut, delimiter).filter((r) => r.length > 1 || r[0] !== "");
    if (!rows.length) continue;
    const counts = new Map<number, number>();
    for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    const [width, same] = [...counts].reduce((a, b) => (b[1] > a[1] || (b[1] === a[1] && b[0] > a[0]) ? b : a));
    if (width < 2) continue;
    // Share of rows with the common width first, then the width itself.
    const score = (same / rows.length) * 1000 + width;
    if (score > best.score) best = { delimiter, score };
  }
  return best.delimiter;
}

/** The first row names the columns when none of its cells is empty or a number and more rows follow. */
export function looksLikeHeader(rows: readonly string[][]): boolean {
  const first = rows[0];
  return !!first && rows.length > 1 && first.every((c) => c.trim() !== "" && !NUMBER.test(c.trim()));
}

export interface CsvTable {
  delimiter: string;
  header: boolean;
  columns: string[];
  rows: string[][];
}

/**
 * Resolves header detection and disambiguated column names for parsed CSV/TSV records
 * without cloning row arrays.
 */
export function resolveCsvColumns(
  records: readonly (readonly string[])[],
  width: number,
  header?: boolean,
): { header: boolean; columns: string[] } {
  const named = header ?? looksLikeHeader(records as readonly string[][]);
  const names = named ? (records[0] ?? []) : [];
  const seen = new Set<string>();
  const columns = Array.from({ length: width }, (_, i) => {
    const base = names[i]?.trim() || `C${i + 1}`;
    let name = base;
    for (let n = 2; seen.has(name); n++) name = `${base}_${n}`;
    seen.add(name);
    return name;
  });
  return { header: named, columns };
}

/**
 * The file's table: blank lines skipped, short rows padded so every row has every column.
 * `header` overrides the guess; columns without a header name are numbered, and repeated
 * names get a suffix so sorting and filtering can tell them apart.
 */
export function parseCsv(text: string, path: string, header?: boolean): CsvTable {
  const delimiter = detectDelimiter(text, path);
  const rows = parseDelimited(text, delimiter, true);
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  const { header: named, columns } = resolveCsvColumns(rows, width, header);
  const data = named ? rows.slice(1) : rows;
  for (const r of data) while (r.length < width) r.push("");
  return { delimiter, header: named, columns, rows: data };
}

/**
 * The record and field the text offset `at` falls in, counted the way `parseCsv` reads the file
 * (blank lines skipped, the header row included); null on a blank line.
 */
export function csvCellAt(text: string, delimiter: string, at: number): { record: number; col: number } | null {
  let record = 0;
  let col = 0;
  let length = 0;
  let quoted = false;
  let recordStart = bomOf(text);
  let i = recordStart;
  for (; i < text.length && i < at; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') length++;
      else if (text[i + 1] === '"') {
        length++;
        i++;
      } else quoted = false;
    } else if (ch === '"' && length === 0) quoted = true;
    else if (ch === delimiter) {
      col++;
      length = 0;
    } else if (ch === "\n" || ch === "\r") {
      if (i > recordStart) record++;
      if (ch === "\r" && text[i + 1] === "\n") i++;
      recordStart = i + 1;
      col = 0;
      length = 0;
    } else length++;
  }
  const blank = i === recordStart && (at >= text.length || text[at] === "\n" || text[at] === "\r");
  return blank ? null : { record, col };
}

/**
 * The text range of field `col` of record `record`, counted as `csvCellAt` counts (blank lines
 * skipped, the header row included), quotes included; for a field past the end of a short
 * record, the empty range at its end with the delimiters still `missing` before it. Null when the
 * record doesn't exist.
 */
export function csvFieldRange(
  text: string,
  delimiter: string,
  record: number,
  col: number,
): { from: number; to: number; missing: number } | null {
  let rec = 0;
  let c = 0;
  let start = bomOf(text);
  let length = 0;
  let quoted = false;
  for (let i = start; i <= text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === undefined) return rec === record && c === col ? { from: start, to: i, missing: 0 } : null;
      if (ch !== '"') length++;
      else if (text[i + 1] === '"') {
        length++;
        i++;
      } else quoted = false;
      continue;
    }
    const end = ch === undefined || ch === "\n" || ch === "\r";
    if (ch === '"' && length === 0 && i === start) {
      quoted = true;
      continue;
    }
    if (ch === delimiter || end) {
      const blank = end && c === 0 && i === start;
      if (!blank && rec === record) {
        if (c === col) return { from: start, to: i, missing: 0 };
        if (end) return { from: i, to: i, missing: col - c };
      }
      if (end) {
        if (!blank) rec++;
        if (ch === undefined) return null;
        if (ch === "\r" && text[i + 1] === "\n") i++;
        c = 0;
      } else c++;
      start = i + 1;
      length = 0;
      continue;
    }
    length++;
  }
  return null;
}

/** Encode a field, quoting an empty value when it is the whole record. */
export function csvField(value: string, delimiter: string, onlyField = false): string {
  return (onlyField && value === "") || value.includes(delimiter) || /["\r\n]/.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

export interface CsvRecord {
  /** Each field's text range, quotes included. */
  fields: Array<{ from: number; to: number }>;
  /** Where the next record may start: after this record's line break, or the end of the text. */
  end: number;
}

/** The file's records with the text range of each field, counted as `parseCsv` reads them (blank lines skipped). */
export function csvRecords(text: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: CsvRecord["fields"] = [];
  let start = bomOf(text);
  let quoted = false;
  for (let i = start; i <= text.length; i++) {
    const ch = text[i];
    if (quoted && ch !== undefined) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else quoted = false;
      }
      continue;
    }
    if (ch === '"' && i === start) {
      quoted = true;
      continue;
    }
    const end = ch === undefined || ch === "\n" || ch === "\r";
    if (ch !== delimiter && !end) continue;
    fields.push({ from: start, to: i });
    if (end) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      const blank = fields.length === 1 && fields[0]!.from === fields[0]!.to;
      if (!blank) records.push({ fields, end: Math.min(i + 1, text.length) });
      fields = [];
    }
    start = i + 1;
  }
  return records;
}

type Change = { from: number; to?: number; insert?: string };

/** Applies a text change, or a list of them, the way the editor applies transactions: back to front. */
export function applyCsvChange(text: string, changes: Change | Change[]): string {
  const all = Array.isArray(changes) ? changes : [changes];
  return [...all]
    .sort((a, b) => b.from - a.from)
    .reduce((t, c) => t.slice(0, c.from) + (c.insert ?? "") + t.slice(c.to ?? c.from), text);
}

const lineBreak = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** The text's leading byte-order mark, skipped while scanning records and fields. */
const bomOf = (text: string) => (text.charCodeAt(0) === 0xfeff ? 1 : 0);

/** An empty record of `width` fields after record `after` (-1: before the first), or at the end. */
export function csvAddRow(text: string, delimiter: string, width: number, after?: number): Change {
  const records = csvRecords(text, delimiter);
  const eol = lineBreak(text);
  // A record of one empty field would read as a blank line, so it is quoted.
  const row = width > 1 ? delimiter.repeat(width - 1) : '""';
  const at = after === undefined || after >= records.length - 1 ? undefined : after;
  if (at === undefined) {
    const tail = text.length > 0 && !/[\r\n]$/.test(text) ? eol : "";
    return { from: text.length, insert: tail + row + eol };
  }
  const from = at < 0 ? (records[0]?.fields[0]?.from ?? 0) : records[at]!.end;
  return { from, insert: row + eol };
}

/** The records `indexes` removed with their line breaks. */
export function csvDeleteRows(text: string, delimiter: string, indexes: readonly number[]): Change[] {
  const records = csvRecords(text, delimiter);
  return [...new Set(indexes)]
    .filter((r) => records[r])
    .sort((a, b) => a - b)
    .map((r) => ({ from: records[r]!.fields[0]!.from, to: records[r + 1]?.fields[0]?.from ?? text.length }));
}

/** A column after column `after` in every record long enough to have it, `name` in the header record. */
export function csvAddColumn(text: string, delimiter: string, after: number, name: string | null): Change[] {
  return csvRecords(text, delimiter).flatMap((record, i) => {
    const field = record.fields[after];
    if (!field) return [];
    const value = i === 0 && name !== null ? csvField(name, delimiter) : "";
    return [{ from: field.to, insert: delimiter + value }];
  });
}

/** Columns `cols` removed from every record, each with one delimiter next to it. */
export function csvDeleteColumns(text: string, delimiter: string, cols: readonly number[]): Change[] {
  const set = [...new Set(cols)].sort((a, b) => a - b);
  return csvRecords(text, delimiter).flatMap((record) => {
    const { fields } = record;
    const kept = fields.filter((_, c) => !set.includes(c));
    if (kept.length === fields.length) return [];
    if (!kept.length || (kept.length === 1 && kept[0]!.from === kept[0]!.to))
      return [{ from: fields[0]!.from, to: fields.at(-1)!.to, insert: '""' }];
    // The leading removed fields go up to the first kept one; any other takes the delimiter before it.
    const first = fields.findIndex((_, c) => !set.includes(c));
    const changes: Change[] = first > 0 ? [{ from: fields[0]!.from, to: fields[first]!.from }] : [];
    for (const c of set) if (c > first && fields[c]) changes.push({ from: fields[c - 1]!.to, to: fields[c]!.to });
    return changes;
  });
}

/**
 * Columns `order` (old column indexes in their new sequence): each record's fields rewritten in
 * the new order, quoted fields kept intact; blank lines, line breaks and a byte-order mark stay.
 */
export function csvMoveColumns(text: string, delimiter: string, order: readonly number[]): Change[] {
  return csvRecords(text, delimiter).map(({ fields }) => ({
    from: fields[0]!.from,
    to: fields.at(-1)!.to,
    insert: order.map((c) => (fields[c] ? text.slice(fields[c].from, fields[c].to) : "")).join(delimiter),
  }));
}
