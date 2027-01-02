import { charAround } from "@/platform/codePoints";

/**
 * Find in console output (Run, Debug): every occurrence in every line, with IDEA's
 * Match Case / Words / Regex options. Matches carry the line's stable id so the
 * bar can keep the current match while output keeps arriving.
 */

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const DEFAULT_FIND_OPTIONS: FindOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
};

export interface ConsoleMatch {
  /** Index into the console's current lines. */
  line: number;
  /** Stable line id (survives trimming of older lines). */
  lineId: number;
  /** UTF-16 offsets into the line's text. */
  start: number;
  end: number;
}

export interface FindResult {
  matches: ConsoleMatch[];
  /** More matches exist than were collected. */
  overflow: boolean;
  /** The query is an invalid regular expression. */
  invalid: boolean;
}

/** Matches collected per search; the counter shows `N+` beyond this. */
export const MAX_MATCHES = 2000;

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;
const WORD_CHAR = /[\p{L}\p{N}_$]/u;

function wholeWord(text: string, start: number, end: number): boolean {
  return !WORD_CHAR.test(charAround(text, start - 1)) && !WORD_CHAR.test(charAround(text, end));
}

/**
 * The matches of `query` in `lines`, in document order: the first `limit` of them, or with `backward`
 * the last `limit` (those nearest the end).
 */
export function findInLines(
  lines: readonly { id: number; text: string }[],
  query: string,
  options: FindOptions,
  limit = MAX_MATCHES,
  backward = false,
): FindResult {
  if (!query) return { matches: [], overflow: false, invalid: false };
  const source = options.regex ? query : query.replace(REGEX_SPECIALS, "\\$&");
  let re: RegExp;
  try {
    re = new RegExp(source, options.caseSensitive ? "gu" : "giu");
  } catch {
    return { matches: [], overflow: false, invalid: true };
  }
  /** Up to `cap` matches in one line, in order. */
  const inLine = (line: number, cap: number): ConsoleMatch[] => {
    const { id, text } = lines[line]!;
    const out: ConsoleMatch[] = [];
    re.lastIndex = 0;
    let found: RegExpExecArray | null;
    while (out.length < cap && (found = re.exec(text))) {
      const start = found.index;
      const end = start + found[0].length;
      // Empty matches (e.g. `x*`) would otherwise loop forever. Step a whole code point: with the `u` flag a
      // lastIndex inside a surrogate pair snaps back to the pair's start.
      if (end === start) {
        re.lastIndex = start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
        continue;
      }
      if (options.wholeWord && !wholeWord(text, start, end)) continue;
      out.push({ line, lineId: id, start, end });
    }
    return out;
  };
  if (!backward) {
    const matches: ConsoleMatch[] = [];
    for (let line = 0; line < lines.length; line++) {
      const found = inLine(line, limit + 1 - matches.length);
      if (matches.length + found.length > limit) {
        matches.push(...found.slice(0, limit - matches.length));
        return { matches, overflow: true, invalid: false };
      }
      matches.push(...found);
    }
    return { matches, overflow: false, invalid: false };
  }
  // Line by line from the end; a line's own matches still come in order, so keep its last ones.
  const chunks: ConsoleMatch[][] = [];
  let count = 0;
  for (let line = lines.length - 1; line >= 0; line--) {
    const found = inLine(line, Infinity);
    if (count + found.length > limit) {
      chunks.push(found.slice(found.length - (limit - count)));
      return { matches: chunks.reverse().flat(), overflow: true, invalid: false };
    }
    chunks.push(found);
    count += found.length;
  }
  return { matches: chunks.reverse().flat(), overflow: false, invalid: false };
}

/**
 * Like `findInLines` over output whose long lines are cut into several rows: `continues(row)` says
 * the next row carries on the same line. Rows are searched joined, and a match is reported on the
 * row where it starts, its `end` running past that row when it crosses a cut.
 */
export function findInCutLines<T extends { id: number; text: string }>(
  rows: readonly T[],
  continues: (row: T) => boolean,
  query: string,
  options: FindOptions,
  limit = MAX_MATCHES,
  backward = false,
): FindResult {
  const joined: { id: number; text: string }[] = [];
  const firstRow: number[] = [];
  rows.forEach((row, i) => {
    const prev = joined.length - 1;
    if (i > 0 && continues(rows[i - 1]!)) joined[prev] = { id: joined[prev]!.id, text: joined[prev]!.text + row.text };
    else {
      joined.push(row);
      firstRow.push(i);
    }
  });
  const res = findInLines(joined, query, options, limit, backward);
  const matches = res.matches.map((m) => {
    let row = firstRow[m.line]!;
    let offset = 0;
    while (continues(rows[row]!) && m.start >= offset + rows[row]!.text.length) offset += rows[row++]!.text.length;
    return { line: row, lineId: rows[row]!.id, start: m.start - offset, end: m.end - offset };
  });
  return { ...res, matches };
}

/**
 * `findInCutLines` kept up to date as a console's output streams in, collected around `anchor`.
 *
 * A new search (another query, options or anchor) collects from the line at `anchor` (the top of
 * the viewport) to the end, then, while under the cap, the matches nearest above it; the first
 * keystroke of a common letter thus finds the output in view instead of the first 2 000 matches at
 * the top of the buffer.
 *
 * Output only grows at the end: rows are appended, the last one changes, rows drop from the front.
 * The Run console's `ConsoleModel` changes one array in place; the Debug console's store copies it,
 * keeping every row object but the last. Either way a call searches again only from the line the
 * previous last row is on, unless the first row is another (trimmed or cleared output). One match
 * past the cap is kept, so overflow is known without searching the earlier rows again.
 */
export class AppendedFind<T extends { id: number; text: string }> {
  private last: {
    rows: readonly T[];
    first: T | undefined;
    length: number;
    query: string;
    options: FindOptions;
    anchor: number;
    matches: ConsoleMatch[];
    /** The matches above the anchor stop short of the top: the match past the cap is the first one. */
    aboveCut: boolean;
  } | null = null;

  constructor(private readonly continues: (row: T) => boolean) {}

  find(rows: readonly T[], query: string, options: FindOptions, anchor = 0): FindResult {
    const last = this.last;
    let matches: ConsoleMatch[] = [];
    let invalid = false;
    let aboveCut = false;
    let resumed = false;
    if (
      last &&
      last.first === rows[0] &&
      rows.length >= last.length &&
      // The rows before the last one are the same ones (a copied array keeps them).
      (last.length < 2 || rows[last.length - 2] === last.rows[last.length - 2]) &&
      last.query === query &&
      last.options === options &&
      last.anchor === anchor
    ) {
      let from = Math.max(0, last.length - 1);
      while (from > 0 && this.continues(rows[from - 1]!)) from--;
      matches = last.matches.filter((m) => m.line < from);
      if (matches.length <= MAX_MATCHES) invalid = this.collect(matches, rows, from, query, options);
      aboveCut = last.aboveCut;
      // Fewer matches than the cap now (a last line overwritten after `\r`), but some above were never kept.
      resumed = !(aboveCut && matches.length <= MAX_MATCHES);
    }
    if (!resumed) {
      matches = [];
      let from = Math.min(Math.max(anchor, 0), rows.length);
      while (from > 0 && this.continues(rows[from - 1]!)) from--;
      invalid = this.collect(matches, rows, from, query, options);
      aboveCut = false;
      if (!invalid && matches.length <= MAX_MATCHES && from > 0) {
        const above = findInCutLines(
          rows.slice(0, from),
          this.continues,
          query,
          options,
          MAX_MATCHES + 1 - matches.length,
          true,
        );
        matches = [...above.matches, ...matches];
        aboveCut = above.overflow || matches.length > MAX_MATCHES;
      }
    }
    this.last = { rows, first: rows[0], length: rows.length, query, options, anchor, matches, aboveCut };
    if (matches.length <= MAX_MATCHES) return { matches, overflow: false, invalid };
    return {
      matches: aboveCut ? matches.slice(1) : matches.slice(0, MAX_MATCHES),
      overflow: true,
      invalid: false,
    };
  }

  /** Appends the matches from row `from` on, up to one past the cap; returns whether the query is invalid. */
  private collect(matches: ConsoleMatch[], rows: readonly T[], from: number, query: string, options: FindOptions) {
    const res = findInCutLines(rows.slice(from), this.continues, query, options, MAX_MATCHES + 1 - matches.length);
    for (const m of res.matches) matches.push({ ...m, line: m.line + from });
    return res.invalid;
  }
}

/** Highlights per row for `findInCutLines` matches: a match across a cut is marked on each row it covers. */
export function marksByRow<T extends { text: string }>(
  matches: readonly ConsoleMatch[],
  activeIndex: number,
  rows: readonly T[],
  continues: (row: T) => boolean,
): Map<number, { start: number; end: number; current: boolean }[]> {
  const byRow = new Map<number, { start: number; end: number; current: boolean }[]>();
  const add = (row: number, mark: { start: number; end: number; current: boolean }) => {
    const marks = byRow.get(row);
    if (marks) marks.push(mark);
    else byRow.set(row, [mark]);
  };
  matches.forEach((match, i) => {
    const current = i === activeIndex;
    let { line, start, end } = match;
    while (rows[line] && continues(rows[line]!) && end > rows[line]!.text.length) {
      const len = rows[line]!.text.length;
      add(line, { start, end: len, current });
      start = 0;
      end -= len;
      line++;
    }
    add(line, { start, end, current });
  });
  return byRow;
}
