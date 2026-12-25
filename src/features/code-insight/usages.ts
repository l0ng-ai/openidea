/** Find Usages (⌥F7 → "usages" tool window) and Show Usages (⌥⌘F7 → popup). */
import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import type { Text } from "@codemirror/state";
import type { ClassifiedReference, ReferenceAccess, ReferenceKind, Location, References, RequestId } from "@/bindings";
import { contributedUsages, editorsFor, isLibraryPath } from "@/editor/api";
import { clearLineTokens } from "@/editor/lineTokens";
import { foreground } from "@/editor/lsp/foreground";
import { showPendingHint } from "@/editor/lsp/hint";
import { incompleteNote } from "@/editor/lsp/lsp";
import { followEdits } from "@/editor/resultPositions";
import { dedupeLocations } from "@/editor/lsp/navigation";
import { overriddenMethods, overriddenReferences } from "@/editor/lsp/overriddenReferences";
import { commands, IpcError, isCancelled, nextRequestId, type FileMatches } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { streamSearch } from "@/platform/textSearch";
import { isVirtualUri } from "@/platform/virtualDocs";
import { setContext } from "@/platform/context";
import { shortcutLabel } from "@/platform/keymap";
import { synchronizeDocumentIndexes, toolWindowService } from "@/workbench/contributions";
import {
  caretContext,
  caretSynced,
  caretPoint,
  hint,
  lspRequest,
  openLocation,
  readLinesAt,
  readManyFileLines,
  reportError,
  withDocument,
  type CaretContext,
} from "./ipc";
import { currentRoots } from "@/platform/projectRoots";
import { currentUsageFileSet, filterUsageAccess, useUsageAccessOptions } from "./UsageAccessFilter";
import { useFindUsagesOptions, type FindUsagesScope } from "./findUsagesOptions";
import { syntaxUsages } from "./syntaxUsages";

const ALL_ACCESS = { read: true, write: true, imports: true };

export interface Usage {
  kind?: ReferenceKind;
  access?: ReferenceAccess | null;
  /** Exact semantic range, retained when the line preview is clamped. */
  sourceLocation?: Location;
  path: string;
  line: number;
  col: number;
  /** End column on `line` (clamped to the line for multi-line ranges). */
  endCol: number;
  /** The usage's line text (empty when the file couldn't be read). */
  text: string;
}

export interface UsageGroup {
  path: string;
  usages: Usage[];
}

/** Groups reference locations by file (sorted by path, then position), attaching line previews. */
export function groupUsages(
  locs: readonly Location[],
  files: ReadonlyMap<string, readonly string[] | null>,
  classified: readonly ClassifiedReference[] = [],
): UsageGroup[] {
  const kinds = new Map(classified.map((r) => [usageLocationKey(r.location), r]));
  const byPath = new Map<string, Usage[]>();
  const seen = new Set<string>();
  for (const l of locs) {
    const key = usageLocationKey(l);
    if (seen.has(key)) continue;
    seen.add(key);
    const text = files.get(l.path)?.[l.range.start.line] ?? kinds.get(key)?.text ?? "";
    const endCol = l.range.end.line === l.range.start.line ? l.range.end.col : Math.max(text.length, l.range.start.col);
    let list = byPath.get(l.path);
    if (!list) byPath.set(l.path, (list = []));
    list.push({
      ...(kinds.has(usageLocationKey(l))
        ? {
            kind: kinds.get(usageLocationKey(l))!.kind,
            access: kinds.get(usageLocationKey(l))!.access,
            sourceLocation: l,
          }
        : {}),
      path: l.path,
      line: l.range.start.line,
      col: l.range.start.col,
      endCol,
      text,
    });
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, usages]) => ({ path, usages: usages.sort((a, b) => a.line - b.line || a.col - b.col) }));
}

export function usageCount(groups: readonly UsageGroup[]): number {
  return groups.reduce((n, g) => n + g.usages.length, 0);
}

/** Trims leading whitespace of a preview line, shifting the match range accordingly. */
export function trimPreview(u: Usage): { text: string; textCol: number; from: number; to: number } {
  const lead = u.text.length - u.text.trimStart().length;
  const text = u.text.trim();
  const from = Math.max(0, u.col - lead);
  const to = Math.max(from, Math.min(text.length, u.endCol - lead));
  return { text, textCol: lead, from, to };
}

/** Project Files, or Project and Libraries (Java's dependency jars and JDK too). */
export type UsageScope = "project" | "libraries";

/** The scope a search ran in, when there was a choice (`null` when the server has none). */
function searchedScope(libraries: boolean, found: FetchedUsages, widenable: boolean): UsageScope | null {
  if (found.librariesSkipped) return "project";
  return found.librariesSearched || (libraries && widenable) ? "libraries" : null;
}

/**
 * Whether a search from `path` starts in Project and Libraries: a library class is mostly used by
 * the other classes of the libraries, and in Project Files only its own file may mention it.
 */
const startsInLibraries = (path: string) => inJdtls(path) || isLibraryPath(path);

/** A library class of jdtls, which always can search both scopes; java-analyzer says so in its answers. */
const inJdtls = (path: string) => path.startsWith("jdt:");

export interface UsageSearch {
  /** Identifies one search run (UI state such as expansion resets per run). */
  id: number;
  symbol: string | null;
  loading: boolean;
  groups: UsageGroup[];
  error: string | null;
  /** Results came from the syntax fallback: says so (e.g. "Text occurrences (language server not ready)"). */
  note: string | null;
  /** Re-runs the same query (rerun button). */
  rerun: (() => void) | null;
  /** Where it searched, when the server can search beyond Project Files (Java's jars and JDK). */
  scope?: UsageScope | null;
  /** Runs it again in Project and Libraries. */
  searchLibraries?: (() => void) | null;
  /** Runs it again in Project Files. */
  searchProject?: (() => void) | null;
  /** Kept when a new search runs (Pin Tab). */
  pinned?: boolean;
}

let searchSeq = 0;

/** One tab per search; as in IDEA a new search replaces the selected tab unless it is pinned. */
interface UsagesState {
  tabs: UsageSearch[];
  active: number | null;
}

export const useUsages = create<UsagesState>(() => ({ tabs: [], active: null }));

/** The groups of a search by path, made when one of its files is first edited. */
const groupsByPath = new WeakMap<readonly UsageGroup[], ReadonlyMap<string, UsageGroup>>();

followEdits((path) =>
  useUsages.getState().tabs.flatMap(({ groups }) => {
    let byPath = groupsByPath.get(groups);
    if (!byPath) groupsByPath.set(groups, (byPath = new Map(groups.map((g) => [g.path, g]))));
    const group = byPath.get(path);
    return group ? [group.usages] : [];
  }),
);

/** The selected tab's search. */
export const activeUsageSearch = (s: UsagesState): UsageSearch | null =>
  s.tabs.find((t) => t.id === s.active) ?? s.tabs.at(-1) ?? null;

const MAX_TABS = 8;

// ---------------------------------------------------------------------------
// View options (persisted toggle in the tool window's ⋮ menu).

const OPTIONS_KEY = "openidea.usages.view.v1";

export const useUsagesOptions = create<{ preview: boolean; autoscroll: boolean; openInNewTab: boolean }>(() => {
  try {
    return {
      preview: true,
      autoscroll: false,
      openInNewTab: false,
      ...JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}"),
    };
  } catch {
    return { preview: true, autoscroll: false, openInNewTab: false };
  }
});

useUsagesOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** Shows `search` in a new tab, or in place of the selected one unless that is pinned
 * (or "Open Results in New Tab" is on). */
export function openUsageTab(search: UsageSearch) {
  const alwaysNew = useUsagesOptions.getState().openInNewTab;
  useUsages.setState((s) => {
    const reused = alwaysNew ? undefined : s.tabs.find((t) => t.id === s.active && !t.pinned);
    const tabs = reused ? s.tabs.map((t) => (t === reused ? search : t)) : [...s.tabs, search];
    return { tabs: tabs.slice(-MAX_TABS), active: search.id };
  });
}

/** Replaces tab `id` (a rerun or a finished search), keeping its pin and selection. */
function replaceUsageTab(id: number, search: UsageSearch): boolean {
  const s = useUsages.getState();
  const old = s.tabs.find((t) => t.id === id);
  if (!old) return false;
  useUsages.setState({
    tabs: s.tabs.map((t) => (t === old ? { ...search, pinned: old.pinned } : t)),
    active: s.active === id ? search.id : s.active,
  });
  return true;
}

export function pinUsageTab(id: number, pinned: boolean) {
  useUsages.setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, pinned } : t)) }));
}

export function closeUsageTab(id: number) {
  cancelSearch(id);
  useUsages.setState((s) => {
    const i = s.tabs.findIndex((t) => t.id === id);
    const tabs = s.tabs.filter((t) => t.id !== id);
    const active = s.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : s.active;
    return { tabs, active };
  });
  // As in IDEA, the tool window and its stripe button go away with its last tab.
  if (!useUsages.getState().tabs.length) {
    try {
      toolWindowService().hide("usages", { removeFromStripe: true });
    } catch {
      // Workbench not ready (tests).
    }
  }
}

/** Rerun of the selected tab (⌘R in the Find Usages tool window). */
export function rerunActiveUsages() {
  activeUsageSearch(useUsages.getState())?.rerun?.();
}

interface UsagesPopupState {
  open: boolean;
  anchor: { x: number; y: number };
  symbol: string | null;
  groups: UsageGroup[];
  note: string | null;
  /** Shows those found so far while the search goes on. */
  loading: boolean;
  /** Where it searched, when the server can search beyond Project Files. */
  scope: UsageScope | null;
}

export const useUsagesPopup = create<UsagesPopupState>(() => ({
  open: false,
  anchor: { x: 0, y: 0 },
  symbol: null,
  groups: [],
  note: null,
  loading: false,
  scope: null,
}));

interface FetchedUsages {
  groups: UsageGroup[];
  note: string | null;
  librariesSkipped: boolean;
  librariesSearched?: boolean;
}

/** Locations whose lines are read to show these usages: not those the server gave along. */
function locationsToRead(locs: readonly Location[], classified: readonly ClassifiedReference[]): Location[] {
  const given = new Set(classified.filter((r) => r.text != null).map((r) => usageLocationKey(r.location)));
  return locs.filter((l) => !given.has(usageLocationKey(l)));
}

/** The `cached` lines, over those `read` has beyond them. */
function sparseLines(cached: ReadonlyMap<number, string>, read?: readonly string[] | null): string[] {
  const lines = read?.slice() ?? [];
  for (const [line, text] of cached) lines[line] = text;
  return lines;
}

interface TextOccurrenceResult {
  locs: Location[];
  lines: Map<string, Map<number, string>>;
  limitHit: boolean;
  cancelled: boolean;
}

const emptyTextOccurrences = (cancelled = false): TextOccurrenceResult => ({
  locs: [],
  lines: new Map(),
  limitHit: false,
  cancelled,
});

function textMatchesToLocations(files: readonly FileMatches[]): Pick<TextOccurrenceResult, "locs" | "lines"> {
  const locs: Location[] = [];
  const lines = new Map<string, Map<number, string>>();
  const seen = new Set<string>();
  for (const file of files) {
    const path = file.path;
    for (const match of file.matches) {
      if (match.textOffset === 0) {
        let fileLines = lines.get(path);
        if (!fileLines) lines.set(path, (fileLines = new Map()));
        if (!fileLines.has(match.line)) fileLines.set(match.line, match.text);
      }
      for (const [start, end] of match.ranges) {
        const col = match.textOffset + start;
        const endCol = match.textOffset + end;
        const key = `${path}:${match.line}:${col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        locs.push({ path, range: { start: { line: match.line, col }, end: { line: match.line, col: endCol } } });
      }
    }
  }
  return { locs, lines };
}

/** Whole-word, case-sensitive text occurrences across the project. */
async function textOccurrences(word: string | null, signal?: AbortSignal): Promise<TextOccurrenceResult> {
  if (!word) return emptyTextOccurrences();
  if (signal?.aborted) return emptyTextOccurrences(true);
  const request = nextRequestId();
  const files: FileMatches[] = [];
  try {
    const summary = await streamSearch(
      request,
      {
        pattern: word,
        isRegex: false,
        caseSensitive: true,
        wholeWord: true,
        include: [],
        exclude: [],
        scope: { kind: "project" },
        maxMatches: 0,
        context: "any",
        skipLargeFiles: true,
      },
      (file) => files.push(file),
      signal,
    );
    if (signal?.aborted || summary?.cancelled) return emptyTextOccurrences(true);
    if (!summary) return emptyTextOccurrences();
    return { ...textMatchesToLocations(files), limitHit: summary.limitHit, cancelled: false };
  } catch (e) {
    if (signal?.aborted || isCancelled(e)) return emptyTextOccurrences(true);
    // Text occurrences are supplementary: a server or host without text search must not fail Find Usages.
    console.debug("[usages] text occurrences", e);
    return emptyTextOccurrences();
  }
}

function mergeTextOccurrences(locs: readonly Location[], text: readonly Location[]): Location[] {
  const seen = new Set(locs.map((l) => `${l.path}:${l.range.start.line}:${l.range.start.col}`));
  const out = [...locs];
  for (const l of text) {
    const key = `${l.path}:${l.range.start.line}:${l.range.start.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

/**
 * The server's references across the project (files outside its analysis scope
 * included); when it is not ready or fails, the syntax fallback (an empty server
 * answer is respected). Without a fallback the server error stands. Without
 * `libraries`, Java's dependencies and JDK are not searched (Project Files); with it,
 * those found in the sources go to `onPartial` before the slower search for the rest.
 * Cancel with `commands.cancelRequest(request)`.
 */
export async function fetchUsages(
  c: CaretContext,
  request: RequestId = nextRequestId(),
  onPartial?: (found: FetchedUsages) => void,
  libraries = false,
  signal?: AbortSignal,
): Promise<FetchedUsages> {
  // Usage lines are read afresh: so are the files their syntax colours come from.
  clearLineTokens();
  const before = c.view?.state.doc;
  let locs: Location[];
  let classified: ClassifiedReference[] = [];
  let note: string | null = null;
  let librariesSkipped = false;
  let librariesSearched: boolean | undefined;
  await caretSynced(c);
  const indexed = await synchronizeDocumentIndexes(c.path, "usages");
  if (c.view && c.view.state.doc !== before) throw new IpcError({ kind: "cancelled", message: "", data: null });
  // Names the server doesn't connect (pytest fixtures): their provider answers instead.
  const contributed = await contributedUsages({ doc: c.doc, path: c.path, pos: { line: c.line, col: c.col } }, request);
  if (contributed) {
    const lines = await readLinesAt(contributed, request);
    return { groups: groupUsages(contributed, lines, []), note: null, librariesSkipped: false };
  }
  const textSearch =
    c.word && useFindUsagesOptions.getState().searchTextOccurrences ? textOccurrences(c.word, signal) : null;
  let settled = false;
  // Partial results repeat those found before: lines read from disk are kept for the search.
  const fromDisk = new Map<string, Map<number, string>>();
  let reading: Promise<unknown> | null = null;
  const readLines = (locs: readonly Location[], request?: RequestId) => {
    const unique = [...new Set(locs.map((l) => l.path))];
    // Virtual documents are read as before: their own requests are shared while in flight.
    const virtual = readManyFileLines(unique.filter(isVirtualUri));
    // One result at a time, so each reads only what those before it did not.
    const read = (reading ?? Promise.resolve()).then(async () => {
      const need = locs.filter((l) => {
        if (isVirtualUri(l.path)) return false;
        return !fromDisk.get(l.path)?.has(l.range.start.line);
      });
      // Already copied from their editors by this read, so not copied again below.
      const fromEditor = new Set(need.map((l) => l.path).filter((p) => editorsFor(p)[0]));
      const disk = readLinesAt(need, request).then((files) => {
        for (const l of need) {
          const text = files.get(l.path)?.[l.range.start.line];
          if (text !== undefined && !fromEditor.has(l.path) && !editorsFor(l.path)[0]) {
            let cached = fromDisk.get(l.path);
            if (!cached) fromDisk.set(l.path, (cached = new Map()));
            cached.set(l.range.start.line, text);
          }
        }
        return files;
      });
      // Awaited together, and nothing is awaited after: an editor closed in between would
      // leave its file without lines.
      const [files, virtualFiles] = await Promise.all([disk, virtual]);
      const out = new Map(virtualFiles);
      // An open editor's text is taken afresh: it may have changed since the last result.
      for (const p of unique) {
        if (virtualFiles.has(p)) continue;
        const editor = fromEditor.has(p) ? undefined : editorsFor(p)[0];
        const cached = fromEditor.has(p) ? undefined : fromDisk.get(p);
        if (editor) out.set(p, editor.view.state.doc.toJSON());
        else out.set(p, cached ? sparseLines(cached, files.get(p)) : (files.get(p) ?? null));
      }
      return out;
    });
    reading = read.catch(() => {});
    return read;
  };
  const channel = new Channel<References>();
  channel.onmessage = (refs) => {
    if (!onPartial) return;
    void readLines(locationsToRead(refs.locations, refs.classified ?? [])).then(
      (files) => {
        if (settled) return;
        onPartial({
          groups: groupUsages(refs.locations, files, refs.classified ?? []),
          note: refs.incomplete ? incompleteNote(refs.incomplete, c.word) : null,
          librariesSkipped: false,
          librariesSearched: refs.librariesSearched,
        });
      },
      // A read that fails here fails again, or succeeds, in the final read, which reports it.
      () => {},
    );
  };
  // Needs no request: looked up while the server searches.
  const overridden = overriddenMethods(c.path, c.doc, { line: c.line, col: c.col });
  try {
    const refs = await lspRequest(() =>
      commands.lspReferences(request, c.doc, { line: c.line, col: c.col }, false, true, libraries, channel),
    ).finally(() => {
      settled = true;
      // Partial results that come later are dropped; an older remote server's channel may keep this callback (and the cache).
      channel.onmessage = () => {};
    });
    locs = refs.locations;
    classified = refs.classified ?? [];
    librariesSkipped = refs.librariesSkipped ?? false;
    librariesSearched = refs.librariesSearched;
    if (refs.incomplete) note = incompleteNote(refs.incomplete, c.word);
    const inherited = await overriddenReferences(await overridden, (doc, at) =>
      lspRequest(() => commands.lspReferences(request, doc, at, false, true, libraries, new Channel())),
    );
    for (const r of inherited) {
      locs = locs.concat(r.locations);
      if (r.incomplete) note ??= incompleteNote(r.incomplete, c.word);
    }
    if (inherited.length) locs = dedupeLocations(locs);
  } catch (e) {
    if (isCancelled(e) || signal?.aborted) throw new IpcError({ kind: "cancelled", message: "cancelled" });
    let fb = null;
    try {
      fb = await syntaxUsages(c, request, signal);
    } catch (fe) {
      if (isCancelled(fe)) throw fe;
      console.debug("[syntax] usages fallback", fe);
    }
    if (!fb) throw e;
    locs = fb.locs;
    note = fb.note;
  }
  if (signal?.aborted) throw new IpcError({ kind: "cancelled", message: "cancelled" });
  const text = textSearch ? await textSearch : null;
  if (signal?.aborted || text?.cancelled) throw new IpcError({ kind: "cancelled", message: "cancelled" });
  if (text?.locs.length) locs = mergeTextOccurrences(locs, text.locs);
  if (!indexed) note ??= tx("May be incomplete: plugin indexes are still updating");
  const needed = locationsToRead(locs, classified);
  // The search's request only now that the server has answered: reusing it sooner would cancel the search.
  const files = await (reading ? readLines(needed, request) : readLinesAt(needed, request));
  if (text?.lines.size) {
    for (const [path, cached] of text.lines) {
      const existing = files.get(path);
      if (!existing) {
        files.set(path, sparseLines(cached));
        continue;
      }
      let copy: string[] | null = null;
      for (const [line, value] of cached) {
        if (existing[line] === undefined) {
          if (!copy) copy = existing.slice();
          copy[line] = value;
        }
      }
      if (copy) files.set(path, copy);
    }
  }
  return { groups: groupUsages(locs, files, classified), note, librariesSkipped, librariesSearched };
}

/** In-flight server requests: of tool window searches by search id, and of the popup. */
const inflight = new Map<number, { request: RequestId; abort: AbortController }>();
let popupRequest: RequestId | null = null;
let popupAbort: AbortController | null = null;
let popupSearch: {
  request: RequestId;
  caret: CaretContext;
  text: Text | undefined;
  libraries: boolean;
  result: Promise<void>;
} | null = null;

function cancelSearch(id: number) {
  const active = inflight.get(id);
  if (active === undefined) return;
  inflight.delete(id);
  active.abort.abort();
  void commands.cancelRequest(active.request).catch(() => {});
}

function cancelPopupRequest() {
  popupAbort?.abort();
  popupAbort = null;
  if (popupRequest !== null) void commands.cancelRequest(popupRequest).catch(() => {});
  popupRequest = null;
}

/** The window switched projects: results (and in-flight searches) of the previous one are dropped. */
export function resetUsages() {
  for (const id of [...inflight.keys()]) cancelSearch(id);
  cancelPopupRequest();
  useUsages.setState({ tabs: [], active: null });
  recentSearches = [];
  useUsagesPopup.setState({ open: false, symbol: null, groups: [], note: null, loading: false, scope: null });
  popupTarget = null;
}

export async function findUsages(c: CaretContext | null = caretContext()) {
  if (!c) {
    hint("Open a file to find usages");
    return;
  }
  const preferLibraries = useFindUsagesOptions.getState().scope === "libraries";
  await searchUsages(c, (fetch) => fetch(c), startsInLibraries(c.path) || preferLibraries, inJdtls(c.path));
}

/** A past Find Usages search, run again by Recent Find Usages. */
export interface RecentUsageSearch {
  path: string;
  line: number;
  col: number;
  symbol: string | null;
  libraries: boolean;
  widenable: boolean;
}

const MAX_RECENT = 10;
let recentSearches: RecentUsageSearch[] = [];

/** Recent Find Usages: the last searches, newest first, one per caret position. */
export const recentUsageSearches = (): readonly RecentUsageSearch[] => recentSearches;

/** Runs `search` again in a new tab, in its file's document whether or not an editor still has it open. */
export async function rerunRecentUsages(search: RecentUsageSearch) {
  const { path, line, col, symbol, libraries, widenable } = search;
  await searchUsages(
    { path, line, col, word: symbol },
    (fetch) =>
      withDocument(path, (doc) =>
        fetch({ doc, path, line, col, word: symbol, view: editorsFor(path)[0]?.view ?? null }),
      ),
    libraries,
    widenable,
  );
}

/** Runs `fetch` with the caret of a search: the editor's, or one in a document opened for each run. */
type InDocument = <T>(fetch: (c: CaretContext) => Promise<T>) => Promise<T>;

/** Usages left after the active file-set and read/write/import filters. */
function visibleSearchUsages(groups: readonly UsageGroup[], scope: UsageScope | null): Usage[] {
  const fileSet = currentUsageFileSet(scope);
  const options = useUsageAccessOptions.getState();
  if (fileSet === "all" && options.read && options.write && options.imports) return groups.flatMap((g) => g.usages);
  const roots = currentRoots();
  return groups.flatMap((g) => filterUsageAccess(g.usages, options, fileSet, roots));
}

/** Removes a search's tab after navigating to its single usage, restoring a tab it replaced; never closes pinned tabs. */
function dropSkippedUsageTab(id: number, restore?: UsageSearch) {
  let hidden = false;
  useUsages.setState((s) => {
    const i = s.tabs.findIndex((t) => t.id === id);
    if (i < 0) return s;
    const ours = s.tabs[i]!;
    if (ours.pinned) return s;
    if (restore) {
      return {
        tabs: s.tabs.map((t) => (t === ours ? restore : t)),
        active: s.active === id ? restore.id : s.active,
      };
    }
    const tabs = s.tabs.filter((t) => t !== ours);
    const active = s.active === id ? (tabs[Math.min(i, tabs.length - 1)]?.id ?? null) : s.active;
    if (!tabs.length) hidden = true;
    return { tabs, active };
  });
  if (hidden) {
    try {
      toolWindowService().hide("usages", { removeFromStripe: true });
    } catch {
      // Workbench not ready (tests).
    }
  }
}

/** Searches the usages at `c` into the tool window. */
async function searchUsages(
  c: Pick<CaretContext, "path" | "line" | "col" | "word">,
  inDocument: InDocument,
  libraries: boolean,
  widenable: boolean,
) {
  const here = (r: RecentUsageSearch) => r.path === c.path && r.line === c.line && r.col === c.col;
  // `widenable`: an earlier run of this search skipped the libraries.
  const run = async (prev: number | null, libraries: boolean, widenable: boolean) => {
    recentSearches = [
      { path: c.path, line: c.line, col: c.col, symbol: c.word, libraries, widenable },
      ...recentSearches.filter((r) => !here(r)),
    ].slice(0, MAX_RECENT);
    const id = ++searchSeq;
    const base = {
      id,
      symbol: c.word,
      rerun: () => void run(id, libraries, widenable),
      searchLibraries: () => void run(id, true, true),
      searchProject: () => void run(id, false, true),
    };
    const scope: UsageScope | null = widenable ? (libraries ? "libraries" : "project") : null;
    const loading = { ...base, loading: true, groups: [], error: null, note: null, scope };
    const before = useUsages.getState();
    const restoreTab =
      prev === null && !useUsagesOptions.getState().openInNewTab
        ? before.tabs.find((t) => t.id === before.active && !t.pinned)
        : undefined;
    if (prev !== null) cancelSearch(prev);
    if (prev === null || !replaceUsageTab(prev, loading)) openUsageTab(loading);
    toolWindowService().show("usages");
    const request = nextRequestId();
    const abort = new AbortController();
    inflight.set(id, { request, abort });
    try {
      const found = await foreground(() =>
        inDocument((caret) =>
          fetchUsages(
            caret,
            request,
            (found) => {
              if (inflight.get(id)?.request !== request) return;
              const scope = searchedScope(libraries, found, widenable);
              replaceUsageTab(id, {
                ...loading,
                groups: found.groups,
                note: found.note,
                scope: scope ?? loading.scope,
              });
            },
            libraries,
            abort.signal,
          ),
        ),
      );
      if (inflight.get(id)?.request !== request) return;
      const scope = searchedScope(libraries, found, widenable);
      const finished = { ...base, loading: false, groups: found.groups, error: null, note: found.note, scope };
      if (useFindUsagesOptions.getState().skipSingle) {
        const visible = visibleSearchUsages(found.groups, scope);
        if (visible.length === 1) {
          const tab = useUsages.getState().tabs.find((t) => t.id === id);
          if (!tab) return;
          if (tab.pinned) replaceUsageTab(id, finished);
          else dropSkippedUsageTab(id, restoreTab);
          try {
            await openLocation(visible[0]!.path, visible[0]!.line, visible[0]!.col);
          } catch (e) {
            reportError(e);
          }
          return;
        }
      }
      replaceUsageTab(id, finished);
    } catch (e) {
      // Cancelled here (closed tab, rerun): a newer state already replaced it.
      if (isCancelled(e) && !inflight.has(id)) return;
      const message = e instanceof Error ? e.message : String(e);
      if (!replaceUsageTab(id, { ...base, loading: false, groups: [], error: message, note: null })) return;
      reportError(e);
    } finally {
      if (inflight.get(id)?.request === request) inflight.delete(id);
    }
  };
  await run(null, libraries, widenable);
}

/**
 * Shows already-found usages in the tool window (Safe Delete's "View Usages").
 * Ignores malformed arguments.
 */
export async function showUsageResults(arg: unknown) {
  const a = (arg ?? {}) as {
    symbol?: unknown;
    locations?: unknown;
    classified?: ClassifiedReference[];
    note?: unknown;
  };
  if (!Array.isArray(a.locations)) return;
  const locs = a.locations as Location[];
  const symbol = typeof a.symbol === "string" ? a.symbol : null;
  const id = ++searchSeq;
  const base = { id, symbol, rerun: null };
  openUsageTab({ ...base, loading: true, groups: [], error: null, note: null });
  toolWindowService().show("usages");
  clearLineTokens();
  const files = await readLinesAt(locs);
  replaceUsageTab(id, {
    ...base,
    loading: false,
    groups: groupUsages(locs, files, a.classified),
    error: null,
    note: typeof a.note === "string" ? a.note : null,
  });
}

export function dismissUsagesPopup() {
  cancelPopupRequest();
  useUsagesPopup.setState({ open: false, loading: false });
}

/** How long Show Usages waits for all usages before it opens with those found so far. */
const EARLY_POPUP_DELAY_MS = 300;
/** How long the hint after Show Usages stays (and invoking it again widens its search). */
const HINT_MS = 4000;

/**
 * What the popup, or the hint after it, shows usages of: invoked again meanwhile, Show
 * Usages searches it in Project and Libraries, wherever the caret is now.
 */
let popupTarget: { c: CaretContext; widenable: boolean; hintUntil: number } | null = null;

function widenableTarget() {
  const popup = useUsagesPopup.getState();
  const t = popupTarget;
  return t?.widenable && ((popup.open && popup.scope === "project") || Date.now() < t.hintUntil) ? t : null;
}

/** The popup takes focus from a diff pane: a second Show Usages must still be enabled there. */
useUsagesPopup.subscribe((s) =>
  setContext("usagesWidenable", s.open && s.scope === "project" && !!popupTarget?.widenable),
);

/** Whether the server at `path` can widen a search to Project and Libraries. */
export function canWidenUsagesAt(path: string | null | undefined): boolean {
  return !!path && (inJdtls(path) || isLibraryPath(path));
}

/** Whether the dialog opened from the current popup/search/editor may offer Project and Libraries. */
export function currentUsagesAllowLibraries(): boolean {
  const popup = useUsagesPopup.getState();
  if (popup.open) return popup.scope !== null;
  const active = activeUsageSearch(useUsages.getState());
  if (active) return active.scope !== null;
  if (useFindUsagesOptions.getState().scope === "libraries") return true;
  return canWidenUsagesAt(caretContext()?.path);
}

export async function showUsagesPopup(c: CaretContext | null = caretContext()) {
  const target = widenableTarget();
  if (target) {
    await searchPopup(target.c, true, true);
    return;
  }
  if (!c) {
    hint("Open a file to show usages");
    return;
  }
  const preferLibraries = useFindUsagesOptions.getState().scope === "libraries";
  await searchPopup(c, startsInLibraries(c.path) || preferLibraries, inJdtls(c.path));
}

/** The popup's scope chooser: searches its symbol again in `scope`. */
export function setUsagesPopupScope(scope: UsageScope, force = false) {
  const target = popupTarget;
  if (!target || (!force && scope === useUsagesPopup.getState().scope)) return;
  void searchPopup(target.c, scope === "libraries", target.widenable);
}

/** Re-runs the Show Usages search after Find Usages Settings changed, reopening the popup. */
export function rerunShownUsagesPopup(scope?: FindUsagesScope) {
  const target = popupTarget;
  const chosen = scope ?? useFindUsagesOptions.getState().scope;
  if (target) {
    void searchPopup(target.c, chosen === "libraries", target.widenable);
    return;
  }
  const popup = useUsagesPopup.getState();
  if (popup.open) {
    const libraries = chosen === "libraries";
    if (libraries !== (popup.scope === "libraries")) setUsagesPopupScope(libraries ? "libraries" : "project", true);
    else setUsagesPopupScope(popup.scope === "libraries" ? "libraries" : "project", true);
  }
}

function searchPopup(c: CaretContext, libraries: boolean, widenable: boolean): Promise<void> {
  const text = c.view?.state.doc;
  if (
    popupSearch &&
    popupSearch.request === popupRequest &&
    popupSearch.libraries === libraries &&
    popupSearch.text === text &&
    popupSearch.caret.doc === c.doc &&
    popupSearch.caret.line === c.line &&
    popupSearch.caret.col === c.col
  ) {
    return popupSearch.result;
  }
  const request = nextRequestId();
  const result = runPopupSearch(c, libraries, widenable, request).finally(() => {
    if (popupSearch?.request === request) popupSearch = null;
  });
  popupSearch = { request, caret: c, text, libraries, result };
  return result;
}

async function runPopupSearch(c: CaretContext, libraries: boolean, widenable: boolean, request: RequestId) {
  // Set from the start: the scope chooser can switch while this search goes on.
  popupTarget = { c, widenable, hintUntil: 0 };
  const reopened = useUsagesPopup.getState().open;
  if (reopened) useUsagesPopup.setState({ loading: true, scope: libraries ? "libraries" : "project" });
  cancelPopupRequest();
  const abort = new AbortController();
  popupRequest = request;
  popupAbort = abort;
  // Opened while the search goes on when it takes a while, with the usages found so far;
  // once it showed some, it stays open, even when they were all. A search that ends with
  // none or one closes a popup that showed none yet and answers with the hint or the jump.
  let early = false;
  let shown = false;
  let found: FetchedUsages | null = null;
  // Until the popup or the answer shows (a reopened popup has its own spinner).
  const pending = !reopened && c.view ? showPendingHint(c.view, "Searching for usages…") : () => {};
  const openEarly = () => {
    if (popupRequest !== request) return;
    pending();
    if (!early && !reopened)
      useUsagesPopup.setState({ open: true, anchor: caretPoint(true, c.view ?? undefined), symbol: c.word });
    early = true;
    shown ||= !!found;
    const so = found ?? { groups: [], note: null };
    // The scope searched: the chooser can have switched a widenable search back to Project Files.
    const scope = widenable ? (libraries ? "libraries" : "project") : null;
    useUsagesPopup.setState({ groups: so.groups, note: so.note, loading: true, scope });
  };
  const timer = setTimeout(openEarly, EARLY_POPUP_DELAY_MS);
  const again = shortcutLabel("find.showUsages");
  try {
    const result = await foreground(() =>
      fetchUsages(
        c,
        request,
        (partial) => {
          if (!usageCount(partial.groups)) return;
          found = partial;
          // The scope chooser can leave the libraries while they are still searched.
          if (partial.librariesSearched && popupRequest === request) {
            widenable = true;
            popupTarget = { c, widenable, hintUntil: 0 };
          }
          if (early) openEarly();
        },
        libraries,
        abort.signal,
      ),
    ).finally(() => {
      clearTimeout(timer);
      pending();
    });
    if (popupRequest !== request) return;
    const { groups, note } = result;
    const scope = searchedScope(libraries, result, widenable);
    popupTarget = { c, widenable: widenable || scope !== null, hintUntil: 0 };
    const fileSet = currentUsageFileSet(scope);
    const roots = currentRoots();
    const inSet =
      fileSet === "all"
        ? groups
        : groups
            .map((g) => ({ ...g, usages: filterUsageAccess(g.usages, ALL_ACCESS, fileSet, roots) }))
            .filter((g) => g.usages.length > 0);
    const total = usageCount(inSet);
    if (shown || reopened || total > 1) {
      if (!early && !reopened)
        useUsagesPopup.setState({ open: true, anchor: caretPoint(true, c.view ?? undefined), symbol: c.word });
      useUsagesPopup.setState({ groups, note, loading: false, scope });
      return;
    }
    if (early) useUsagesPopup.setState({ open: false, loading: false });
    // As in IDEA, the hint offers to widen the search, which Show Usages does while it shows.
    const widen = scope === "project" && again !== "" && fileSet === "all";
    if (widen) popupTarget.hintUntil = Date.now() + HINT_MS;
    // The count and scope, for tests: the hint is the whole answer.
    const counted: Record<string, string> = scope ? { usages: String(total), scope } : { usages: String(total) };
    if (!total) {
      if (fileSet === "production") hint("No usages found in Project Production Files", "info", counted, c.view);
      else if (fileSet === "test") hint("No usages found in Project Test Files", "info", counted, c.view);
      else if (widen)
        hint(
          `No usages found in Project Files. Press ${again} again to search in 'Project and Libraries'`,
          "info",
          counted,
          c.view,
        );
      else if (scope === "project") hint("No usages found in Project Files", "info", counted, c.view);
      else {
        const none = c.word ? `No usages of '${c.word}' found` : "No usages found";
        hint(note ? `${none}. ${note}` : none, "info", counted, c.view);
      }
      return;
    }
    // IDEA jumps to the only usage and says so in the target editor.
    const u = inSet[0]!.usages[0]!;
    await openLocation(u.path, u.line, u.col);
    if (fileSet === "production") hint("Only one usage in Project Production Files", "info", counted);
    else if (fileSet === "test") hint("Only one usage in Project Test Files", "info", counted);
    else if (widen)
      hint(
        `Only one usage in Project Files. Press ${again} again to search in 'Project and Libraries'`,
        "info",
        counted,
      );
    else if (scope === "libraries") hint("Only one usage in Project and Libraries", "info", counted);
    else hint("Only one usage in Project Files", "info", counted);
  } catch (e) {
    if (popupRequest !== request) return;
    if (early && !shown && !reopened) useUsagesPopup.setState({ open: false, loading: false });
    else if (early || reopened) useUsagesPopup.setState({ loading: false });
    if (!isCancelled(e)) reportError(e);
  } finally {
    if (popupRequest === request) {
      popupRequest = null;
      popupAbort = null;
    }
  }
}

function usageLocationKey(l: Location): string {
  return JSON.stringify([l.path, l.range.start.line, l.range.start.col, l.range.end.line, l.range.end.col]);
}
