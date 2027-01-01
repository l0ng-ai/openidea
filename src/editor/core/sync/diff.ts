import { diff } from "@codemirror/merge";
import type { ChangeDesc, Text } from "@codemirror/state";
import type { TextChange } from "@/platform/ipc";

/**
 * The changes turning `a` into `b`, one per changed region; empty when equal. Used for resyncs:
 * a single change spanning two distant edits would drag the caret and view to the first one.
 * The timeout keeps a huge file from stalling the UI; past it the regions only get coarser.
 */
export function minimalChanges(a: string, b: string): TextChange[] {
  return diff(a, b, { timeout: 50 }).map((c) => ({ from: c.fromA, to: c.toA, insert: b.slice(c.fromB, c.toB) }));
}

/** Lines are compared as one code unit each, below the surrogates. */
const MAX_DISTINCT_LINES = 0xd800;

const lineTexts = (doc: Text, from: number, to: number) => (from > to ? [] : [...doc.iterLines(from, to + 1)]);

/** What is left between the lines that `a` and `b` start and end with. */
function between(a: readonly string[], b: readonly string[]) {
  const max = Math.min(a.length, b.length);
  let head = 0;
  while (head < max && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < max - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  return { fromA: head, toA: a.length - tail, fromB: head, toB: b.length - tail };
}

/** Where the lines `a` of a changed region are in the lines `b` it became, null for those that are gone. */
function matchLines(a: readonly string[], b: readonly string[]): (number | null)[] {
  const ids = new Map<string, number>();
  const id = (text: string) => ids.get(text) ?? (ids.set(text, ids.size), ids.size - 1);
  const encode = (lines: readonly string[]) => lines.map((text) => String.fromCharCode(id(text))).join("");
  const [idsA, idsB] = [encode(a), encode(b)];
  const gaps = ids.size > MAX_DISTINCT_LINES ? [between(a, b)] : diff(idsA, idsB, { scanLimit: 500 });
  const found: (number | null)[] = [];
  let shift = 0;
  const code = (lines: readonly string[], from: number, to: number) =>
    lines.slice(from, to).flatMap((text, i) => (text.trim() ? [from + i] : []));
  for (const { fromA, toA, fromB, toB } of gaps) {
    while (found.length < fromA) found.push(found.length + shift);
    while (found.length < toA) found.push(null);
    shift = toB - toA;
    // As many lines as before, all with another text (else the comparison gave up): rewritten in place.
    const [olds, news] = [code(a, fromA, toA), code(b, fromB, toB)];
    const texts = new Set(news.map((line) => b[line]!));
    if (olds.length === news.length && !olds.some((line) => texts.has(a[line]!)))
      for (const [i, line] of olds.entries()) found[line] = news[i]!;
  }
  while (found.length < a.length) found.push(found.length + shift);
  return found;
}

/** Lines `[fromA, toA)` (0-based) became the lines `[fromB, toB)`. */
export interface ChangedLines {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

/** The lines that `changes` touched. `splits`: only where line breaks changed, as typing within a line leaves it that line. */
export function changedLines(before: Text, changes: ChangeDesc, after: Text, splits = false): ChangedLines[] {
  const regions: ChangedLines[] = [];
  changes.iterChangedRanges((a, endA, b, endB) => {
    const [firstA, lastA] = [before.lineAt(a), before.lineAt(endA)];
    const [firstB, lastB] = [after.lineAt(b), after.lineAt(endB)];
    if (splits && firstA.number === lastA.number && firstB.number === lastB.number) return;
    // A line that the change only borders on stays as it is.
    const head = a === firstA.to && b === firstB.to ? 1 : 0;
    const [fromA, fromB] = [firstA.number - 1 + head, firstB.number - 1 + head];
    const tail = endA === lastA.from && endB === lastB.from && lastA.number > fromA && lastB.number > fromB ? 1 : 0;
    const [toA, toB] = [lastA.number - tail, lastB.number - tail];
    const last = regions.at(-1);
    if (last && fromA <= last.toA) Object.assign(last, { toA, toB });
    else regions.push({ fromA, toA, fromB, toB });
  });
  return regions;
}

/** Where the lines of `before` are after `regions` changed, in the text `after` gives. A region is compared once asked for. */
export function linesAfter(before: Text, regions: readonly ChangedLines[], after: () => Text) {
  const compared = new Map<ChangedLines, { found: (number | null)[]; texts: Set<string> }>();
  /** The last region that starts at or before the line. By halves: one edit can change thousands of lines. */
  const regionAt = (line: number, side: "fromA" | "fromB") => {
    let lo = 0;
    let hi = regions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (regions[mid]![side] <= line) lo = mid + 1;
      else hi = mid;
    }
    return regions[lo - 1];
  };
  return {
    /** Null for a line that is gone or can't be told. */
    at(line: number): number | null {
      const region = regionAt(line, "fromA");
      if (!region) return line;
      const { fromA, toA, fromB, toB } = region;
      if (line >= toA) return line + toB - toA;
      let known = compared.get(region);
      if (!known) {
        const olds = lineTexts(before, fromA + 1, toA);
        known = { found: matchLines(olds, lineTexts(after(), fromB + 1, toB)), texts: new Set(olds) };
        compared.set(region, known);
      }
      const at = known.found[line - fromA]!;
      return at === null ? null : fromB + at;
    },
    /**
     * Line `line` of the text after reads `now`, not `was`. Its region is compared again if that can matter to
     * `matchLines`, which only tells whether a line is blank and which of the old ones it equals.
     */
    edited(line: number, was: string, now: string) {
      const region = regionAt(line, "fromB");
      const known = region && line < region.toB && compared.get(region);
      if (known && (!was.trim() || !now.trim() || known.texts.has(was) || known.texts.has(now)))
        compared.delete(region);
    },
  };
}

/**
 * Where the lines of `before` are in `after` (0-based), null for those that are gone or can't be told. A changed region
 * is compared by whole lines: removing `log1()` above `log2()` arrives as a deletion from inside the first line.
 */
export function carriedLines(before: Text, changes: ChangeDesc, after: Text): (line: number) => number | null {
  return linesAfter(before, changedLines(before, changes, after), () => after).at;
}
