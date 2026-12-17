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

/** All matches of `query` in `lines`, in document order. */
export function findInLines(
  lines: readonly { id: number; text: string }[],
  query: string,
  options: FindOptions,
  limit = MAX_MATCHES,
): FindResult {
  if (!query) return { matches: [], overflow: false, invalid: false };
  const source = options.regex ? query : query.replace(REGEX_SPECIALS, "\\$&");
  let re: RegExp;
  try {
    re = new RegExp(source, options.caseSensitive ? "gu" : "giu");
  } catch {
    return { matches: [], overflow: false, invalid: true };
  }
  const matches: ConsoleMatch[] = [];
  for (let line = 0; line < lines.length; line++) {
    const { id, text } = lines[line]!;
    re.lastIndex = 0;
    let found: RegExpExecArray | null;
    while ((found = re.exec(text))) {
      const start = found.index;
      const end = start + found[0].length;
      // Empty matches (e.g. `x*`) would otherwise loop forever. Step a whole code point: with the `u` flag a
      // lastIndex inside a surrogate pair snaps back to the pair's start.
      if (end === start) {
        re.lastIndex = start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
        continue;
      }
      if (options.wholeWord && !wholeWord(text, start, end)) continue;
      if (matches.length >= limit) return { matches, overflow: true, invalid: false };
      matches.push({ line, lineId: id, start, end });
    }
  }
  return { matches, overflow: false, invalid: false };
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
  const res = findInLines(joined, query, options, limit);
  const matches = res.matches.map((m) => {
    let row = firstRow[m.line]!;
    let offset = 0;
    while (continues(rows[row]!) && m.start >= offset + rows[row]!.text.length) offset += rows[row++]!.text.length;
    return { line: row, lineId: rows[row]!.id, start: m.start - offset, end: m.end - offset };
  });
  return { ...res, matches };
}

/**
 * `findInCutLines` kept up to date as a console's output streams in. `ConsoleModel` only appends
 * rows, changes its last one and drops rows from the front, so a call searches again only from the
 * line the last row is on; anything else (trimmed or cleared output, a new query) searches all.
 * One match past the cap is kept, so overflow is known without searching the earlier rows again.
 */
export class AppendedFind<T extends { id: number; text: string }> {
  private last: {
    rows: readonly T[];
    first: T | undefined;
    length: number;
    query: string;
    options: FindOptions;
    matches: ConsoleMatch[];
  } | null = null;

  constructor(private readonly continues: (row: T) => boolean) {}

  find(rows: readonly T[], query: string, options: FindOptions): FindResult {
    const last = this.last;
    let matches: ConsoleMatch[] = [];
    let from = 0;
    let invalid = false;
    if (
      last &&
      last.rows === rows &&
      last.first === rows[0] &&
      rows.length >= last.length &&
      last.query === query &&
      last.options === options
    ) {
      from = Math.max(0, last.length - 1);
      while (from > 0 && this.continues(rows[from - 1]!)) from--;
      matches = last.matches.filter((m) => m.line < from);
    }
    if (matches.length <= MAX_MATCHES) {
      const res = findInCutLines(rows.slice(from), this.continues, query, options, MAX_MATCHES + 1 - matches.length);
      invalid = res.invalid;
      for (const m of res.matches) matches.push({ ...m, line: m.line + from });
    }
    this.last = { rows, first: rows[0], length: rows.length, query, options, matches };
    return matches.length > MAX_MATCHES
      ? { matches: matches.slice(0, MAX_MATCHES), overflow: true, invalid: false }
      : { matches, overflow: false, invalid };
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
