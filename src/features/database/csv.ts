/**
 * `.csv` / `.tsv` files as a table (DataGrip's CSV editor): the delimiter and the header row
 * guessed from the text, then the rows parsed with the result grid's own CSV reader.
 */
import { parseDelimited } from "./model";

export const isCsvPath = (path: string) => /\.(csv|tsv)$/i.test(path);

const DELIMITERS = [",", ";", "\t", "|"];
/** Enough lines to judge by, cut where a quoted field may run on. */
const SAMPLE = 64 * 1024;
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i;

/** Tab for `.tsv`; for `.csv` the candidate that splits the first lines into the most equal, widest rows. */
export function detectDelimiter(text: string, path: string): string {
  if (/\.tsv$/i.test(path)) return "\t";
  const cut = text.length > SAMPLE ? text.slice(0, text.lastIndexOf("\n", SAMPLE) + 1 || SAMPLE) : text;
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
 * The file's table: blank lines skipped, short rows padded so every row has every column.
 * `header` overrides the guess; columns without a header name are numbered, and repeated
 * names get a suffix so sorting and filtering can tell them apart.
 */
export function parseCsv(text: string, path: string, header?: boolean): CsvTable {
  const delimiter = detectDelimiter(text, path);
  const rows = parseDelimited(text, delimiter).filter((r) => r.length > 1 || r[0] !== "");
  const named = header ?? looksLikeHeader(rows);
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  const names = named ? rows.shift()! : [];
  const seen = new Set<string>();
  const columns = Array.from({ length: width }, (_, i) => {
    const base = names[i]?.trim() || `C${i + 1}`;
    let name = base;
    for (let n = 2; seen.has(name); n++) name = `${base}_${n}`;
    seen.add(name);
    return name;
  });
  for (const r of rows) while (r.length < width) r.push("");
  return { delimiter, header: named, columns, rows };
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
  let i = bomOf(text);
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
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (col > 0 || length > 0) record++;
      col = 0;
      length = 0;
    } else length++;
  }
  const blank = !quoted && col === 0 && length === 0 && (at >= text.length || text[at] === "\n" || text[at] === "\r");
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
      if (rec === record && c === col) return { from: start, to: i, missing: 0 };
      if (end) {
        const blank = c === 0 && i === start;
        if (!blank && rec === record) return { from: i, to: i, missing: col - c };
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

/** `value` as one field of a `delimiter`-separated line: quoted when it holds the delimiter, a quote or a line break. */
export function csvField(value: string, delimiter: string): string {
  return value.includes(delimiter) || /["\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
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
    if (!kept.length) return [{ from: fields[0]!.from, to: fields.at(-1)!.to, insert: '""' }];
    // The leading removed fields go up to the first kept one; any other takes the delimiter before it.
    const first = fields.findIndex((_, c) => !set.includes(c));
    const changes: Change[] = first > 0 ? [{ from: fields[0]!.from, to: fields[first]!.from }] : [];
    for (const c of set) if (c > first && fields[c]) changes.push({ from: fields[c - 1]!.to, to: fields[c]!.to });
    return changes;
  });
}

/**
 * Columns `order` (old column indexes in their new sequence) written back as one reordered
 * document: every record's fields are replaced with them in the new order, quoted fields kept
 * intact, on the file's line breaks — one undo step of the editor.
 */
export function csvMoveColumns(text: string, delimiter: string, order: readonly number[]): Change {
  const records = csvRecords(text, delimiter);
  const eol = lineBreak(text);
  const lines = records.map((record) =>
    order
      .map((c) => {
        const field = record.fields[c];
        return field ? text.slice(field.from, field.to) : "";
      })
      .join(delimiter),
  );
  return { from: 0, to: text.length, insert: lines.join(eol) + (lines.length ? eol : "") };
}
