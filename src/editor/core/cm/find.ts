/**
 * Find / Replace in file. Matching uses @codemirror/search's query + commands, with
 * Replace in Files' regex templates (src/platform/replacement.ts); the bar itself is a React component
 * (view/FindBar.tsx). Highlighting is ours because CodeMirror only highlights
 * while its own panel is open. Match positions found by the bar's counter are
 * kept in `findMarks` for the overview lane. The search context (comments /
 * string literals), excluded matches and "Search In Changes" (a diff's changed
 * ranges) filter matches through the query's `test`, so CodeMirror's own commands
 * honour them too.
 */
import {
  EditorSelection,
  Facet,
  Prec,
  StateEffect,
  StateField,
  type ChangeDesc,
  type EditorState,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  showTooltip,
  ViewPlugin,
  type DecorationSet,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import {
  SearchQuery,
  findNext as cmFindNext,
  getSearchQuery,
  replaceAll as cmReplaceAll,
  search,
  setSearchQuery,
} from "@codemirror/search";
import { scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { tx } from "@/platform/i18n";
import type { LineMatch } from "@/platform/ipc";
import {
  changesCase,
  expandReplacement,
  literalReplacement,
  parseReplacement,
  type Replacement,
} from "@/platform/replacement";
import { contextAccepts, preserveCase, type SearchContext } from "@/platform/search";
import { literalKindAt, literalsExtension } from "./literals";
import styles from "./FindPreview.module.css";

export const setFindOpen = StateEffect.define<boolean>();
export const setFindMarks = StateEffect.define<number[]>();
export const setReplacePreview = StateEffect.define<boolean | null>();

/** "In Selection": the range Find / Replace is limited to (IDEA's selection scope). */
export interface FindScope {
  from: number;
  to: number;
}
export const setFindScope = StateEffect.define<FindScope | null>();

/** Maps a scope through edits; replacing text at either edge keeps it inside, typing next to it doesn't grow it. */
export function mapScope(scope: FindScope, changes: ChangeDesc): FindScope | null {
  const from = changes.mapPos(scope.from, 1);
  const to = Math.max(from, changes.mapPos(scope.to, -1));
  return to > from ? { from, to } : null;
}

const scopeDeco = Decoration.mark({ class: "cm-openidea-findScope" });

export const findScope = StateField.define<FindScope | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setFindScope)) return e.value;
      if (e.is(setFindOpen) && !e.value) return null;
    }
    return v && tr.docChanged ? mapScope(v, tr.changes) : v;
  },
  // Lowest precedence: the scope's mark wraps the match marks, which stay visible inside it.
  provide: (f) =>
    Prec.lowest(
      EditorView.decorations.from(f, (s) => (s ? Decoration.set([scopeDeco.range(s.from, s.to)]) : Decoration.none)),
    ),
});

/** IDEA's Exclude: matches skipped by Next / Previous and Replace All until the query changes. */
export const toggleFindExcluded = StateEffect.define<FindScope>();

export const findExcluded = StateField.define<readonly FindScope[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setSearchQuery) || (e.is(setFindOpen) && !e.value)) v = [];
      else if (e.is(toggleFindExcluded)) {
        const { from, to } = e.value;
        v = v.some((x) => x.from === from && x.to === to)
          ? v.filter((x) => x.from !== from || x.to !== to)
          : [...v, { from, to }];
      }
    }
    if (!tr.docChanged || !v.length) return v;
    return v
      .map((x) => ({ from: tr.changes.mapPos(x.from, 1), to: tr.changes.mapPos(x.to, -1) }))
      .filter((x) => x.to > x.from);
  },
});

export function isExcluded(state: EditorState, from: number, to: number): boolean {
  return (state.field(findExcluded, false) ?? []).some((x) => x.from === from && x.to === to);
}

/**
 * The changed ranges of a diff pane, for "Search In Changes"; editors outside a diff have none.
 * Called per match, so providers read state the diff already keeps.
 */
export const findChangedRanges = Facet.define<
  (state: EditorState) => readonly FindScope[],
  ((state: EditorState) => readonly FindScope[]) | null
>({ combine: (values) => values[0] ?? null });

function inChangedRange(state: EditorState, from: number, to: number): boolean {
  const ranges = state.facet(findChangedRanges)?.(state) ?? [];
  return ranges.some((r) => r.from <= from && to <= r.to);
}

type MatchTest = (match: string, state: EditorState, from: number, to: number) => boolean;
const tests = new Map<string, MatchTest>();

/** One stable test per filter, so equal options give equal queries (`SearchQuery.eq`). */
function testFor(context: SearchContext, inChanges: boolean): MatchTest {
  const key = `${context}:${inChanges}`;
  let test = tests.get(key);
  if (!test) {
    test = (_match, state, from, to) =>
      !isExcluded(state, from, to) &&
      (!inChanges || inChangedRange(state, from, to)) &&
      (context === "any" || contextAccepts(context, literalKindAt(state, from)));
    tests.set(key, test);
  }
  return test;
}

function scopeOf(state: EditorState): FindScope {
  return state.field(findScope, false) ?? { from: 0, to: state.doc.length };
}

/** The language's extra word characters at the main selection, as CodeMirror's whole-word test reads them. */
function wordCharsAt(state: EditorState): string {
  return state.languageDataAt<string>("wordChars", state.selection.main.head)[0] ?? "";
}

export const findOpen = StateField.define<boolean>({
  create: () => false,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setFindOpen)) return e.value;
    return v;
  },
});

/** Shared empty list for find marks, so empty fields compare equal without allocating. */
export const NO_MARKS: number[] = [];

/** Start offsets of (up to MAX_COUNT) matches, for the overview lane. */
export const findMarks = StateField.define<number[]>({
  create: () => [],
  update(v, tr) {
    for (const e of tr.effects) {
      if (e.is(setFindMarks)) return e.value;
      if (e.is(setFindOpen) && !e.value) return [];
    }
    if (tr.docChanged && v.length) return v.map((p) => tr.changes.mapPos(p));
    return v;
  },
  provide: (f) =>
    scrollbarMarks.compute([f], (s): readonly ScrollbarMark[] =>
      s.field(f).map((from) => ({ from, color: "var(--warning)", kind: "thin" as const })),
    ),
});

const matchDeco = Decoration.mark({ class: "cm-openidea-findMatch" });
const currentDeco = Decoration.mark({ class: "cm-openidea-findMatch cm-openidea-findMatch-current" });
const excludedDeco = Decoration.mark({ class: "cm-openidea-findExcluded" });
const MAX_VISIBLE = 2000;

type VisibleHighlights = { matches: readonly FindScope[]; excluded: readonly FindScope[] };

function collectHighlights(view: EditorView): VisibleHighlights | null {
  const state = view.state;
  if (!state.field(findOpen, false)) return null;
  const query = getSearchQuery(state);
  if (!query.valid) return null;
  const scope = scopeOf(state);
  const matches: FindScope[] = [];
  let n = 0;
  for (const { from, to } of view.visibleRanges) {
    const a = Math.max(scope.from, from - 500);
    const b = Math.min(scope.to, to + 500);
    if (a >= b) continue;
    for (const m of scopedMatches(state, query, { from: a, to: b }, Math.min(state.doc.length, to + 500))) {
      if (n++ >= MAX_VISIBLE) break;
      if (m.to === m.from) continue;
      matches.push({ from: m.from, to: m.to });
    }
  }
  const excluded = (state.field(findExcluded, false) ?? []).filter((x) => x.from >= scope.from && x.to <= scope.to);
  return { matches, excluded };
}

function buildHighlights(
  collected: VisibleHighlights | null,
  main: { readonly from: number; readonly to: number },
): DecorationSet {
  if (!collected) return Decoration.none;
  const ranges = collected.matches.map((m) =>
    (m.from === main.from && m.to === main.to ? currentDeco : matchDeco).range(m.from, m.to),
  );
  for (const x of collected.excluded) ranges.push(excludedDeco.range(x.from, x.to));
  return Decoration.set(ranges, true);
}

const findHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private main: { readonly from: number; readonly to: number };
    private collected: VisibleHighlights | null;

    constructor(view: EditorView) {
      this.main = view.state.selection.main;
      this.collected = collectHighlights(view);
      this.decorations = buildHighlights(this.collected, this.main);
    }

    update(u: ViewUpdate) {
      const query = getSearchQuery(u.state);
      const rescanned =
        u.docChanged ||
        u.viewportChanged ||
        u.startState.field(findOpen, false) !== u.state.field(findOpen, false) ||
        getSearchQuery(u.startState) !== query ||
        u.startState.field(findScope, false) !== u.state.field(findScope, false) ||
        u.startState.field(findExcluded, false) !== u.state.field(findExcluded, false) ||
        (!isPlainQuery(query) && u.selectionSet) ||
        (u.selectionSet && query.wholeWord && wordCharsAt(u.startState) !== wordCharsAt(u.state));
      if (rescanned) {
        this.main = u.state.selection.main;
        this.collected = collectHighlights(u.view);
        this.decorations = buildHighlights(this.collected, this.main);
        return;
      }
      if (!u.selectionSet) return;
      const main = u.state.selection.main;
      const oldMain = this.main;
      if (oldMain.from === main.from && oldMain.to === main.to) return;
      this.main = main;
      if (!this.collected) return;
      const wasCurrent = this.collected.matches.some((r) => r.from === oldMain.from && r.to === oldMain.to);
      const isCurrent = this.collected.matches.some((r) => r.from === main.from && r.to === main.to);
      if (!wasCurrent && !isCurrent) return;
      this.decorations = buildHighlights(this.collected, main);
    }
  },
  { decorations: (v) => v.decorations },
);

export function findExtension(): Extension {
  return [
    search({
      top: true,
      scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }),
    }),
    findOpen,
    findScope,
    findExcluded,
    findMarks,
    replacePreview,
    literalsExtension,
    Prec.highest(findHighlighter),
  ];
}

export interface FindOptions {
  search: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  replace: string;
  /** IDEA's search scope filter: anywhere, only / except comments and string literals. */
  context?: SearchContext;
  /** Replace keeps the case of each occurrence. */
  preserveCase?: boolean;
}

/** A bar's query: its options, plus filters that belong to what it searches rather than the last search. */
export interface FindQueryOptions extends FindOptions {
  /** Only matches inside a diff's changed ranges (`findChangedRanges`). */
  inChanges?: boolean;
}

/** The characters a regular expression treats as syntax (`-` only inside a class, which never opens here). */
const REGEX_SYNTAX = /[\\^$.*+?()[\]{}|/]/g;

/** What CodeMirror's replace commands ask for each replacement text. */
interface Replacer {
  getReplacement(m: Match): string;
}

const createReplacer = (SearchQuery.prototype as unknown as { create(this: SearchQuery): Replacer }).create;

/** A query whose replacement is read as Replace in Files reads it, not by CodeMirror. */
class FindQuery extends SearchQuery {
  private parsed: Replacement | undefined;

  get replacement(): Replacement {
    return (this.parsed ??= this.valid ? parseReplacement(this.replace, this.search) : { parts: [] });
  }

  create(): Replacer {
    const replacer = createReplacer.call(this);
    replacer.getReplacement = (m) => this.replacementFor(m);
    return replacer;
  }

  replacementFor(m: Match): string {
    const { replacement } = this;
    if (replacement.error !== undefined) throw new Error(replacement.error);
    return expandReplacement(replacement.parts, m.match!);
  }
}

/** A find query whose test reads only the excluded field, so its scans can be reused for the same inputs. */
function isPlainQuery(query: SearchQuery): query is FindQuery {
  return query instanceof FindQuery && query.test === testFor("any", false);
}

export function makeQuery(o: FindQueryOptions) {
  // CodeMirror compares a plain-text query one character at a time; the same text as an escaped
  // regular expression runs on the engine's matcher, over 20× faster in a large file, so every
  // keystroke in the bar stays responsive. Its replacement is escaped to stay literal too.
  return new FindQuery({
    search: o.regexp ? o.search : o.search.replace(REGEX_SYNTAX, "\\$&"),
    // Plain-text search is literal (`\n` is not a newline), as in IDEA.
    literal: !o.regexp,
    caseSensitive: o.caseSensitive,
    wholeWord: o.wholeWord,
    regexp: true,
    replace: o.regexp ? o.replace : literalReplacement(o.replace),
    test: testFor(o.context ?? "any", !!o.inChanges),
  });
}

/** Why Replace can't use the replacement of `o`, or null. */
export function replacementError(o: FindOptions): string | null {
  if (!o.regexp || !o.search || !regexValid(o.search)) return null;
  return parseReplacement(o.replace, o.search).error ?? null;
}

export function setQuery(view: EditorView, o: FindQueryOptions) {
  const q = makeQuery(o);
  if (q.eq(getSearchQuery(view.state))) return;
  view.dispatch({ effects: setSearchQuery.of(q) });
}

export function regexValid(source: string): boolean {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

export const MAX_COUNT = 9_999;

/**
 * The query's matches that end in `scope`, as IntelliJ's `SearchResults.findInRange` finds them: the
 * cursor reads the text past the scope, so `$`, `\b`, whole words and lookaheads at its end see what
 * really follows. A query that never matches after the scope reads to `readTo`, the end of the file by
 * default.
 */
function* scopedMatches(
  state: EditorState,
  query: SearchQuery,
  scope: FindScope,
  readTo = state.doc.length,
): Generator<Match> {
  const cursor = query.getCursor(state, scope.from, Math.max(scope.to, readTo));
  for (let r = cursor.next(); !r.done; r = cursor.next()) {
    // Matches don't overlap, so none after this one ends in the scope either.
    if (r.value.to > scope.to) return;
    yield r.value as Match;
  }
}

interface MatchScan {
  starts: number[];
  ends: number[];
  capped: boolean;
}

interface CountScan extends MatchScan {
  doc: EditorState["doc"];
  scopeFrom: number;
  scopeTo: number;
  excluded: readonly FindScope[] | undefined;
  wordChars: string;
}

const COUNT_BUDGET_MS = 30;
const countScans = new WeakMap<FindQuery, CountScan>();

function scanMatches(state: EditorState, query: SearchQuery, scope: FindScope, budgetMs: number): MatchScan {
  const t0 = performance.now();
  const starts: number[] = [];
  const ends: number[] = [];
  let capped = false;
  for (const m of scopedMatches(state, query, scope)) {
    starts.push(m.from);
    ends.push(m.to);
    if (starts.length >= MAX_COUNT || (starts.length % 256 === 0 && performance.now() - t0 > budgetMs)) {
      capped = true;
      break;
    }
  }
  return { starts, ends, capped };
}

function startIndexAt(starts: readonly number[], from: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = starts[mid]!;
    if (from < start) hi = mid - 1;
    else if (from > start) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** Counts matches (capped) and the 1-based index of the selected one. */
export function countMatches(
  state: EditorState,
  budgetMs = COUNT_BUDGET_MS,
): { total: number; current: number; capped: boolean; starts: number[] } {
  const query = getSearchQuery(state);
  if (!query.valid) return { total: 0, current: 0, capped: false, starts: [] };
  const scope = scopeOf(state);
  let scan: MatchScan;
  if (isPlainQuery(query) && budgetMs === COUNT_BUDGET_MS) {
    const excluded = state.field(findExcluded, false);
    const wordChars = query.wholeWord ? wordCharsAt(state) : "";
    const cached = countScans.get(query);
    if (
      cached &&
      cached.doc === state.doc &&
      cached.scopeFrom === scope.from &&
      cached.scopeTo === scope.to &&
      cached.excluded === excluded &&
      cached.wordChars === wordChars
    ) {
      scan = cached;
    } else {
      const fresh: CountScan = {
        doc: state.doc,
        scopeFrom: scope.from,
        scopeTo: scope.to,
        excluded,
        wordChars,
        ...scanMatches(state, query, scope, budgetMs),
      };
      countScans.set(query, fresh);
      scan = fresh;
    }
  } else {
    scan = scanMatches(state, query, scope, budgetMs);
  }
  const main = state.selection.main;
  const index = startIndexAt(scan.starts, main.from);
  const current = index >= 0 && scan.ends[index] === main.to ? index + 1 : 0;
  return { total: scan.starts.length, current, capped: scan.capped, starts: scan.starts };
}

// --- commands (limited to the scope when there is one) ---------------------------

interface Match {
  from: number;
  to: number;
  match?: RegExpExecArray;
}

function matchesIn(state: EditorState, limit = Infinity): Match[] {
  const query = getSearchQuery(state);
  if (!query.valid) return [];
  const scope = scopeOf(state);
  const out: Match[] = [];
  for (const m of scopedMatches(state, query, scope)) {
    if (out.length >= limit) break;
    out.push(m);
  }
  return out;
}

function selectMatch(view: EditorView, m: Match) {
  view.dispatch({
    selection: EditorSelection.single(m.from, m.to),
    effects: EditorView.scrollIntoView(EditorSelection.range(m.from, m.to), { y: "center" }),
    userEvent: "select.search",
  });
}

function step(view: EditorView, forward: boolean): boolean {
  const ms = matchesIn(view.state);
  if (!ms.length) return false;
  const { from, to } = view.state.selection.main;
  const m = forward
    ? (ms.find((x) => x.from >= to && !(x.from === from && x.to === to)) ?? ms[0]!)
    : ([...ms].reverse().find((x) => x.to <= from && !(x.from === from && x.to === to)) ?? ms[ms.length - 1]!);
  selectMatch(view, m);
  return true;
}

/** The query Replace can use: not with a replacement that names a group the pattern lacks. */
function replaceQuery(state: EditorState): FindQuery | null {
  const query = getSearchQuery(state);
  return query instanceof FindQuery && query.valid && query.replacement.error === undefined ? query : null;
}

export function findNext(view: EditorView, { includeCurrent = false } = {}): boolean {
  const { state } = view;
  if (state.field(findScope, false)) return step(view, true);
  const query = getSearchQuery(state);
  if (!query.valid) return false;
  const main = state.selection.main;
  if (query.literal) return cmFindNext(view);

  // A zero-width match ends where it starts. Let the cursor advance past it, including over surrogate pairs.
  const cursor = query.getCursor(state, main.to);
  let next = cursor.next();
  if (!includeCurrent && !next.done && next.value.from === main.from && next.value.to === main.to) next = cursor.next();
  // CodeMirror's wrap truncates the line at the caret, so even a fresh query can find a spurious `$`.
  if (next.done) next = query.getCursor(state).next();
  if (next.done) return false;
  selectMatch(view, next.value);
  return true;
}

/** Scan forwards once. Cutting the search text at the caret would create a false end of line for `$`. */
export function findPrevious(view: EditorView): boolean {
  const { state } = view;
  if (state.field(findScope, false)) return step(view, false);
  const query = getSearchQuery(state);
  if (!query.valid) return false;
  const { from, to } = state.selection.main;
  let previous: Match | null = null;
  let wrapped: Match | null = null;
  for (const m of scopedMatches(state, query, scopeOf(state))) {
    if (m.to > from && previous) break;
    if (m.from === from && m.to === to) continue;
    if (m.to <= from) {
      previous = m;
      if (m.to === from) break;
    } else wrapped = m;
  }
  const match = previous ?? wrapped;
  if (!match) return false;
  selectMatch(view, match);
  return true;
}

/** The text replacing `m`, keeping its case when `preserve` is set and the replacement doesn't change it. */
function insertFor(state: EditorState, query: FindQuery, m: Match, preserve: boolean): string {
  const insert = query.replacementFor(m);
  const { replacement } = query;
  if (replacement.error === undefined && changesCase(replacement.parts)) return insert;
  return preserve ? preserveCase(state.sliceDoc(m.from, m.to), insert) : insert;
}

interface PreviewScan {
  doc: EditorState["doc"];
  query: FindQuery;
  scopeFrom: number;
  scopeTo: number;
  excluded: readonly FindScope[] | undefined;
  wordChars: string;
  preserve: boolean;
  start: number;
  matches: Match[];
  iter: Generator<Match>;
  done: boolean;
}

let previewScan: PreviewScan | null = null;

function matchIndexAt(matches: readonly Match[], from: number): number {
  let lo = 0;
  let hi = matches.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const match = matches[mid]!;
    if (from < match.from) hi = mid - 1;
    else if (from > match.from) lo = mid + 1;
    else return mid;
  }
  return -1;
}

function tooltipFor(state: EditorState, query: FindQuery, match: Match, preserve: boolean): Tooltip | null {
  const text = insertFor(state, query, match, preserve);
  return text !== query.replace ? replacementTooltip(match.from, text) : null;
}

function previewAtSelection(state: EditorState, preserve: boolean): Tooltip | null {
  const query = replaceQuery(state);
  const { from, to } = state.selection.main;
  const scope = state.field(findScope, false);
  if (!query || state.readOnly || from === to) return null;
  if (scope && (from < scope.from || to > scope.to)) return null;

  // Replace Next starts at the selection in the unscoped CodeMirror path. The
  // scoped and preserve-case paths use the non-overlapping matches in the scope.
  const start = scope?.from ?? (preserve ? 0 : from);
  const scopeFrom = scope?.from ?? -1;
  const scopeTo = scope?.to ?? -1;
  const excluded = state.field(findExcluded, false);
  const wordChars = query.wholeWord ? wordCharsAt(state) : "";
  let scan: PreviewScan | null = null;
  if (isPlainQuery(query)) {
    const cached = previewScan;
    if (
      cached &&
      cached.doc === state.doc &&
      cached.query === query &&
      cached.scopeFrom === scopeFrom &&
      cached.scopeTo === scopeTo &&
      cached.excluded === excluded &&
      cached.wordChars === wordChars &&
      cached.preserve === preserve &&
      cached.start === start
    ) {
      scan = cached;
    } else {
      scan = {
        doc: state.doc,
        query,
        scopeFrom,
        scopeTo,
        excluded,
        wordChars,
        preserve,
        start,
        matches: [],
        iter: scopedMatches(state, query, { from: start, to: scope?.to ?? state.doc.length }),
        done: false,
      };
      previewScan = scan;
    }
  }
  if (scan) {
    const index = matchIndexAt(scan.matches, from);
    if (index >= 0) {
      const match = scan.matches[index]!;
      return match.to === to ? tooltipFor(state, query, match, preserve) : null;
    }
    const last = scan.matches[scan.matches.length - 1];
    if (scan.done || (last !== undefined && from < last.from)) return null;
  }

  const deadline = performance.now() + 8;
  let scanned = 0;
  const iter = scan ? scan.iter : scopedMatches(state, query, { from: start, to: scope?.to ?? state.doc.length });
  for (let r = iter.next(); !r.done; r = iter.next()) {
    const match = r.value;
    if (scan) scan.matches.push(match);
    if (match.from > from) return null;
    if (match.from === from && match.to === to) return tooltipFor(state, query, match, preserve);
    if (++scanned % 128 === 0 && performance.now() > deadline) return null;
  }
  if (scan) scan.done = true;
  return null;
}

function replacementTooltip(pos: number, text: string): Tooltip {
  return {
    pos,
    arrow: true,
    create(view) {
      const dom = document.createElement("div");
      dom.className = styles.preview!;
      dom.setAttribute("role", "tooltip");
      dom.setAttribute("aria-label", tx("Replacement preview"));
      const code = document.createElement("code");
      code.className = styles.code!;
      const clipped = Array.from(text.slice(0, 1000)).slice(0, 500).join("");
      code.textContent = !text ? tx("Empty replacement") : clipped.length < text.length ? `${clipped}…` : clipped;
      dom.append(code);
      const fit = () => dom.style.setProperty("--find-preview-width", `${view.dom.clientWidth}px`);
      fit();
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fit);
      observer?.observe(view.dom);
      return { dom, destroy: () => observer?.disconnect() };
    },
  };
}

const replacePreview = StateField.define<{ preserve: boolean | null; tooltip: Tooltip | null }>({
  create: () => ({ preserve: null, tooltip: null }),
  update(value, tr) {
    let preserve = value.preserve;
    let refresh = tr.docChanged || !!tr.selection || tr.reconfigured;
    for (const effect of tr.effects) {
      if (effect.is(setReplacePreview)) {
        preserve = effect.value;
        refresh = true;
      } else if (effect.is(setFindOpen) && !effect.value) {
        preserve = null;
        refresh = true;
      } else if (effect.is(setSearchQuery) || effect.is(setFindScope) || effect.is(toggleFindExcluded)) {
        refresh = true;
      }
    }
    if (preserve === null) previewScan = null;
    if (!refresh || (preserve === null && value.preserve === null)) return value;
    return { preserve, tooltip: preserve === null ? null : previewAtSelection(tr.state, preserve) };
  },
  provide: (field) => showTooltip.from(field, (value) => value.tooltip),
});

/** Replaces the selected match (if it is one) and selects the next match. */
export function replaceNext(view: EditorView, preserve = false): boolean {
  const { state } = view;
  const query = replaceQuery(state);
  if (!query) return false;
  if (state.readOnly) return false;
  const ms = matchesIn(state);
  const { from, to } = state.selection.main;
  const cur = ms.find((m) => m.from === from && m.to === to);
  if (!cur) return step(view, true);
  const insert = state.toText(insertFor(state, query, cur, preserve));
  const end = cur.from + insert.length;
  view.dispatch({
    changes: { from: cur.from, to: cur.to, insert },
    selection: EditorSelection.cursor(end),
    userEvent: "input.replace",
  });
  const after = matchesIn(view.state);
  // An empty match at either edge of the replacement (`$` after an inserted `;`) is where it was.
  const edge = (m: Match) => m.from === m.to && (m.from === cur.from || m.from === end);
  const next = after.find((m) => m.from >= end && !edge(m)) ?? after.find((m) => !edge(m));
  if (next) selectMatch(view, next);
  return true;
}

export function replaceAll(view: EditorView, preserve = false): boolean {
  const { state } = view;
  const query = replaceQuery(state);
  if (!query) return false;
  if (!state.field(findScope, false) && !preserve) return cmReplaceAll(view);
  if (state.readOnly) return false;
  const changes = matchesIn(state).map((m) => ({
    from: m.from,
    to: m.to,
    insert: insertFor(state, query, m, preserve),
  }));
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "input.replace.all" });
  return true;
}

/** IDEA's Exclude: skips the selected match (or includes it again) and selects the next one. */
export function excludeCurrent(view: EditorView): boolean {
  const { from, to } = view.state.selection.main;
  const excluded = isExcluded(view.state, from, to);
  if (!excluded && (from === to || !matchesIn(view.state).some((m) => m.from === from && m.to === to)))
    return step(view, true);
  view.dispatch({ effects: toggleFindExcluded.of({ from, to }) });
  if (!excluded) step(view, true);
  return true;
}

/** Result lines from the same query, scope and syntax filters used by the bar. */
export function findResultLines(state: EditorState, options: FindOptions, scope = scopeOf(state)) {
  const query = makeQuery(options);
  const lines = new Map<number, LineMatch>();
  if (!query.valid) return [];
  const len = state.doc.length;
  for (const { from, to } of scopedMatches(state, query, {
    from: Math.min(scope.from, len),
    to: Math.min(scope.to, len),
  })) {
    const first = state.doc.lineAt(from);
    const last = state.doc.lineAt(Math.max(from, to - 1));
    for (let number = first.number; number <= last.number; number++) {
      const line = state.doc.line(number);
      let result = lines.get(number);
      if (!result) {
        result = { line: number - 1, text: line.text, textOffset: 0, ranges: [] };
        lines.set(number, result);
      }
      result.ranges.push([Math.max(from, line.from) - line.from, Math.min(to, line.to) - line.from]);
    }
  }
  return [...lines.values()];
}
