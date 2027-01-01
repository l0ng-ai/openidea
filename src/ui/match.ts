import { layoutAlternative } from "@/platform/keyboardLayout";

/**
 * Lightweight matcher for speed search and local filtering. Prefers a
 * contiguous substring, then word/camel-hump starts, then a plain
 * subsequence. Returns matched UTF-16 indices or null.
 */

export interface FuzzyHit {
  indices: number[];
  /** Matched through the Latin letters on the same physical keys, not the query as typed. */
  layout: boolean;
}

/** Fuzzy match that also reports layout matches; typed matches win when both exist. */
export function fuzzyMatchHit(text: string, query: string): FuzzyHit | null {
  if (!query) return { indices: [], layout: false };
  const direct = fuzzyLowered(text, lower(query));
  if (direct) return { indices: direct, layout: false };
  const alternate = layoutAlternative(query);
  if (!alternate) return null;
  const hit = fuzzyLowered(text, lower(alternate));
  return hit ? { indices: hit, layout: true } : null;
}

export function fuzzyMatch(text: string, query: string): number[] | null {
  return fuzzyMatchHit(text, query)?.indices ?? null;
}

/** Only the query as typed, without the keyboard-layout fallback. */
export function createExactFuzzyMatcher(query: string): (text: string) => number[] | null {
  if (!query) return () => [];
  const q = lower(query);
  return (text) => fuzzyLowered(text, q);
}

/**
 * A query prepared once for matching many texts: its normalised form is
 * computed once instead of once per candidate.
 */
export function createFuzzyMatcher(query: string): (text: string) => number[] | null {
  if (!query) return () => [];
  const typed = createExactFuzzyMatcher(query);
  const alternate = layoutAlternative(query);
  const layout = alternate ? createExactFuzzyMatcher(alternate) : null;
  return (text) => typed(text) ?? layout?.(text) ?? null;
}

function fuzzyLowered(text: string, q: string): number[] | null {
  const t = lower(text);
  const at = t.indexOf(q);
  if (at >= 0) return range(at, q.length);
  return humpMatch(text, t, q) ?? subsequence(t, q);
}

function range(start: number, length: number): number[] {
  const out = new Array<number>(length);
  for (let i = 0; i < length; i++) out[i] = start + i;
  return out;
}

/** Like `fuzzyMatch` without the loose subsequence fallback: substring or word / camel-hump starts only. */
export function wordMatch(text: string, query: string): number[] | null {
  if (!query) return [];
  const q = lower(query);
  const t = lower(text);
  const at = t.indexOf(q);
  if (at >= 0) return range(at, q.length);
  return humpMatch(text, t, q);
}

/** Lower-cases without changing the length, so its indices address `text`: "İ" is the only letter that grows ("i̇"). */
function lower(text: string): string {
  return text.replaceAll("İ", "I").toLowerCase();
}

const WORD_SEPARATOR = /[\s_\-./\\:]/;

function isWordStart(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1]!;
  const c = text[i]!;
  if (WORD_SEPARATOR.test(prev)) return true;
  return c !== c.toLowerCase() && prev === prev.toLowerCase();
}

/** `t` is `lower(text)` (same length): the scan and its indices stay in `text`'s coordinates. */
function humpMatch(text: string, t: string, q: string): number[] | null {
  let out: number[] | null = null;
  let qi = 0;
  for (let i = 0; qi < q.length && i < t.length; i++) {
    if (t[i] !== q[qi]) continue;
    const consecutive = qi > 0 && out !== null && out[out.length - 1] === i - 1;
    if (qi === 0 ? isWordStart(text, i) || i === 0 : consecutive || isWordStart(text, i)) {
      (out ??= []).push(i);
      qi++;
    }
  }
  return qi === q.length ? out : null;
}

function subsequence(t: string, q: string): number[] | null {
  let out: number[] | null = null;
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      (out ??= []).push(i);
      qi++;
    }
  }
  return qi === q.length ? out : null;
}

/** Groups sorted indices into `[start, end)` runs. */
export function indexRuns(indices: readonly number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const i of indices) {
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  }
  return runs;
}
