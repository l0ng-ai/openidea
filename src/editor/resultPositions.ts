/**
 * Results of a search follow their code while its file is edited, as bookmarks and breakpoints do.
 * The document model reports each change once, however many views show the file, and the positions of
 * that file's results are mapped through it in one pass.
 */
import type { ChangeDesc, Text } from "@codemirror/state";
import { create } from "zustand";
import { posToOffset } from "./lsp/positions";

/** 0-based line, UTF-16 columns. */
export interface ResultRange {
  line: number;
  col: number;
  endCol: number;
}

/** The results found in a file, at the ranges the search found. The list and its items keep their identity. */
type Results = readonly ResultRange[];

interface FileResults {
  /** The text the places are in. */
  doc: Text;
  readonly places: Place[];
}

interface Place {
  readonly file: FileResults;
  from: number;
  to: number;
  /** Where `from` goes when text is inserted at it: 1 after the text, -1 before it. */
  side: -1 | 1;
}

/** `[fromA, toA)` of the old text became `[fromB, toB)` of the new. */
interface Change {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

const sources: ((path: string) => readonly Results[])[] = [];
const byFile = new WeakMap<Results, FileResults>();
const byResult = new WeakMap<ResultRange, Place>();
const edits = new Map<string, number>();
/** `edits` as the rows show it. */
const useShownEdits = create<Record<string, number>>(() => ({}));
let announcing = false;

/** Moves the results that `source` has in an edited file with their code from now on. */
export function followEdits(source: (path: string) => readonly Results[]): void {
  sources.push(source);
}

/** Where a result is now. */
export function currentRange(result: ResultRange): ResultRange {
  const place = byResult.get(result);
  if (!place) return result;
  const line = place.file.doc.lineAt(place.from);
  return { line: line.number - 1, col: place.from - line.from, endCol: Math.min(place.to, line.to) - line.from };
}

/** Counts the edits that moved results in `path`: a preview's text from an earlier count is outdated. */
export const resultEdits = (path: string): number => edits.get(path) ?? 0;

/** The 1-based line a result in `path` is on now. It catches up a moment after an edit, so typing doesn't wait for it. */
export function ResultLine({ path, result }: { path: string; result: ResultRange }) {
  useShownEdits((s) => s[path]);
  return currentRange(result).line + 1;
}

/** The document open under `paths` changed from `before` to `after`. */
export function moveResults(paths: Iterable<string>, before: Text, changes: ChangeDesc, after: Text): void {
  if (changes.empty) return;
  for (const path of paths) {
    const files = sources.flatMap((source) => source(path));
    if (!files.length) continue;
    for (const file of files) move(placesOf(file, before), changes, after);
    edits.set(path, resultEdits(path) + 1);
    if (announcing) continue;
    announcing = true;
    setTimeout(() => {
      announcing = false;
      useShownEdits.setState(Object.fromEntries(edits));
    }, 200);
  }
}

/** The places of a file's results in `doc`, its text before an edit. */
function placesOf(results: Results, doc: Text): FileResults {
  const known = byFile.get(results);
  if (known?.doc === doc) return known;
  // The first edit, or the first since the file was opened again: the results are at the lines they had.
  const file: FileResults = { doc, places: [] };
  for (const result of results) {
    const { line, col, endCol } = currentRange(result);
    const from = posToOffset(doc, { line, col });
    const place: Place = { file, from, to: Math.max(from, posToOffset(doc, { line, col: endCol })), side: 1 };
    byResult.set(result, place);
    file.places.push(place);
  }
  byFile.set(results, file);
  return file;
}

function changeList(changes: ChangeDesc): Change[] {
  const list: Change[] = [];
  // `true`: adjacent changes apart, as `mapPos` sees them.
  changes.iterChangedRanges((fromA, toA, fromB, toB) => list.push({ fromA, toA, fromB, toB }), true);
  return list;
}

/** The index of the last change that starts at or before `pos`, or -1. */
function changeAt(changes: readonly Change[], pos: number): number {
  let lo = 0;
  let hi = changes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (changes[mid]!.fromA <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** `ChangeDesc.mapPos`, which walks all changes for each position: one edit can change every result. */
function mapOffset(changes: readonly Change[], pos: number, side: -1 | 1): number {
  let i = changeAt(changes, pos);
  // Text inserted at `pos` comes before a change that starts there.
  if (side < 0 && i > 0 && changes[i - 1]!.fromA === pos) i--;
  const c = changes[i];
  if (!c) return pos;
  if (pos > c.toA) return pos + c.toB - c.toA;
  if (c.fromA === c.toA) return side > 0 ? c.toB : c.fromB;
  return pos === c.fromA || (pos < c.toA && side < 0) ? c.fromB : c.toB;
}

function move(file: FileResults, changes: ChangeDesc, after: Text) {
  const { doc, places } = file;
  const list = changeList(changes);
  file.doc = after;
  for (const place of places) {
    const { from, to, side } = place;
    if (to < list[0]!.fromA) continue;
    const c = list[changeAt(list, from)];
    if (!c || from >= c.toA || to > c.toA) {
      place.from = mapOffset(list, from, side);
      place.to = Math.max(place.from, mapOffset(list, to, -1));
      continue;
    }
    // Deleted or replaced as a whole: the line, column and length it had, as far as the new text goes.
    const old = doc.lineAt(from);
    const down = old.number - doc.lineAt(c.fromA).number;
    const line = after.line(Math.min(after.lineAt(c.fromB).number + down, after.lineAt(c.toB).number));
    const end = Math.min(line.to, c.toB);
    const at = down ? line.from + from - old.from : c.fromB + from - c.fromA;
    place.from = Math.max(c.fromB, Math.min(at, end));
    place.to = Math.min(place.from + to - from, end);
    // Nothing is left of it. When the break before its line went too, as Delete Line does, the place is
    // now at the end of the line above, and its own line starts after text inserted there.
    if (place.from === place.to) place.side = old.from > c.fromA ? 1 : -1;
  }
}
