/**
 * Find in Files request lifecycle:
 *
 *   idle ──search(q)──▶ validating ──ok──▶ searching ──done──▶ done
 *                           │                  │
 *                        invalid            error
 *
 * A new `search()` supersedes whatever is running: the previous backend
 * request is cancelled and its late events are dropped. Results stream in
 * per file and are published at most once per `PUBLISH_INTERVAL_MS`, so a burst of
 * files costs one view update instead of one per file.
 */
import { markLibraryFile } from "@/editor/api";
import { currentRange, followEdits, setReadFrom, type ResultRange } from "@/editor/resultPositions";
import type { FileMatches, LineMatch, RequestId, SearchQuery, SearchSummary } from "@/platform/ipc";
import { changesCase, expandReplacement, parseReplacement } from "@/platform/replacement";
import { preserveCase } from "@/platform/search";

export type FindStatus = "idle" | "validating" | "invalid" | "searching" | "done" | "error";

export interface FindState {
  status: FindStatus;
  query: SearchQuery | null;
  /** Retained rows belong to a superseded search. */
  stale: boolean;
  files: readonly FileMatches[];
  matchCount: number;
  summary: SearchSummary | null;
  /** Validation or search error message. */
  error: string | null;
}

export interface FindDeps {
  validate(q: SearchQuery): Promise<void>;
  start(request: RequestId, q: SearchQuery, onFile: (f: FileMatches) => void): Promise<SearchSummary | null>;
  cancel(request: RequestId): void;
  nextRequestId(): RequestId;
}

/** Streamed results reach the view at most this often (a few frames), keeping a long stream linear. */
const PUBLISH_INTERVAL_MS = 50;

export const countFileMatches = (file: FileMatches): number =>
  file.matches.reduce((count, line) => count + line.ranges.length, 0);

export const IDLE: FindState = {
  status: "idle",
  query: null,
  stale: false,
  files: [],
  matchCount: 0,
  summary: null,
  error: null,
};

function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

function isCancelledError(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { kind?: unknown }).kind === "cancelled";
}

const placesByLine = new WeakMap<LineMatch, readonly ResultRange[]>();
const placesByFile = new WeakMap<FileMatches, readonly ResultRange[]>();

/** The places of the matches on a result line, at least one. They follow the code (`currentRange`). */
export function placesOf(m: LineMatch): readonly ResultRange[] {
  let places = placesByLine.get(m);
  if (!places) {
    const ranges = m.ranges.length ? m.ranges : [[0, 0] as const];
    places = ranges.map(([s, e]) => ({ line: m.line, col: s + m.textOffset, endCol: e + m.textOffset }));
    placesByLine.set(m, places);
  }
  return places;
}

function placesIn(file: FileMatches): readonly ResultRange[] {
  let places = placesByFile.get(file);
  if (!places) {
    placesByFile.set(file, (places = file.matches.flatMap(placesOf)));
    if (file.doc) setReadFrom(places, file.doc);
  }
  return places;
}

/** Where to open a result: its code's place now. */
export function placeToOpen(place: ResultRange) {
  const { line, col, endCol } = currentRange(place);
  return { line, col, endLine: line, endCol };
}

/** The matches of a file where they are now, to mark them in its preview. */
export const highlightsOf = (file: FileMatches | undefined) =>
  (file?.matches ?? []).flatMap(placesOf).map((place) => {
    const { line, col, endCol } = currentRange(place);
    return { line, ranges: [[col, endCol] as const] };
  });

/** Told about each file whose results are replaced: the new ones, none when the search is done without any. */
type OnRenewed = (path: string, old: FileMatches | undefined, now: FileMatches | undefined) => void;

/** The sessions whose results are in use. */
const live = new Set<FindSession>();
followEdits((path) => [...live].flatMap((session) => session.resultsIn(path).map(placesIn)));

export class FindSession {
  /** The results by path. They count from when they arrive, before the view has them. */
  private files = new Map<string, FileMatches>();
  /** Those of the search before, of files that the running one has not reported. */
  private before = new Map<string, FileMatches>();
  private seq = 0;
  private request: RequestId | null = null;
  private state: FindState = IDLE;
  private queued = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastPublish = 0;
  private disposed = false;

  constructor(
    private readonly deps: FindDeps,
    private readonly onChange: (s: FindState) => void,
  ) {}

  get current(): FindState {
    return this.state;
  }

  /** The latest results of a file. */
  fileOf(path: string): FileMatches | undefined {
    return this.files.get(path) ?? this.before.get(path);
  }

  /** Drops the results of files that a replace changed. */
  forget(paths: readonly string[]) {
    for (const path of paths) {
      this.files.delete(path);
      this.before.delete(path);
    }
  }

  resultsIn(path: string): FileMatches[] {
    return [this.files.get(path), this.before.get(path)].filter((file) => !!file);
  }

  /** Invalidates immediately, before a debounced search starts, keeping the layout steady. */
  invalidate() {
    this.seq++;
    this.cancelRunning();
    this.update({ ...this.state, stale: true, matchCount: 0, summary: null, error: null }, true);
  }

  /** Starts (or restarts) a search; missing query or pattern resets to idle. `prepare` runs right before it. */
  async search(query: SearchQuery | null, prepare?: () => Promise<OnRenewed>): Promise<void> {
    const seq = ++this.seq;
    this.disposed = false;
    live.add(this);
    for (const [path, file] of this.files) this.before.set(path, file);
    this.files = new Map();
    this.cancelRunning();
    if (!query?.pattern) {
      this.update({ ...IDLE }, true);
      return;
    }
    this.update(
      { ...this.state, status: "validating", query, stale: true, matchCount: 0, summary: null, error: null },
      true,
    );
    try {
      await this.deps.validate(query);
    } catch (e) {
      if (seq !== this.seq) return;
      this.update({ ...IDLE, status: "invalid", query, error: errorMessage(e) }, true);
      return;
    }
    if (seq !== this.seq || this.disposed) return;

    const request = this.deps.nextRequestId();
    this.request = request;
    this.lastPublish = 0;
    const files: FileMatches[] = [];
    let matchCount = 0;
    this.update({ ...this.state, status: "searching" }, true);
    try {
      const onRenewed = await prepare?.();
      if (seq !== this.seq) return;
      const summary = await this.deps.start(request, query, (f) => {
        if (seq !== this.seq) return;
        if (f.library) markLibraryFile(f.path);
        files.push(f);
        onRenewed?.(f.path, this.before.get(f.path), f);
        this.before.delete(f.path);
        this.files.set(f.path, f);
        matchCount += countFileMatches(f);
        this.update({ ...this.state, stale: false, files: [...files], matchCount });
      });
      if (seq !== this.seq) return;
      this.request = null;
      for (const [path, old] of this.before) onRenewed?.(path, old, undefined);
      this.before.clear();
      this.update({ ...this.state, status: "done", stale: false, files: [...files], matchCount, summary }, true);
    } catch (e) {
      if (seq !== this.seq) return;
      this.request = null;
      if (isCancelledError(e))
        this.update({ ...this.state, status: "done", stale: false, files: [...files], matchCount }, true);
      else
        this.update(
          { ...this.state, status: "error", stale: false, files: [...files], matchCount, error: errorMessage(e) },
          true,
        );
    }
  }

  /** Stops the running search, keeping results found so far. */
  cancel() {
    this.seq++;
    if (this.cancelRunning() && this.state.status === "searching") this.update({ ...this.state, status: "done" }, true);
  }

  /** Cancels and stops publishing; a later `search()` revives the session. */
  dispose() {
    this.cancel();
    live.delete(this);
    this.disposed = true;
  }

  private cancelRunning(): boolean {
    if (this.request === null) return false;
    this.deps.cancel(this.request);
    this.request = null;
    return true;
  }

  private update(next: FindState, immediate = false) {
    this.state = next;
    if (this.disposed) return;
    if (immediate) {
      this.publish(false);
      return;
    }
    if (this.timer !== undefined || this.queued) return;
    // A streamed file publishes at once when the last publish is old enough (the first file shows
    // without delay); otherwise it waits so the batch behind it is one update, not one per file.
    const wait = this.lastPublish + PUBLISH_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this.queued = true;
      queueMicrotask(() => {
        if (this.queued) this.publish(true);
      });
    } else this.timer = setTimeout(() => this.publish(true), wait);
  }

  private publish(streamed: boolean) {
    this.queued = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;
    if (streamed) this.lastPublish = Date.now();
    this.onChange(this.state);
  }
}

/** Flat result rows (one per matching line) as shown by the popup. */
export interface MatchRow {
  key: string;
  /** The file's entry in the results. */
  file: FileMatches;
  path: string;
  relPath: string;
  line: number;
  /** Preview text (leading whitespace trimmed). */
  text: string;
  /** Column of `text` in the real line. */
  textCol: number;
  /** Highlight ranges within `text`. */
  ranges: Array<[number, number]>;
  /** First match column in the real line. */
  col: number;
  endCol: number;
  /** The first match, for where it is now. */
  place: ResultRange;
  /** Raw matched substrings (for replace previews). */
  matched: string[];
  /** Read-only dependency result, not a Replace target. */
  library?: boolean;
  /** Start of every match on the line (identifies the usages to replace). */
  starts: Array<{ line: number; col: number }>;
}

function matchRow(f: FileMatches, m: LineMatch): MatchRow {
  const lead = m.text.length - m.text.trimStart().length;
  const text = m.text.slice(lead).trimEnd();
  const ranges = m.ranges
    .map(([s, e]) => [Math.max(0, s - lead), Math.min(text.length, e - lead)] as [number, number])
    .filter(([s, e]) => e > s);
  const first = m.ranges[0] ?? [0, 0];
  return {
    // A long line comes in several windows: the column tells them apart.
    key: `${f.path}:${m.line}:${first[0] + m.textOffset}`,
    file: f,
    ...(f.library ? { library: true } : {}),
    path: f.path,
    relPath: f.relPath,
    line: m.line,
    text,
    textCol: lead + m.textOffset,
    ranges,
    col: first[0] + m.textOffset,
    endCol: first[1] + m.textOffset,
    place: placesOf(m)[0]!,
    matched: m.ranges.map(([s, e]) => m.text.slice(s, e)),
    starts: m.ranges.map(([s]) => ({ line: m.line, col: s + m.textOffset })),
  };
}

export function matchRows(files: readonly FileMatches[]): MatchRow[] {
  const rows: MatchRow[] = [];
  for (const f of files) {
    for (const m of f.matches) rows.push(matchRow(f, m));
  }
  return rows;
}

/**
 * Builds the popup's flat result rows as files stream in.
 *
 * `sync` is incremental: the streamed list only ever grows at its end, so a call
 * builds rows for the new files alone, making the cost of a whole stream linear
 * in the number of files. A list that is not an extension of the previous one is
 * rebuilt from scratch. Rows stay in stream order (the tool window's tree sorts).
 */
export class MatchRowBuilder {
  private built = 0;
  private first: FileMatches | null = null;
  private last: FileMatches | null = null;
  private rows: MatchRow[] = [];

  /** Rows for `files`; the same array while nothing was appended. */
  sync(files: readonly FileMatches[]): MatchRow[] {
    // The session only appends to its list or replaces it with a fresh stream: a shorter list or a
    // different first/last file is another search. A same-length list with a swapped middle element
    // is not something the session produces.
    if (this.built && (files.length < this.built || files[0] !== this.first || files[this.built - 1] !== this.last)) {
      this.built = 0;
      this.first = this.last = null;
      this.rows = [];
    }
    if (files.length === this.built) return this.rows;
    const added: MatchRow[] = [];
    for (let i = this.built; i < files.length; i++) {
      const f = files[i]!;
      for (const m of f.matches) added.push(matchRow(f, m));
    }
    this.first = files[0] ?? null;
    this.last = files[files.length - 1] ?? null;
    this.built = files.length;
    // A new array on growth: consumers memoize on the rows' identity (selection, list indices).
    this.rows = this.rows.concat(added);
    return this.rows;
  }
}

/** Preview of what Replace produces for one match; regex replacements are templates. */
export function previewReplacement(
  matched: string,
  query: Pick<SearchQuery, "pattern" | "isRegex" | "caseSensitive">,
  replacement: string,
  preserve = false,
): string {
  const out = (() => {
    if (!query.isRegex) return replacement;
    try {
      const template = parseReplacement(replacement, query.pattern);
      const m = new RegExp(query.pattern, query.caseSensitive ? "u" : "iu").exec(matched);
      if (template.error !== undefined) return replacement;
      if (!m) return matched;
      if (changesCase(template.parts)) preserve = false;
      return matched.slice(0, m.index) + expandReplacement(template.parts, m) + matched.slice(m.index + m[0].length);
    } catch {
      return replacement;
    }
  })();
  return preserve ? preserveCase(matched, out) : out;
}

/** Ranges → highlight indices (for `HighlightedText`). */
export function rangesToIndices(ranges: ReadonlyArray<readonly [number, number]>): number[] {
  const out: number[] = [];
  for (const [s, e] of ranges) for (let i = s; i < e; i++) out.push(i);
  return [...new Set(out)].sort((a, b) => a - b);
}
