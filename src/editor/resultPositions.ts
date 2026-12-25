/**
 * Results of a search follow their code while its file is edited, as bookmarks and breakpoints do.
 * The document model reports each change once, however many views show the file, and the positions of
 * that file's results are mapped through it in one pass.
 */
import { ChangeSet, type ChangeDesc, type Text } from "@codemirror/state";
import { create } from "zustand";
import type { ReactNode } from "react";
import type { FileMatches, Pos, Range } from "@/platform/ipc";
import { changedLines, linesAfter, type ChangedLines } from "./core/sync/diff";
import { posToOffset } from "./lsp/positions";

/** 0-based line, UTF-16 columns. */
export interface ResultRange {
  line: number;
  col: number;
  endCol: number;
}

/** The results found in a file, at the ranges the search found. The list and its items keep their identity. */
type Results = readonly ResultRange[];

/** The backend document a search read, and its version then. */
type ReadFrom = NonNullable<FileMatches["doc"]>;

/** A text that results were first followed in, shared by all of them: a hierarchy has a list for each level. */
interface FollowedText {
  readonly base: Text;
  /** The text now. */
  doc: Text;
  /** What happened to the lines of `base`, counted in lines. Typing within a line changes nothing here. */
  changed: ChangeDesc | null;
  /** Where the lines of `base` are in `doc`, once asked for. */
  carried?: ReturnType<typeof linesAfter>;
}

interface FileResults {
  readonly text: FollowedText;
  readonly places: Place[];
}

interface Place {
  readonly text: FollowedText;
  /** The range in `text.base`. */
  readonly was: ResultRange;
  /** Where it was when the file was closed and opened again, if it was followed before. */
  readonly earlier?: Place;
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
const readFrom = new WeakMap<Results, ReadFrom>();
/** Results of a text that had changed before they arrived: they keep the lines the search reported. */
const outdated = new WeakSet<Results | ResultRange>();
const byRange = new WeakMap<Range, ResultRange>();
/** What the edits of a file can have moved: what follows `from`, and on these lines what follows the column. */
interface Edited {
  readonly lines: Map<number, number>;
  from: Pos;
}
/** What was edited during each request in `watchEdits`, by file. */
const watches = new Set<Map<string, Edited>>();
const edits = new Map<string, number>();
/** `edits` as the rows show it. */
const useShownEdits = create<Record<string, number>>(() => ({}));
let announcing = false;

/** Moves the results that `source` has in an edited file with their code from now on. */
export function followEdits(source: (path: string) => readonly Results[]): void {
  sources.push(source);
}

/** The version of the text `results` were found in: edits made since it was read are not theirs to follow. */
export function setReadFrom(results: Results, doc: ReadFrom): void {
  readFrom.set(results, doc);
}

/** The result at the start of `range`: always the same one for a range object, which copies of a problem or symbol share. */
export function resultAt(range: Range): ResultRange {
  let result = byRange.get(range);
  if (!result) {
    const { start, end } = range;
    result = { ...start, endCol: end.line === start.line ? end.col : start.col };
    byRange.set(range, result);
  }
  return result;
}

/** Leaves results at the lines they were reported at: they can be from the text before an edit made already. */
export function keepReported(results: Results): void {
  for (const result of results) outdated.add(result);
}

/**
 * For a request whose answer doesn't name the version it read (`setReadFrom`), from before it is sent. What was edited
 * or moved meanwhile can be from before or after the edit (`touched`): `arrived` keeps such results of the answer, given
 * one or more that belong together, at the lines reported.
 */
export function watchEdits() {
  const files = new Map<string, Edited>();
  watches.add(files);
  const touched = (path: string, { line, endCol }: ResultRange) => {
    const edited = files.get(path);
    if (!edited) return false;
    const { lines, from } = edited;
    return line > from.line || (line === from.line && endCol > from.col) || endCol > (lines.get(line) ?? Infinity);
  };
  return {
    touched,
    arrived: (path: string, results: Results) => {
      if (results.some((result) => touched(path, result))) keepReported(results);
    },
    done: () => void watches.delete(files),
  };
}

function watchEdit(path: string, before: Text, changes: ChangeDesc, after: Text) {
  for (const files of watches) {
    let edited = files.get(path);
    if (!edited) files.set(path, (edited = { lines: new Map(), from: { line: Infinity, col: 0 } }));
    const { lines, from } = edited;
    for (const { fromA, toA, fromB, toB } of changeList(changes)) {
      const first = before.lineAt(fromA);
      const line = first.number - 1;
      const col = fromA - first.from;
      const last = before.lineAt(toA).number - 1;
      if (last - line !== after.lineAt(toB).number - after.lineAt(fromB).number) {
        if (line < from.line || (line === from.line && col < from.col)) edited.from = { line, col };
        break;
      }
      for (let l = line; l <= last; l++) lines.set(l, Math.min(lines.get(l) ?? Infinity, l === line ? col : 0));
    }
  }
}

/** Where the line `down` lines below a result's is now; null when it is gone. */
function lineOf({ text, was, earlier }: Place, down = 0): number | null {
  const line = earlier ? lineOf(earlier, down) : was.line + down;
  // A line past the end of the text, which then is another one than the search read.
  if (line === null || !text.changed || line >= text.base.lines) return line;
  if (!text.carried) {
    const regions: ChangedLines[] = [];
    text.changed.iterChangedRanges((fromA, toA, fromB, toB) => regions.push({ fromA, toA, fromB, toB }));
    text.carried = linesAfter(text.base, regions, () => text.doc);
  }
  return text.carried.at(line);
}

/** The line that the line of a result is now, however it reads; null when it is gone. */
export function currentLine(result: ResultRange): number | null {
  const place = byResult.get(result);
  return place ? lineOf(place) : result.line;
}

/** The line that the one `down` lines below a result's was then is now; null when it is gone. */
export function currentLineBelow(result: ResultRange, down: number): number | null {
  const place = byResult.get(result);
  return place ? lineOf(place, down) : result.line + down;
}

/** Where a result is now. */
export function currentRange(result: ResultRange): ResultRange {
  const place = byResult.get(result);
  if (!place) return result;
  const { text, was, from, to } = place;
  const line = text.doc.lineAt(from);
  const at = was.line < text.base.lines ? lineOf(place) : null;
  if (at !== null) {
    const { text: now, length } = text.doc.line(at + 1);
    // Also after the line was taken out and put back, which moves the place to the end of what was put back.
    if (now === text.base.line(was.line + 1).text) return { ...was, line: at };
    if (at !== line.number - 1)
      return { line: at, col: Math.min(was.col, length), endCol: Math.min(was.endCol, length) };
  }
  return { line: line.number - 1, col: from - line.from, endCol: Math.min(to, line.to) - line.from };
}

/** Counts the edits that moved results in `path`: a preview's text from an earlier count is outdated. */
export const resultEdits = (path: string): number => edits.get(path) ?? 0;

/** `resultEdits` for a view: it catches up a moment after an edit, so typing doesn't wait for it. */
export const useResultEdits = (path: string): number => useShownEdits((s) => s[path]) ?? 0;

/** `currentRange` of a result in `path` for a view, as `useResultEdits`. */
export function useCurrentRange(path: string, result: ResultRange): ResultRange {
  useResultEdits(path);
  return currentRange(result);
}

/** The 1-based line a result in `path` is on now. */
export function ResultLine({ path, result }: { path: string; result: ResultRange }) {
  return useCurrentRange(path, result).line + 1;
}

/** Renders `children` with where a result in `path` is now. */
export function AtResult(props: { path: string; result: ResultRange; children: (at: ResultRange) => ReactNode }) {
  return props.children(useCurrentRange(props.path, props.result));
}

/**
 * The document open under `paths` changed from `before`, its backend text at `read` (null: with edits it had not sent), to
 * `after`. `reloaded`: not by an edit, so a line that reads otherwise can be another one.
 */
export function moveResults(
  paths: Iterable<string>,
  before: Text,
  changes: ChangeSet,
  after: Text,
  read: { id: number; version: number | null },
  reloaded = false,
): void {
  if (changes.empty) return;
  let list: Change[] | undefined;
  let changed: ChangeDesc | null = null;
  for (const path of paths) {
    watchEdit(path, before, changes, after);
    const files = sources.flatMap((source) => source(path)).filter((file) => follows(file, read));
    if (!files.length) continue;
    if (!list) {
      list = changeList(changes);
      if (reloaded || changesLineBreaks(before, changes, after))
        changed = changedLineCounts(changedLines(before, changes, after, !reloaded), before);
    }
    const start: FollowedText = { base: before, doc: before, changed: null };
    const placed = files.map((file) => placesOf(file, start));
    for (const { places } of placed) move(places, before, list, after);
    for (const text of new Set(placed.map((file) => file.text))) {
      text.doc = after;
      if (changed) {
        text.changed = text.changed?.composeDesc(changed) ?? changed;
        text.carried = undefined;
      } else if (text.carried) {
        for (const { fromA, fromB } of list) {
          const { number, text: was } = before.lineAt(fromA);
          text.carried.edited(number - 1, was, after.lineAt(fromB).text);
        }
      }
    }
    edits.set(path, resultEdits(path) + 1);
    if (announcing) continue;
    announcing = true;
    setTimeout(() => {
      announcing = false;
      useShownEdits.setState(Object.fromEntries(edits));
    }, 200);
  }
}

/** Without a look at the lines: one edit can change thousands of them. */
function changesLineBreaks(before: Text, changes: ChangeSet, after: Text): boolean {
  let added = before.lines !== after.lines;
  if (!added) changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => (added ||= inserted.lines > 1));
  // As many lines as before and no line break added: none was removed either.
  return added;
}

/** `regions` of `before` as a change counted in lines; null when there are none. */
function changedLineCounts(regions: readonly ChangedLines[], before: Text): ChangeDesc | null {
  if (!regions.length) return null;
  const changes = regions.map(({ fromA, toA, fromB, toB }) => ({
    from: fromA,
    to: toA,
    insert: "x".repeat(toB - fromB),
  }));
  return ChangeSet.of(changes, before.lines).desc;
}

/** Whether an edit made to the text at `read` moves `results`. */
function follows(results: Results, read: { id: number; version: number | null }): boolean {
  if (outdated.has(results)) return false;
  const found = readFrom.get(results);
  if (!found || found.id !== read.id || byFile.has(results)) return true;
  if (found.version === read.version) return true;
  // Found in the text after a change of the backend's that arrives only now: it is already in the positions.
  if (read.version === null || found.version < read.version) outdated.add(results);
  return false;
}

/** The places of a file's results in the text before an edit, `start` when they were not followed in it so far. */
function placesOf(results: Results, start: FollowedText): FileResults {
  const { doc } = start;
  const known = byFile.get(results);
  if (known?.text.doc === doc) return known;
  // The first edit, or the first since the file was opened again: the results are at the lines they had.
  const file: FileResults = { text: start, places: [] };
  // A copy where the results are in another list too: this one goes on from where they are now.
  const now = new Map<FollowedText, FollowedText>();
  const still = (place: Place | undefined) => {
    if (place?.text.doc !== doc) return place;
    if (!now.has(place.text)) now.set(place.text, { ...place.text, carried: undefined });
    return { ...place, text: now.get(place.text)! };
  };
  for (const result of results) {
    if (outdated.has(result)) continue;
    const was = currentRange(result);
    const { line, col, endCol } = was;
    const from = posToOffset(doc, { line, col });
    const to = Math.max(from, posToOffset(doc, { line, col: endCol }));
    const place: Place = { text: start, was, earlier: still(byResult.get(result)), from, to, side: 1 };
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

function move(places: readonly Place[], doc: Text, list: readonly Change[], after: Text) {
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
