import { compareLineFragments, compareLinesInner, type LineFragment } from "@/editor/comparison";
import { DiffTooBigError } from "@/editor/comparison/lcs";
import { stripSpaces } from "@/editor/comparison/text";

export interface Span {
  from: number;
  to: number;
}

/** The word changes of one hunk, as offsets into its old and current texts. */
export interface HunkWords {
  old: Span[];
  new: Span[];
  /** Offsets in the current text where words were only removed. */
  gaps: number[];
  /** Lines (from 0) whose words were compared: they get a lighter background. */
  oldLines: Set<number>;
  newLines: Set<number>;
}

/** The longest line block compared by words, as for the editor's long lines. */
const MAX_BLOCK = 10_000;
/** A block changed more than this on both sides reads as rewritten: words would only paint it solid. */
const REWRITTEN = 0.7;
const MAX_CACHED = 500;

const cache = new Map<string, HunkWords>();

export function hunkWords(oldText: string, newText: string): HunkWords {
  const key = `${oldText.length}:${oldText}${newText}`;
  let words = cache.get(key);
  if (!words) {
    if (cache.size >= MAX_CACHED) cache.clear();
    try {
      words = compute(oldText, newText);
    } catch (error) {
      if (!(error instanceof DiffTooBigError)) throw error;
      // The hunk keeps its line backgrounds.
      words = empty();
    }
    cache.set(key, words);
  }
  return words;
}

const paired = (f: LineFragment) => f.startLine1 !== f.endLine1 && f.startLine2 !== f.endLine2;

function lineAt(text: string, offset: number) {
  let line = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

const empty = (): HunkWords => ({ old: [], new: [], gaps: [], oldLines: new Set(), newLines: new Set() });

function compute(oldText: string, newText: string): HunkWords {
  const out = empty();
  // Lines first: the size limit has to apply before any block is compared by words.
  for (const outer of compareLineFragments(oldText, newText, "default")) {
    const old = oldText.slice(outer.startOffset1, outer.endOffset1);
    const current = newText.slice(outer.startOffset2, outer.endOffset2);
    if (!paired(outer) || old.length > MAX_BLOCK || current.length > MAX_BLOCK) continue;
    for (const block of compareLinesInner(old, current, "default")) {
      const { inner } = block;
      if (!inner || !paired(block)) continue;
      const share = (text: string, ranges: string[]) =>
        stripSpaces(ranges.join("")).length / (stripSpaces(text).length || 1);
      const a = old.slice(block.startOffset1, block.endOffset1);
      const b = current.slice(block.startOffset2, block.endOffset2);
      if (
        share(
          a,
          inner.map((r) => a.slice(r.start1, r.end1)),
        ) > REWRITTEN &&
        share(
          b,
          inner.map((r) => b.slice(r.start2, r.end2)),
        ) > REWRITTEN
      )
        continue;
      const from1 = outer.startOffset1 + block.startOffset1;
      const from2 = outer.startOffset2 + block.startOffset2;
      for (const r of inner) {
        if (r.start1 < r.end1) out.old.push({ from: from1 + r.start1, to: from1 + r.end1 });
        if (r.start2 < r.end2) out.new.push({ from: from2 + r.start2, to: from2 + r.end2 });
        else out.gaps.push(from2 + r.start2);
      }
      const first1 = lineAt(oldText, from1);
      const first2 = lineAt(newText, from2);
      for (let n = 0; n < block.endLine1 - block.startLine1; n++) out.oldLines.add(first1 + n);
      for (let n = 0; n < block.endLine2 - block.startLine2; n++) out.newLines.add(first2 + n);
    }
  }
  return out;
}
