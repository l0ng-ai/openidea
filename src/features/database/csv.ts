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
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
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
  let start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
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
