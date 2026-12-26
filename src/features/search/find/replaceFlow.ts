/**
 * Replace in Files (⇧⌘R), IDEA's flow: the usages found by the search can be
 * replaced one by one (Replace / Skip), per file, all at once (after a
 * confirmation) or excluded first (⌫ in the Find window). Replacement runs in
 * the backend off the command thread, cancellable, one undoable step per file.
 */
import { Channel } from "@tauri-apps/api/core";
import { editorsFor, isLibraryPath, whenAllSynced, whenSynced } from "@/editor/api";
import { isArchiveEntryPath, isArchiveFilePath } from "@/platform/paths";
import { comparePos } from "@/editor/lsp/positions";
import { currentLine, currentRange, type ResultRange } from "@/editor/resultPositions";
import { tx, txTemplate } from "@/platform/i18n";
import {
  call,
  commands,
  nextRequestId,
  type FileMatches,
  type LineMatch,
  type Pos,
  type ReplaceEvent,
  type ReplacePreview,
  type ReplaceSummary,
  type ReplaceTarget,
  type RequestId,
  type SearchQuery,
  type TextEdit,
} from "@/platform/ipc";
import { placesOf } from "./session";

/** One usage (match) of the search. */
export interface Usage {
  path: string;
  line: number;
  col: number;
}

export const usageKey = (u: Usage) => `${u.path}:${u.line}:${u.col}`;

/** A group of usages handled together (a result row = one line, a file, a directory). */
export interface UsageGroup {
  key: string;
  path: string;
  starts: ReadonlyArray<{ line: number; col: number }>;
  library?: boolean;
}

/** Usages excluded by the user (⌫) or already replaced in this session. */
export interface ReplaceMarks {
  excluded: ReadonlySet<string>;
  done: ReadonlySet<string>;
}

export const NO_MARKS: ReplaceMarks = { excluded: new Set(), done: new Set() };

function usageFromKey(key: string): Usage {
  // The path can contain colons, for example a Windows drive letter.
  const col = key.lastIndexOf(":");
  const line = key.lastIndexOf(":", col - 1);
  return { path: key.slice(0, line), line: Number(key.slice(line + 1, col)), col: Number(key.slice(col + 1)) };
}

const readOnlyLibrary = (path: string) => isArchiveEntryPath(path) || isArchiveFilePath(path) || isLibraryPath(path);

function usagesOf(groups: readonly UsageGroup[]): Usage[] {
  return groups.flatMap((g) => g.starts.map((s) => ({ path: g.path, line: s.line, col: s.col })));
}

/** Usages still to replace among `groups` (not excluded, not yet replaced). */
export function pendingUsages(groups: readonly UsageGroup[], marks: ReplaceMarks): Usage[] {
  return usagesOf(groups.filter((g) => !g.library && !readOnlyLibrary(g.path))).filter((u) => {
    const k = usageKey(u);
    return !marks.excluded.has(k) && !marks.done.has(k);
  });
}

function positionsByFile(usages: readonly Usage[]): Map<string, Pos[]> {
  const byPath = new Map<string, Pos[]>();
  for (const u of usages) {
    let list = byPath.get(u.path);
    if (!list) byPath.set(u.path, (list = []));
    list.push({ line: u.line, col: u.col });
  }
  return byPath;
}

/** The search results of a file, by path. */
export type ResultsOf = (path: string) => FileMatches | undefined;

const startKey = (p: Pos) => `${p.line}:${p.col}`;
const matchesByStart = new WeakMap<FileMatches, ReadonlyMap<string, { match: LineMatch; place: ResultRange }>>();

/** The matches of a file by where the search found them. */
function startsOf(file: FileMatches) {
  let starts = matchesByStart.get(file);
  if (!starts) {
    starts = new Map(
      file.matches.flatMap((match) => placesOf(match).map((place) => [startKey(place), { match, place }])),
    );
    matchesByStart.set(file, starts);
  }
  return starts;
}

/**
 * Backend targets for `usages`, one per file in first-seen order, with explicit positions and the
 * results they are in: the backend skips a match whose result is no longer there. Results are looked
 * for on the line their code is on now, at the column they had: elsewhere on it, the line has changed.
 * `changed`: lines (`path:line`) that no longer read as found and go by position alone.
 */
export function replaceTargets(
  usages: readonly Usage[],
  resultsOf: ResultsOf,
  changed?: ReadonlySet<string>,
): ReplaceTarget[] {
  return [...positionsByFile(usages)]
    .filter(([path]) => !readOnlyLibrary(path) && !resultsOf(path)?.library)
    .map(([path, positions]) => {
      const file = resultsOf(path);
      const found = new Map<LineMatch, LineMatch>();
      const only = positions.map((pos) => {
        const result = file && startsOf(file).get(startKey(pos));
        if (!result) return pos;
        const { match, place } = result;
        const line = currentLine(place);
        // The line is gone: without ranges nothing there is the match, also a line that reads the same.
        if (line === null) found.set(match, { ...match, ranges: [] });
        else if (!changed?.has(`${path}:${match.line}`)) found.set(match, { ...match, line });
        return line === null ? pos : { ...pos, line };
      });
      return { path, only, found: file && [...found.values()] };
    });
}

/**
 * Where the usage of a mark can start now, the likeliest first. A regular expression can also match
 * from the column it had, before text typed at the match.
 */
function startsNow(key: string, file: FileMatches | undefined): Pos[] {
  const { line, col } = usageFromKey(key);
  const place = file && startsOf(file).get(startKey({ line, col }))?.place;
  if (!place) return [{ line, col }];
  const now = currentRange(place);
  const had = { line: currentLine(place) ?? line, col };
  return now.line === had.line && now.col === col ? [had] : [{ line: now.line, col: now.col }, had];
}

/**
 * Targets for Replace All once the search hit its limit: the backend replaces every match in
 * the scope (`allInScope`). An exclusion can be outside the refreshed list of results.
 */
export function skipTargets(marks: ReplaceMarks, resultsOf: ResultsOf = () => undefined): ReplaceTarget[] {
  const kept = [...new Set([...marks.excluded, ...marks.done])].flatMap((key) => {
    const { path } = usageFromKey(key);
    if (readOnlyLibrary(path) || resultsOf(path)?.library) return [];
    return startsNow(key, resultsOf(path)).map((pos) => ({ path, ...pos }));
  });
  return [...positionsByFile(kept)].map(([path, skip]) => ({ path, skip }));
}

/** Where each excluded usage can start now, by key. */
export type ExcludedStarts = ReadonlyMap<string, readonly Pos[]>;

export const excludedStarts = (marks: ReplaceMarks, resultsOf: ResultsOf): ExcludedStarts =>
  new Map([...marks.excluded].map((key) => [key, startsNow(key, resultsOf(usageFromKey(key).path))]));

const excludedByPath = new WeakMap<ReplaceMarks, ReadonlyMap<string, readonly string[]>>();

/** The keys of a file's excluded usages. */
export function excludedIn(marks: ReplaceMarks, path: string): readonly string[] {
  let byPath = excludedByPath.get(marks);
  if (!byPath) {
    const keys = new Map<string, string[]>();
    for (const key of marks.excluded) {
      const at = usageFromKey(key).path;
      const list = keys.get(at);
      if (list) list.push(key);
      else keys.set(at, [key]);
    }
    excludedByPath.set(marks, (byPath = keys));
  }
  return byPath.get(path) ?? [];
}

/**
 * The keys that an excluded usage has in the results `now` that replace `old`. `started` is where it
 * was when the search started: an edit since then may or may not be in what the search read.
 */
export function renewedKeys(
  key: string,
  started: readonly Pos[] | undefined,
  old: FileMatches | undefined,
  now: FileMatches | undefined,
): string[] {
  const { path } = usageFromKey(key);
  const starts = startsNow(key, old);
  const there = now
    ? [started ?? [], starts].flatMap((at) => at.find((pos) => startsOf(now).has(startKey(pos))) ?? [])
    : [];
  return (there.length ? there : starts.slice(0, 1)).map((pos) => usageKey({ path, ...pos }));
}

export interface AppliedReplace {
  path: string;
  edits: readonly TextEdit[];
}

function shiftPosition(pos: Pos, before: Pos, after: Pos): Pos {
  return {
    line: pos.line + after.line - before.line,
    col: pos.line === before.line ? pos.col + after.col - before.col : pos.col,
  };
}

/** The search engine returns disjoint edits in document order, all in the original coordinates. */
function remapPositions(positions: Pos[], edits: readonly TextEdit[]): Pos[] {
  const mapped: Pos[] = [];
  let before: Pos = { line: 0, col: 0 };
  let after = before;
  let index = 0;
  for (const pos of positions.sort(comparePos)) {
    while (index < edits.length) {
      const { range, new_text } = edits[index]!;
      if (comparePos(range.end, pos) > 0) break;
      const start = shiftPosition(range.start, before, after);
      const lines = new_text.split(/\r\n?|\n/);
      before = range.end;
      after = {
        line: start.line + lines.length - 1,
        col: (lines.length === 1 ? start.col : 0) + lines.at(-1)!.length,
      };
      index++;
    }
    const next = edits[index];
    // A mark inside replaced text no longer has an original match to follow.
    if (next && comparePos(next.range.start, pos) <= 0) continue;
    mapped.push(shiftPosition(pos, before, after));
  }
  return mapped;
}

/** `sent`: where the excluded usages were in the text that was replaced in. */
export function remapExcluded(
  marks: ReplaceMarks,
  applied: readonly AppliedReplace[],
  sent?: ExcludedStarts,
): ReplaceMarks {
  if (!applied.length || !marks.excluded.size) return marks;
  const replaced = new Set(applied.map((a) => a.path));
  const byPath = positionsByFile(
    [...marks.excluded].flatMap((key) => {
      const usage = usageFromKey(key);
      const starts = replaced.has(usage.path) ? sent?.get(key) : undefined;
      return starts ? starts.map((pos) => ({ path: usage.path, ...pos })) : [usage];
    }),
  );
  for (const { path, edits } of applied) {
    const positions = byPath.get(path);
    if (positions?.length) byPath.set(path, remapPositions(positions, edits));
  }
  const excluded = new Set<string>();
  for (const [path, positions] of byPath) {
    for (const pos of positions) excluded.add(usageKey({ path, ...pos }));
  }
  return { ...marks, excluded };
}

/** The first file of results that a replace skipped matches of: it is the same while results stream in. */
const outdated = new WeakSet<FileMatches>();

export function markOutdated(files: readonly FileMatches[]) {
  if (files[0]) outdated.add(files[0]);
}

/**
 * Whether results no longer say what the files hold. A replace then only searches again: at a
 * position found before, there can be another match that reads the same.
 */
export const isOutdated = (files: readonly FileMatches[]): boolean => !!files[0] && outdated.has(files[0]);

export const SEARCH_AGAIN_NOTICE = {
  group: "search",
  level: "warning",
  title: "Files changed since the search, so it runs again. Review the results, then replace again.",
  key: "search.replace",
} as const;

export interface ReplaceCounts {
  usages: number;
  files: number;
}

export function countUsages(usages: readonly Usage[]): ReplaceCounts {
  return { usages: usages.length, files: new Set(usages.map((u) => u.path)).size };
}

/** "Replace 3 occurrences in 2 files" for the confirmation dialog. */
export function confirmText({ usages, files }: ReplaceCounts): string {
  if (usages === 1) return tx("Replace 1 occurrence in 1 file?");
  if (files === 1) return tx`Replace ${usages} occurrences in 1 file?`;
  return tx`Replace ${usages} occurrences in ${files} files?`;
}

/** Toggles exclusion of every usage in `groups` (all excluded → include them again). */
export function toggleExcluded(marks: ReplaceMarks, groups: readonly UsageGroup[]): ReplaceMarks {
  const keys = usagesOf(groups).map(usageKey);
  if (!keys.length) return marks;
  const excluded = new Set(marks.excluded);
  const all = keys.every((k) => excluded.has(k));
  for (const k of keys) {
    if (all) excluded.delete(k);
    else excluded.add(k);
  }
  return { ...marks, excluded };
}

export function markDone(marks: ReplaceMarks, usages: readonly Usage[]): ReplaceMarks {
  const done = new Set(marks.done);
  for (const u of usages) done.add(usageKey(u));
  return { ...marks, done };
}

export type GroupState = "pending" | "excluded" | "done" | "partial";

export function groupState(group: UsageGroup, marks: ReplaceMarks): GroupState {
  const keys = group.starts.map((s) => usageKey({ path: group.path, ...s }));
  if (!keys.length) return "pending";
  if (keys.every((k) => marks.done.has(k))) return "done";
  if (keys.every((k) => marks.excluded.has(k) || marks.done.has(k))) return "excluded";
  if (keys.some((k) => marks.excluded.has(k) || marks.done.has(k))) return "partial";
  return "pending";
}

/** Next row after `from` that still has something to replace (Skip / after Replace); -1 if none. */
export function nextPending(groups: readonly UsageGroup[], from: number, marks: ReplaceMarks): number {
  for (let i = from + 1; i < groups.length; i++) {
    const s = groupState(groups[i]!, marks);
    if (s === "pending" || s === "partial") return i;
  }
  return -1;
}

export interface ReplaceRequest {
  query: SearchQuery;
  replacement: string;
  preserveCase: boolean;
  targets: ReplaceTarget[];
  /** The targets once the backend has the editors' text: it can be edited until then. */
  retarget?: () => ReplaceTarget[];
  /** Replace every match in the query's scope, not just `targets` (see `skipTargets`). */
  allInScope?: boolean;
}

export interface ReplaceProgress {
  done: number;
  total: number;
  replacements: number;
  failures: Array<{ path: string; message: string }>;
}

export interface ReplaceDeps {
  /** Waits until open editors of `paths` (`null`: of every file) pushed their local edits to the backend. */
  synced(paths: readonly string[] | null): Promise<void>;
  start(request: RequestId, r: ReplaceRequest, onEvent: (e: ReplaceEvent) => void): Promise<void>;
  cancel(request: RequestId): void;
  nextRequestId(): RequestId;
}

export function ipcReplaceDeps(): ReplaceDeps {
  return {
    synced: async (paths) => {
      if (!paths) return whenAllSynced();
      await Promise.all(paths.flatMap((p) => editorsFor(p).map((e) => whenSynced(e.view))));
    },
    start: async (request, r, onEvent) => {
      const channel = new Channel<ReplaceEvent>();
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      channel.onmessage = (event) => {
        onEvent(event);
        if (event.type === "done") finish();
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await call(
          commands.replaceInFiles(request, r.query, r.replacement, r.preserveCase, r.targets, !!r.allInScope, channel),
        );
        // Wait for the channel to drain before the Find tab starts searching again.
        const fallback = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        });
        await Promise.race([done, fallback]);
      } finally {
        clearTimeout(timer);
        channel.onmessage = () => {};
      }
    },
    cancel: (request) => void commands.cancelRequest(request).catch(() => {}),
    nextRequestId,
  };
}

/** A running Replace; `cancel()` stops it between files. */
export interface ReplaceRun {
  request: RequestId;
  result: Promise<ReplaceSummary>;
  cancel(): void;
}

interface ReplaceObservers {
  onProgress?: (progress: ReplaceProgress) => void;
  onApplied?: (applied: AppliedReplace) => void;
}

export function startReplace(
  r: ReplaceRequest,
  { onProgress, onApplied }: ReplaceObservers = {},
  deps: ReplaceDeps = ipcReplaceDeps(),
): ReplaceRun {
  const request = deps.nextRequestId();
  let cancelled = false;
  const result = (async () => {
    await deps.synced(r.allInScope ? null : r.targets.map((t) => t.path));
    if (cancelled) return { files: 0, replacements: 0, failed: 0, unsaved: 0, cancelled: true, elapsedMs: 0 };
    const progress: ReplaceProgress = { done: 0, total: r.targets.length, replacements: 0, failures: [] };
    let summary: ReplaceSummary | null = null;
    await deps.start(request, r.retarget ? { ...r, targets: r.retarget() } : r, (e) => {
      if (e.type === "done") {
        summary = e.summary;
        return;
      }
      progress.done = e.done;
      progress.total = e.total;
      if (e.type === "file") progress.replacements += e.replacements;
      else progress.failures = [...progress.failures, { path: e.path, message: e.message }];
      if (e.edits?.length) onApplied?.({ path: e.path, edits: e.edits });
      onProgress?.({ ...progress });
    });
    return (
      summary ?? {
        files: 0,
        replacements: progress.replacements,
        failed: progress.failures.length,
        unsaved: 0,
        cancelled,
        elapsedMs: 0,
      }
    );
  })();
  return {
    request,
    result,
    cancel: () => {
      cancelled = true;
      deps.cancel(request);
    },
  };
}

/** Before / after text of one file for Preview (only the given usages replaced). */
export function loadReplacePreview(
  query: SearchQuery,
  replacement: string,
  preserveCase: boolean,
  path: string,
  usages: readonly Usage[],
  resultsOf: ResultsOf,
  changed?: ReadonlySet<string>,
): Promise<ReplacePreview> {
  const target = replaceTargets(usages, resultsOf, changed)[0];
  return call(
    commands.replacePreview(query, replacement, preserveCase, path, target?.only ?? [], target?.found ?? null),
  );
}

/** Rejects when `replacement` can't be used with the query: a regex template naming a group it lacks. */
export async function validateReplacement(query: SearchQuery, replacement: string): Promise<void> {
  await call(commands.searchValidate(query, replacement));
}

export function summaryText(s: ReplaceSummary): string {
  const occ = `${s.replacements} occurrence${s.replacements === 1 ? "" : "s"}`;
  const files = `${s.files} file${s.files === 1 ? "" : "s"}`;
  if (s.unsaved) return unsavedSummaryText(s);
  return `${s.cancelled ? "Stopped after replacing" : "Replaced"} ${occ} in ${files}${s.failed ? ` (${s.failed} failed)` : ""}`;
}

/** The notification's title: {@link summaryText}, and how many matches were left alone. */
export function replacedText(s: ReplaceSummary): string {
  if (!s.skipped) return summaryText(s);
  return tx`${txTemplate(s.unsaved ? summaryText(s) : replacedSentence(s))}, ${s.skipped} skipped because the file changed`;
}

/** Whole sentences, like {@link unsavedSummaryText}. */
function replacedSentence({ replacements: n, files, failed, cancelled }: ReplaceSummary): string {
  if (cancelled) {
    if (failed) {
      if (n === 1) return `Stopped after replacing 1 occurrence in 1 file (${failed} failed)`;
      if (files === 1) return `Stopped after replacing ${n} occurrences in 1 file (${failed} failed)`;
      return `Stopped after replacing ${n} occurrences in ${files} files (${failed} failed)`;
    }
    if (n === 1) return "Stopped after replacing 1 occurrence in 1 file";
    if (files === 1) return `Stopped after replacing ${n} occurrences in 1 file`;
    return `Stopped after replacing ${n} occurrences in ${files} files`;
  }
  if (failed) {
    if (n === 1) return `Replaced 1 occurrence in 1 file (${failed} failed)`;
    if (files === 1) return `Replaced ${n} occurrences in 1 file (${failed} failed)`;
    return `Replaced ${n} occurrences in ${files} files (${failed} failed)`;
  }
  if (n === 1) return "Replaced 1 occurrence in 1 file";
  if (files === 1) return `Replaced ${n} occurrences in 1 file`;
  return `Replaced ${n} occurrences in ${files} files`;
}

/**
 * Whole sentences, so the notification translates them through its source-text templates;
 * each starts with its own words, so they can't match other text such as a file name.
 */
function unsavedSummaryText({ replacements: n, files, failed, unsaved, cancelled }: ReplaceSummary): string {
  // A file counts once something was replaced in it, so `n >= files >= 1` here.
  if (cancelled) {
    if (failed) {
      if (n === 1)
        return `Stopped after replacing 1 occurrence in 1 file (${failed} failed, ${unsaved} not saved: changed on disk)`;
      if (files === 1)
        return `Stopped after replacing ${n} occurrences in 1 file (${failed} failed, ${unsaved} not saved: changed on disk)`;
      return `Stopped after replacing ${n} occurrences in ${files} files (${failed} failed, ${unsaved} not saved: changed on disk)`;
    }
    if (n === 1) return `Stopped after replacing 1 occurrence in 1 file (${unsaved} not saved: changed on disk)`;
    if (files === 1)
      return `Stopped after replacing ${n} occurrences in 1 file (${unsaved} not saved: changed on disk)`;
    return `Stopped after replacing ${n} occurrences in ${files} files (${unsaved} not saved: changed on disk)`;
  }
  if (failed) {
    if (n === 1) return `Replaced 1 occurrence in 1 file (${failed} failed, ${unsaved} not saved: changed on disk)`;
    if (files === 1)
      return `Replaced ${n} occurrences in 1 file (${failed} failed, ${unsaved} not saved: changed on disk)`;
    return `Replaced ${n} occurrences in ${files} files (${failed} failed, ${unsaved} not saved: changed on disk)`;
  }
  if (n === 1) return `Replaced 1 occurrence in 1 file (${unsaved} not saved: changed on disk)`;
  if (files === 1) return `Replaced ${n} occurrences in 1 file (${unsaved} not saved: changed on disk)`;
  return `Replaced ${n} occurrences in ${files} files (${unsaved} not saved: changed on disk)`;
}

export interface PreviewLine {
  kind: "same" | "del" | "add";
  /** 0-based line in the old text (`same` / `del`) or the new text (`add`). */
  line: number;
  text: string;
}

/** Unified line preview of `edits` (non-overlapping, UTF-16 line/col) applied to `before`. */
export function replacePreviewLines(before: string, edits: readonly TextEdit[]): PreviewLine[] {
  const lines = before.split("\n");
  const sorted = [...edits].sort(
    (a, b) => a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col,
  );
  const out: PreviewLine[] = [];
  const between = (from: Pos, to: Pos) => {
    if (from.line === to.line) return (lines[from.line] ?? "").slice(from.col, to.col);
    const parts = [(lines[from.line] ?? "").slice(from.col)];
    for (let l = from.line + 1; l < to.line; l++) parts.push(lines[l] ?? "");
    parts.push((lines[to.line] ?? "").slice(0, to.col));
    return parts.join("\n");
  };
  let next = 0;
  let delta = 0;
  for (let i = 0; i < sorted.length;) {
    const first = sorted[i]!;
    const startLine = first.range.start.line;
    let endLine = first.range.end.line;
    const group = [first];
    for (i++; i < sorted.length && sorted[i]!.range.start.line <= endLine; i++) {
      group.push(sorted[i]!);
      endLine = Math.max(endLine, sorted[i]!.range.end.line);
    }
    for (let l = next; l < startLine; l++) out.push({ kind: "same", line: l, text: lines[l] ?? "" });
    let cursor: Pos = { line: startLine, col: 0 };
    let text = "";
    for (const e of group) {
      text += between(cursor, e.range.start) + e.new_text;
      cursor = e.range.end;
    }
    text += between(cursor, { line: endLine, col: (lines[endLine] ?? "").length });
    for (let l = startLine; l <= endLine; l++) out.push({ kind: "del", line: l, text: lines[l] ?? "" });
    const added = text.split("\n");
    added.forEach((t, k) => out.push({ kind: "add", line: startLine + delta + k, text: t }));
    delta += added.length - (endLine - startLine + 1);
    next = endLine + 1;
  }
  for (let l = next; l < lines.length; l++) out.push({ kind: "same", line: l, text: lines[l] ?? "" });
  return out;
}

/** Whether a match of `pattern` can span lines, so replacing it may remove line breaks. */
export function mayMatchLineBreak(pattern: string, regex: boolean): boolean {
  if (!regex) return pattern.includes("\n");
  return /\n|\\[nrsSWD]|\[\^/.test(pattern);
}
