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

/**
 * Where the lines of `before` are in `after` (0-based), null for those that are gone or can't be told. A changed region
 * is compared by whole lines: removing `log1()` above `log2()` arrives as a deletion from inside the first line.
 */
export function carriedLines(before: Text, changes: ChangeDesc, after: Text): (line: number) => number | null {
  /** Line numbers (1-based, both ends included) of the changed regions. */
  const regions: { fromA: number; toA: number; fromB: number; toB: number; found?: (number | null)[] }[] = [];
  changes.iterChangedRanges((a, endA, b, endB) => {
    const [firstA, lastA] = [before.lineAt(a), before.lineAt(endA)];
    const [firstB, lastB] = [after.lineAt(b), after.lineAt(endB)];
    // A line that the change only borders on stays as it is.
    const head = a === firstA.to && b === firstB.to ? 1 : 0;
    const [fromA, fromB] = [firstA.number + head, firstB.number + head];
    const tail = endA === lastA.from && endB === lastB.from && lastA.number >= fromA && lastB.number >= fromB ? 1 : 0;
    const [toA, toB] = [lastA.number - tail, lastB.number - tail];
    const last = regions.at(-1);
    if (last && fromA <= last.toA + 1) Object.assign(last, { toA, toB });
    else regions.push({ fromA, toA, fromB, toB });
  });
  return (line) => {
    const number = line + 1;
    // The last region that starts at or before the line. By halves: one edit can change thousands of lines.
    let lo = 0;
    let hi = regions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (regions[mid]!.fromA <= number) lo = mid + 1;
      else hi = mid;
    }
    const region = regions[lo - 1];
    if (!region) return line;
    if (number > region.toA) return line + region.toB - region.toA;
    const { fromA, toA, fromB, toB } = region;
    region.found ??= matchLines(lineTexts(before, fromA, toA), lineTexts(after, fromB, toB));
    const at = region.found[number - fromA]!;
    return at === null ? null : fromB - 1 + at;
  };
}
