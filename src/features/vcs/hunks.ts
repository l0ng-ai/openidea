/**
 * Line hunk helpers (pure). Hunk conventions follow `ide-vcs`: 0-based lines;
 * a hunk covers current lines `[start, start + lines)`; deletions have
 * `lines == 0` and `start` = the line now following the removed block (equal
 * to the line count when removed at the end); `oldText` is the original text
 * of the hunk including line terminators.
 */
import type { LineHunk } from "@/bindings";

/** Offsets where each line starts, plus `text.length` as a sentinel line start. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] !== text.length) starts.push(text.length);
  return starts;
}

function startOfLine(starts: readonly number[], line: number): number {
  return starts[Math.min(line, starts.length - 1)]!;
}

/**
 * The edit that restores the hunk's original text (IDEA "Rollback Lines"). Callers handling
 * many hunks of one text pass its `lineStarts` once instead of rescanning the text per hunk.
 */
export function rollbackEdit(
  text: string,
  hunk: Pick<LineHunk, "start" | "lines" | "oldText">,
  starts: readonly number[] = lineStarts(text),
): { from: number; to: number; insert: string } {
  const from = startOfLine(starts, hunk.start);
  const to = hunk.lines === 0 ? from : startOfLine(starts, hunk.start + hunk.lines);
  // Hunks are computed over terminator-inclusive lines, so a plain replacement restores
  // the original exactly (including a missing / present final newline).
  const insert = hunk.oldText;
  return { from, to, insert };
}

/** Applies `rollbackEdit` (for tests and previews). */
export function applyRollback(text: string, hunk: Pick<LineHunk, "start" | "lines" | "oldText">): string {
  const { from, to, insert } = rollbackEdit(text, hunk);
  return text.slice(0, from) + insert + text.slice(to);
}

/** The hunk whose marker is on `line` (deletions mark the following line). */
export function hunkAtLine<H extends Pick<LineHunk, "start" | "lines">>(
  hunks: readonly H[],
  line: number,
  lineCount = Infinity,
): H | undefined {
  return hunks.find((h) => {
    if (h.lines === 0) {
      const marker = Math.min(h.start, Math.max(0, lineCount - 1));
      return marker === line;
    }
    return line >= h.start && line < h.start + h.lines;
  });
}

/** Next hunk starting after `line` (wraps around). */
export function nextHunk<H extends Pick<LineHunk, "start" | "lines">>(
  hunks: readonly H[],
  line: number,
): H | undefined {
  if (!hunks.length) return undefined;
  return hunks.find((h) => h.start > line) ?? hunks[0];
}

/** Previous hunk ending before `line` (wraps around). */
export function prevHunk<H extends Pick<LineHunk, "start" | "lines">>(
  hunks: readonly H[],
  line: number,
): H | undefined {
  if (!hunks.length) return undefined;
  for (let i = hunks.length - 1; i >= 0; i--) {
    const h = hunks[i]!;
    if (h.start + Math.max(h.lines, 1) - 1 < line) return h;
  }
  return hunks[hunks.length - 1];
}

/** Current text of the hunk's lines (for the popup's "new" side); `starts` as in `rollbackEdit`. */
export function currentHunkText(
  text: string,
  hunk: Pick<LineHunk, "start" | "lines">,
  starts: readonly number[] = lineStarts(text),
): string {
  if (hunk.lines === 0) return "";
  return text.slice(startOfLine(starts, hunk.start), startOfLine(starts, hunk.start + hunk.lines));
}

/**
 * Backend hunk indices overlapping a diff chunk given as 0-based line ranges
 * `[fromA, toA)` (old side) and `[fromB, toB)` (new side).
 */
export function hunksOverlapping(
  hunks: readonly Pick<LineHunk, "start" | "lines" | "oldStart" | "oldLines">[],
  chunk: { fromA: number; toA: number; fromB: number; toB: number },
): number[] {
  const overlaps = (s1: number, e1: number, s2: number, e2: number) => {
    if (s1 === e1 && s2 === e2) return s1 === s2;
    if (s1 === e1) return s2 <= s1 && s1 <= e2;
    if (s2 === e2) return s1 <= s2 && s2 <= e1;
    return s1 < e2 && s2 < e1;
  };
  const out: number[] = [];
  hunks.forEach((h, i) => {
    const b = overlaps(h.start, h.start + h.lines, chunk.fromB, chunk.toB);
    const a = overlaps(h.oldStart, h.oldStart + h.oldLines, chunk.fromA, chunk.toA);
    if (a || b) out.push(i);
  });
  return out;
}

function hunkHash(text: string) {
  let x = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) x = Math.imul(x ^ text.charCodeAt(i), 0x01000193);
  return `${(x >>> 0).toString(36)}:${text.length}`;
}

/** Hash of a changed block's old text with the unchanged line on either side, which tells insertions apart. */
function hunkContext(text: string, starts: readonly number[], start: number, lines: number, oldText: string) {
  const line = (n: number) =>
    n < 0 ? "" : text.slice(startOfLine(starts, n), startOfLine(starts, n + 1)).replace(/\n$/, "");
  return hunkHash([line(start - 1), oldText, line(start + lines)].join("\u0000"));
}

/**
 * Identity of a changed block, as `line:lines:context|content`. The HEAD range with its context
 * survives edits to the block itself. The content (old and new text, and how often the same block
 * occurs before it) tells whether an excluded line selection still fits, and is the whole key of
 * selections saved by older versions.
 */
export function hunkKeys(text: string, hunks: readonly LineHunk[]): string[] {
  const seen = new Map<string, number>();
  const starts = lineStarts(text);
  return hunks.map((h) => {
    const base = hunkHash(`${h.oldText}\u0000${currentHunkText(text, h, starts)}`);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const context = hunkContext(text, starts, h.start, h.lines, h.oldText);
    return `${h.oldStart}:${h.oldLines}:${context}|${base}:${n}`;
  });
}

/**
 * The saved exclusions under the keys the blocks have now. A whole block is followed across edits,
 * and across commits that only move it; an excluded line selection needs the same content.
 * Unmatched keys are kept, so a stale selection stops the commit.
 */
export function resolveHunkExclusions<T>(
  keys: readonly string[],
  excluded: Set<string> | undefined,
  lines: Map<string, T> | undefined,
) {
  if (!excluded?.size && !lines?.size) return { excluded, lines };
  const blocks = new Map<string, string>();
  const contents = new Map<string, string>();
  const moved = new Map<string, string | null>();
  const unplaced = (block: string) => block.slice(block.indexOf(":") + 1);
  for (const key of keys) {
    const [block, content] = key.split("|") as [string, string];
    blocks.set(block, key);
    contents.set(content, key);
    moved.set(unplaced(block), moved.has(unplaced(block)) ? null : key);
  }
  const current = (key: string) => {
    const [block, content] = key.split("|") as [string, string | undefined];
    if (content === undefined) return contents.get(key) ?? key;
    return blocks.get(block) ?? moved.get(unplaced(block)) ?? key;
  };
  const currentLines = (key: string) => {
    const match = current(key);
    return match.split("|")[1] === (key.split("|")[1] ?? key) ? match : key;
  };
  return {
    excluded: excluded && new Set([...excluded].map(current)),
    lines: lines && new Map([...lines].map(([key, value]) => [currentLines(key), value])),
  };
}

/** Whether the block of `key` was changed back to the text of `head`, so there is nothing left to exclude. */
export function hunkReverted(key: string, head: string, hunks: readonly LineHunk[]): boolean {
  const place = /^(\d+):(\d+):([^|]+)\|/.exec(key);
  if (!place) return false;
  const start = Number(place[1]);
  const lines = Number(place[2]);
  if (hunks.some((h) => h.oldStart <= start + lines && h.oldStart + h.oldLines >= start)) return false;
  const starts = lineStarts(head);
  const oldText = currentHunkText(head, { start, lines }, starts);
  return hunkContext(head, starts, start, lines, oldText) === place[3];
}
