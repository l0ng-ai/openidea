/**
 * Search Everywhere result model: item types, per-section merging/ranking
 * and the flat row list (section headers + "more" rows) the dialog renders.
 */
import type { Action } from "@/platform/actions";
import type { FileMatch, LineMatch, SymbolMatch, TypeFlavor, WorkspaceSymbol } from "@/platform/ipc";
import {
  type DatabaseSearchObject,
  searchCategories,
  type SearchablePlugin,
  type SearchCategoryId,
  type SettingsSearchEntry,
} from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { basename, isTypeKind, relDir, symbolDisplayName } from "../common/open";
import { byScore, createTextMatcher, matchText } from "../common/rank";
import { wordMatch } from "@/ui";
import { materializedLibraryContainer } from "@/platform/libraryOrigin";
import { isVirtualUri, virtualContainer } from "@/platform/virtualDocs";

export type SeTab = "all" | "classes" | "files" | "symbols" | "endpoints" | "actions" | "text" | SearchCategoryId;
export const isCustomTab = (tab: string): tab is SearchCategoryId => tab.startsWith("plugin:");
export function searchTabs(): ReadonlyArray<{ id: SeTab; label: string }> {
  return [...TABS, ...searchCategories().map((c) => ({ id: c.id, label: c.title }))];
}
export function sectionTitle(id: SectionId): string {
  return isCustomTab(id) ? (searchCategories().find((c) => c.id === id)?.title ?? "") : SECTION_TITLES[id];
}
export type SectionId =
  | "recent"
  | "recentActions"
  | "calculator"
  | "classes"
  | "files"
  | "symbols"
  | "database"
  | "endpoints"
  | "actions"
  | "text"
  | SearchCategoryId;

export const TABS: ReadonlyArray<{ id: SeTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "classes", label: "Classes" },
  { id: "files", label: "Files" },
  { id: "symbols", label: "Symbols" },
  { id: "endpoints", label: "Endpoints" },
  { id: "actions", label: "Actions" },
  { id: "text", label: "Text" },
];

export const SECTION_ORDER: readonly SectionId[] = [
  "recent",
  "recentActions",
  "calculator",
  "classes",
  "files",
  "symbols",
  "database",
  "endpoints",
  "actions",
  "text",
];

export const SECTION_TITLES: Record<Exclude<SectionId, SearchCategoryId>, string> = {
  recent: "Recent Files",
  recentActions: "Recent Actions",
  calculator: "Calculator",
  classes: "Classes",
  files: "Files",
  symbols: "Symbols",
  database: "Database",
  endpoints: "Endpoints",
  actions: "Actions",
  text: "Text",
};

/** Sections a tab queries, for a non-empty and an empty query. */
export function sectionsFor(tab: SeTab, emptyQuery: boolean): SectionId[] {
  if (isCustomTab(tab)) return [tab];
  if (emptyQuery) {
    switch (tab) {
      case "all":
        return ["recent", "recentActions"];
      case "files":
        return ["recent"];
      case "actions":
        return ["recentActions"];
      default:
        return [];
    }
  }
  if (tab === "symbols") return ["symbols", "database"];
  return tab === "all" ? [...MIXED] : [tab];
}

export const ALL_TAB_LIMIT = 15;
export const TAB_LIMIT = 50;
export const MORE_STEP_ALL = 15;
export const MORE_STEP_TAB = 50;
export const RECENT_LIMIT = 15;

export interface FileItem {
  kind: "file";
  key: string;
  path: string;
  rel: string;
  name: string;
  dir: string;
  nameIndices: number[];
  line: number | null;
  col: number | null;
  /** A directory: choosing it selects it in the Project view. */
  folder?: boolean;
  /** An entry of a library archive: the archive's file name, shown on the right. */
  archive?: string;
}

export interface SymbolItem {
  kind: "symbol";
  key: string;
  name: string;
  display: string;
  symbolKind: string;
  /** Kotlin `object`, `annotation class` or `abstract class` (the kind is `class`). */
  symbolFlavor?: TypeFlavor | null;
  container: string | null;
  path: string;
  rel: string;
  line: number;
  col: number;
  indices: number[];
  /** From the language server rather than the index. */
  lsp?: boolean;
  /** Pre-computed relevance (endpoints: the request path matched `n` segments up). */
  score?: number;
}

export function matchDatabaseObjects(objects: readonly DatabaseSearchObject[], query: string): ActionItem[] {
  const items: ActionItem[] = [];
  for (const object of objects) {
    const match = matchText(object.name, query);
    if (!match) continue;
    const key = `db:${object.key}`;
    items.push({
      kind: "action",
      key,
      id: key,
      title: object.name,
      category: object.container,
      description: `${object.name} · ${object.container}`,
      icon: object.icon,
      enabled: true,
      run: object.open,
      ...match,
    });
  }
  return byScore(items);
}

export interface ActionItem {
  kind: "action";
  key: string;
  id: string;
  title: string;
  category?: string;
  icon?: string;
  /** Provider-owned activation; does not look up a potentially colliding global action ID. */
  run?: (ctx: import("@/platform/context").ContextKeys) => void | Promise<unknown>;
  description?: string;
  enabled: boolean;
  indices: number[];
  score: number;
  /** Exact abbreviation that found this action, shown on the row. */
  abbreviation?: string;
}

export interface TextItem {
  kind: "text";
  key: string;
  path: string;
  rel: string;
  line: number;
  col: number;
  endCol: number;
  /** The line with its indentation collapsed to at most two spaces. */
  text: string;
  indices: number[];
}

/** A settings page or option, listed among actions ("Settings: Editor | General"). */
export interface SettingItem {
  kind: "setting";
  key: string;
  pageId: string;
  title: string;
  path: string[];
  indices: number[];
  score: number;
}

export type SeItem = FileItem | SymbolItem | ActionItem | TextItem | SettingItem;

export type SeRow =
  | { kind: "section"; key: string; section: SectionId; title: string }
  | { kind: "command"; key: string; name: string; tab: SeTab | null; label: string }
  | { kind: "more"; key: string; section: SectionId }
  | {
      kind: "plugin";
      key: string;
      id: string;
      name: string;
      version: string;
      enabled: boolean;
      busy: boolean;
      description: string;
      nameIndices: number[];
    }
  | (SeItem & { section: SectionId });

export interface SectionState {
  /** Previous results kept visible until the first response to a new request. */
  stale?: boolean;
  items: SeItem[];
  hasMore: boolean;
  loading: boolean;
  libraryLimitHit?: boolean;
}

// ---------------------------------------------------------------------------
// Item builders

export function fileItem(
  m: Pick<FileMatch, "path" | "relPath" | "indices">,
  line: number | null = null,
  col: number | null = null,
): FileItem {
  const name = basename(m.relPath);
  const nameStart = m.relPath.length - name.length;
  return {
    kind: "file",
    key: `f:${m.path}`,
    path: m.path,
    rel: m.relPath,
    name,
    dir: relDir(m.relPath),
    nameIndices: m.indices.filter((i) => i >= nameStart).map((i) => i - nameStart),
    line,
    col,
  };
}

/** File outside the project index (a scratch file); `relPath` is shown under its root label. */
export interface OutsideFile {
  path: string;
  relPath: string;
}

// The project index's file scores (`ide-index` matching.rs): a name match ranks in a tier
// above path-only matches, with exact / exact-stem / prefix boosts.
const NAME_TIER = 1 << 20;

function nameBoost(name: string, q: string): number {
  const n = name.toLowerCase();
  if (n === q) return 4000;
  const dot = n.indexOf(".");
  if (dot >= 0 && n.slice(0, dot) === q) return 3000;
  return n.startsWith(q) ? 600 : 0;
}

/** Files outside the index matching a Files query by name (or by path for `dir/name`), scored like the index's. */
export function matchOutsideFiles(files: readonly OutsideFile[], query: string): FileMatch[] {
  const q = query
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\/+/, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  if (!q) return [];
  const byPath = q.includes("/");
  // `-` and `_` match each other, as in the index's file matching; the boost keeps the exact spelling first.
  const fold = (s: string) => s.replaceAll("_", "-");
  const folded = fold(q);
  const out: FileMatch[] = [];
  for (const f of files) {
    const name = basename(f.relPath);
    const nameStart = f.relPath.length - name.length;
    const m = byPath ? wordMatch(fold(f.relPath), folded) : wordMatch(fold(name), folded);
    if (!m) continue;
    const boost = nameBoost(name, byPath ? q.slice(q.lastIndexOf("/") + 1) : q);
    out.push({
      path: f.path,
      relPath: f.relPath,
      score: (byPath ? 0 : NAME_TIER) + boost,
      indices: byPath ? m : m.map((i) => i + nameStart),
    });
  }
  return out;
}

/** A directory match (`relPath` ends in `/`), listed with the files as IDEA's Go to File does. */
export function folderItem(m: Pick<FileMatch, "path" | "relPath" | "indices">): FileItem {
  const rel = m.relPath.replace(/\/$/, "");
  return { ...fileItem({ ...m, relPath: rel }), key: `d:${m.path}`, folder: true };
}

export function symbolItem(m: SymbolMatch): SymbolItem {
  return {
    kind: "symbol",
    key: `s:${m.path}:${m.range.start.line}:${m.range.start.col}:${m.name}`,
    name: m.name,
    display: symbolDisplayName(m.name, m.kind),
    symbolKind: m.kind,
    symbolFlavor: m.flavor,
    container: m.container,
    path: m.path,
    rel: m.relPath,
    line: m.range.start.line,
    col: m.range.start.col,
    indices: m.indices,
  };
}

const isExact = (name: string, query: string) => name.toLowerCase() === query.trim().toLowerCase();

/** What separates a symbol from its container in a query; the symbol index has the same list. */
const SYMBOL_SEPARATORS = ["::", "#", ".", "/", "\\"];

/**
 * A qualified symbol query, as the symbol index reads it: `Foo.bar`, `Foo::bar`, `Foo#bar`, `foo/bar`
 * (container `Foo`, name `bar`), `App\Foo`. Whitespace is ignored; a longer qualifier keeps its last part.
 */
export function splitSymbolQuery(query: string): { container: string | null; name: string } {
  const q = query.replace(/\s+/g, "");
  let at = 0;
  let length = 0;
  for (const sep of SYMBOL_SEPARATORS) {
    const found = q.lastIndexOf(sep);
    if (found > at) [at, length] = [found, sep.length];
  }
  return at > 0
    ? { container: containerTail(q.slice(0, at)), name: q.slice(at + length) }
    : { container: null, name: query };
}

/** The last segment of a language server's container name (`App\Models\Category` -> `Category`). */
const containerTail = (container: string) =>
  container
    .split(/[\\/.:#]/)
    .filter(Boolean)
    .pop() ?? container;

/** A server may add the parameters the index leaves out: `formatMoney()`, `add(int, int)`. */
const dedupeKey = (path: string, line: number, name: string) =>
  `${path}\u0000${line}\u0000${name.replace(/\(.*\)$/, "")}`;

/**
 * Index results keep the backend's order; language-server symbols that the
 * index doesn't know are scored locally and appended (or interleaved when they
 * clearly match better, e.g. an exact name hit).
 */
/** A library class (`jdt://`, `jar:`, or java-analyzer cache) by its archive or JDK module, e.g. `spring-boot-4.1.1.jar`. */
function libraryLocation(path: string): string {
  if (isVirtualUri(path)) return virtualContainer(path).split(" › ")[0] ?? path;
  const container = materializedLibraryContainer(path);
  return container ? (container.split(" › ")[0] ?? container) : path;
}

export function mergeSymbols(
  index: readonly SymbolMatch[],
  lsp: readonly WorkspaceSymbol[],
  query: string,
  opts: { root: string | null; includeNonProject: boolean; typesOnly: boolean; excludeTypes: boolean; limit: number },
): { items: SymbolItem[]; hasMore: boolean } {
  const keep = (kind: string) => (opts.typesOnly ? isTypeKind(kind) : opts.excludeTypes ? !isTypeKind(kind) : true);
  const seen = new Set<string>();
  const scored: Array<{ item: SymbolItem; score: number }> = [];
  index.forEach((m, i) => {
    if (!keep(m.kind)) return;
    const k = dedupeKey(m.path, m.range.start.line, m.name);
    if (seen.has(k)) return;
    seen.add(k);
    // Backend order is authoritative within each tier (exact name / other).
    scored.push({ item: symbolItem(m), score: (isExact(m.name, query) ? 4000 : 3000) - i });
  });
  const qualified = splitSymbolQuery(query);
  const nameMatch = createTextMatcher(qualified.name);
  const queryMatch = qualified.name === query ? nameMatch : createTextMatcher(query);
  const containerMatch = qualified.container ? createTextMatcher(qualified.container) : null;
  for (const s of lsp) {
    if (!keep(s.kind)) continue;
    const path = s.location.path;
    const inProject = !!opts.root && (path === opts.root || path.startsWith(opts.root + "/"));
    if (!inProject && !opts.includeNonProject) continue;
    const line = s.location.range.start.line;
    const k = dedupeKey(path, line, s.name);
    if (seen.has(k)) continue;
    const inContainer = !qualified.container || !!(s.container && containerMatch!(containerTail(s.container)));
    // A name may hold a separator itself, such as the make target `build/app`.
    const hit = (inContainer ? nameMatch : queryMatch)(s.name);
    if (!hit) continue;
    seen.add(k);
    const rel = opts.root && inProject ? path.slice(opts.root.length + 1) : libraryLocation(path);
    scored.push({
      item: {
        kind: "symbol",
        key: `s:${path}:${line}:${s.location.range.start.col}:${s.name}`,
        name: s.name,
        display: symbolDisplayName(s.name, s.kind),
        symbolKind: s.kind,
        container: s.container,
        path,
        rel,
        line,
        col: s.location.range.start.col,
        indices: hit.indices,
        lsp: true,
      },
      // Exact LSP hits follow exact index hits but beat fuzzy ones.
      score: isExact(s.name, qualified.name) ? 3500 : hit.score,
    });
  }
  const sorted = byScore(scored).map((s) => s.item);
  return { items: sorted.slice(0, opts.limit), hasMore: sorted.length > opts.limit };
}

/** Weight of an action found by an exact abbreviation: above every title or path match. */
export const TOP_HIT_WEIGHT = 15000;

export function matchActions(
  actions: readonly Action[],
  query: string,
  opts: {
    isEnabled: (a: Action) => boolean;
    recent: readonly string[];
    includeDisabled?: boolean;
    /** Actions registered for an exact (case-sensitive) abbreviation. */
    abbreviations?: (abbreviation: string) => readonly string[] | undefined;
  },
): ActionItem[] {
  const q = query.trim();
  if (!q) return [];
  const match = createTextMatcher(q, { wordAligned: true });
  const out: ActionItem[] = [];
  const recentRank = new Map(opts.recent.map((id, i) => [id, i]));
  const qLower = q.toLowerCase();
  const abbreviated = new Set(opts.abbreviations?.(q) ?? []);
  for (const a of actions) {
    if (a.hidden) continue;
    let score: number;
    let indices: number[] = [];
    let abbreviation: string | undefined;
    const translated = shown(a, a.title);
    const category = a.category && tx(a.category);
    const title = match(translated);
    // The English title still matches; its indices don't apply to the translated text.
    const english = title || translated === a.title ? undefined : match(a.title);
    if (abbreviated.has(a.id)) {
      score = TOP_HIT_WEIGHT;
      abbreviation = q;
    } else if (title) {
      score = title.score;
      indices = title.indices;
    } else if (english) {
      score = english.score;
    } else {
      let best = -Infinity;
      if (category) best = match(category)?.score ?? best;
      if (a.description) {
        const hit = match(a.description);
        if (hit && hit.score > best) best = hit.score;
      }
      for (const k of a.keywords ?? []) {
        const hit = match(k);
        if (hit && hit.score > best) best = hit.score;
      }
      const idHit = a.id.toLowerCase().includes(qLower) ? 0 : -Infinity;
      score = Math.max(best, idHit) - 400;
      if (!Number.isFinite(score)) continue;
    }
    const enabled = opts.isEnabled(a);
    if (!enabled && opts.includeDisabled === false) continue;
    if (!enabled) score -= 150;
    const r = recentRank.get(a.id);
    if (r !== undefined) score += 40 - Math.min(30, r * 3);
    out.push({
      kind: "action",
      key: `a:${a.id}`,
      id: a.id,
      title: translated,
      category,
      icon: a.icon,
      enabled,
      indices,
      score,
      ...(abbreviation ? { abbreviation } : {}),
    });
  }
  return byScore(out);
}

/** Settings below equally good actions, as IDEA's option matches. */
const SETTING_PENALTY = 120;

export function matchSettings(entries: readonly SettingsSearchEntry[], query: string): SettingItem[] {
  const q = query.trim();
  if (!q) return [];
  const match = createTextMatcher(q, { wordAligned: true });
  const out: SettingItem[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const title = tx(e.title);
    const hit = match(title);
    const english = hit || title === e.title ? null : match(e.title);
    let score: number;
    let indices: number[] = [];
    if (hit) {
      score = hit.score;
      indices = hit.indices;
    } else if (english) {
      score = english.score;
    } else {
      let best = -Infinity;
      for (const p of e.path) {
        const m = match(tx(p));
        if (m && m.score > best) best = m.score;
      }
      for (const k of e.keywords ?? []) {
        const m = match(k);
        if (m && m.score > best) best = m.score;
      }
      if (!Number.isFinite(best)) continue;
      score = best - 400;
    }
    const key = `set:${e.pageId}:${e.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: "setting", key, pageId: e.pageId, title, path: e.path, indices, score: score - SETTING_PENALTY });
  }
  return byScore(out);
}

/** Actions and settings in one relevance order (ties keep actions first). */
export function mergeActionResults(actions: readonly ActionItem[], settings: readonly SettingItem[]): SeItem[] {
  return byScore<ActionItem | SettingItem>([...actions, ...settings]);
}

/**
 * Rows for `/plugins [query]`: an empty query lists every installed plugin in
 * store order; otherwise names fuzzy-match first, then `searchText` substring
 * hits. Ties keep the provider's order.
 */
export function pluginRows(plugins: readonly SearchablePlugin[], query: string): Extract<SeRow, { kind: "plugin" }>[] {
  const q = query.trim();
  const out = (p: SearchablePlugin, nameIndices: number[]): Extract<SeRow, { kind: "plugin" }> => ({
    kind: "plugin",
    key: `plugin:${p.id}`,
    id: p.id,
    name: p.name,
    version: p.version,
    enabled: p.enabled,
    busy: !!p.busy,
    description: p.description ?? "",
    nameIndices,
  });
  if (!q) return plugins.map((p) => out(p, []));
  const match = createTextMatcher(q);
  const needle = q.toLowerCase();
  const scored: Array<{ item: Extract<SeRow, { kind: "plugin" }>; score: number }> = [];
  for (const p of plugins) {
    const hit = match(p.name);
    if (hit) {
      scored.push({ item: out(p, hit.indices), score: hit.score });
    } else if (p.searchText?.toLowerCase().includes(needle)) {
      scored.push({ item: out(p, []), score: -400 });
    }
  }
  return byScore(scored).map((s) => s.item);
}

/** An action's title in the UI language; a plugin's stays as written. */
function shown(a: Action, text: string): string {
  return a.verbatim ? text : tx(text);
}

export function actionItem(a: Action, enabled: boolean): ActionItem {
  return {
    kind: "action",
    key: `a:${a.id}`,
    id: a.id,
    title: shown(a, a.title),
    category: a.category && tx(a.category),
    icon: a.icon,
    enabled,
    indices: [],
    score: 0,
  };
}

export function textItems(path: string, rel: string, matches: readonly LineMatch[]): TextItem[] {
  const out: TextItem[] = [];
  for (const m of matches) {
    const ws = m.text.length - m.text.trimStart().length;
    // Like IDEA: a hint of indentation shows nesting without wasting the row.
    const indent = " ".repeat(Math.min(ws, 2));
    const lead = ws - indent.length;
    const text = indent + m.text.slice(ws).trimEnd();
    const indices: number[] = [];
    for (const [s, e] of m.ranges)
      for (let i = Math.max(s, ws); i < e; i++) if (i - lead < text.length) indices.push(i - lead);
    const first = m.ranges[0] ?? [0, 0];
    out.push({
      kind: "text",
      key: `t:${path}:${m.line}:${first[0] + m.textOffset}`,
      path,
      rel,
      line: m.line,
      col: first[0] + m.textOffset,
      endCol: first[1] + m.textOffset,
      text,
      indices,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rows

/** Sections the All tab mixes into one relevance-ordered list. */
const MIXED: readonly SectionId[] = [
  "calculator",
  "classes",
  "files",
  "symbols",
  "database",
  "endpoints",
  "actions",
  "text",
];

/**
 * Weight of a text hit: a literal substring in a line ranks below name
 * matches that start a word but above scattered name subsequences.
 */
export const TEXT_WEIGHT = 350;

/**
 * A Files, Classes or Symbols query without IDEA's `*` wildcard, when it has one and a name is
 * left to search for. Those searches match a subsequence already, so `*` needs no character of its
 * own; the query as typed is searched first, so a name that really contains `*` is still found.
 */
export function withoutWildcards(query: string, root?: string | null): string | null {
  if (!query.includes("*")) return null;
  const q = query.replaceAll("*", "");
  // What the index would search for (`normalize_file_query`): an empty query lists recent files instead.
  let rest = q.replace(/\s+/g, "").replace(/(:\d+)+$/, "");
  // A drive-letter root compares like Windows, where case does not matter.
  const base = root?.replace(/\\/g, "/").replace(/\/+$/, "");
  if (base && rest.toLowerCase().startsWith(base.toLowerCase())) rest = rest.slice(base.length);
  return rest.replace(/^(\.?\/)+/, "") ? q : null;
}

/** Comparable match degree of an item's name against the query (IDEA's `MatchingDegree`). */
export function itemWeight(item: SeItem, query: string): number {
  switch (item.kind) {
    case "file": {
      // As file search does: the query as typed, else without its `*` wildcards.
      const weigh = (q: string) => {
        const byName = matchText(item.name, q)?.score;
        if (byName !== undefined) return byName;
        const byPath = matchText(item.rel, q)?.score;
        return byPath === undefined ? undefined : byPath - 200;
      };
      const bare = withoutWildcards(query);
      return weigh(query) ?? (bare === null ? undefined : weigh(bare)) ?? -200;
    }
    case "symbol": {
      if (item.score !== undefined) return item.score;
      const weigh = (q: string) =>
        matchText(item.name, q)?.score ??
        (item.container ? matchText(`${item.container}.${item.name}`, q)?.score : undefined);
      const bare = withoutWildcards(query);
      return weigh(query) ?? (bare === null ? undefined : weigh(bare)) ?? 0;
    }
    case "action":
    case "setting":
      return item.score;
    case "text":
      return TEXT_WEIGHT;
  }
}

interface Mixed {
  item: SeItem;
  section: SectionId;
  weight: number;
}

/**
 * The All tab's results interleaved by weight. Within a section the source's
 * order wins (the index already ranks with recency etc.), so weights are
 * clamped to be non-increasing; ties keep the section order.
 */
export function mixItems(sections: ReadonlyMap<SectionId, SectionState>, query: string): Mixed[] {
  const out: Array<Mixed & { rank: number }> = [];
  MIXED.forEach((id, rank) => {
    let cap = Infinity;
    for (const item of sections.get(id)?.items ?? []) {
      cap = Math.min(cap, itemWeight(item, query));
      out.push({ item, section: id, weight: cap, rank });
    }
  });
  return out
    .map((m, i) => ({ m, i }))
    .sort((a, b) => b.m.weight - a.m.weight || a.m.rank - b.m.rank || a.i - b.i)
    .map(({ m }) => m);
}

/**
 * Flat rows the dialog renders. With `mix` (the All tab's query) results are
 * interleaved by relevance and "more" rows follow them; otherwise sections
 * keep their fixed order.
 */
export function buildRows(
  sections: ReadonlyMap<SectionId, SectionState>,
  opts: { headers: boolean; mix?: string },
): SeRow[] {
  const rows: SeRow[] = [];
  if (opts.mix?.trim()) {
    for (const m of mixItems(sections, opts.mix.trim())) rows.push({ ...m.item, section: m.section });
    for (const id of MIXED) if (sections.get(id)?.hasMore) rows.push({ kind: "more", key: `+${id}`, section: id });
    return rows;
  }
  for (const id of [...SECTION_ORDER, ...[...sections.keys()].filter(isCustomTab)]) {
    const s = sections.get(id);
    if (!s || !s.items.length) continue;
    if (opts.headers) rows.push({ kind: "section", key: `#${id}`, section: id, title: sectionTitle(id) });
    for (const item of s.items) rows.push({ ...item, section: id });
    if (s.hasMore) rows.push({ kind: "more", key: `+${id}`, section: id });
  }
  return rows;
}

export const isSectionRow = (r: SeRow) => r.kind === "section";

/**
 * Next / Previous Group (PageDown / PageUp, ⌘↓ / ⌘↑): the first item of the
 * next section, or of the current (then previous) one; null without sections.
 */
export function groupJump(rows: readonly SeRow[], active: number, dir: 1 | -1): number | null {
  // Groups start where the section changes (the All tab may show no header rows).
  const starts: number[] = [];
  let last: string | null = null;
  rows.forEach((r, i) => {
    if (isSectionRow(r) || r.kind === "command" || !("section" in r)) return;
    if (r.section !== last) starts.push(i);
    last = r.section;
  });
  if (starts.length < 2) return null;
  if (dir === 1) return starts.find((s) => s > active) ?? starts[starts.length - 1]!;
  const current = [...starts].reverse().find((s) => s <= active) ?? starts[0]!;
  return current < active ? current : ([...starts].reverse().find((s) => s < active) ?? starts[0]!);
}

// ---------------------------------------------------------------------------
// "/" commands

export const COMMANDS: ReadonlyArray<{ name: string; tab: SeTab | null; label: string }> = [
  ...TABS.filter((t) => t.id !== "all").map((t) => ({ name: `/${t.id}`, tab: t.id, label: t.label })),
  // `/plugins [query]` opens plugin mode rather than a Search Everywhere tab.
  { name: "/plugins", tab: null, label: "Plugins" },
];

export type ParsedCommand =
  | { kind: "list"; rows: SeRow[] }
  | { kind: "run"; tab: SeTab; rest: string }
  | { kind: "plugins"; rest: string };

/**
 * `/` or `/fi` lists the matching scope commands; `/files foo` switches to
 * Files and searches `foo`; `/plugins [query]` lists installed plugins. Anything
 * else (e.g. an absolute path or `/plugins/foo`) is a query.
 */
export function parseCommand(query: string): ParsedCommand | null {
  const m = /^\/(\S*)(?:\s+([\s\S]*))?$/.exec(query);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  if (word === "plugins") return { kind: "plugins", rest: m[2] ?? "" };
  if (m[2] !== undefined) {
    const cmd = COMMANDS.find((c) => c.name === `/${word}` && c.tab !== null);
    return cmd?.tab ? { kind: "run", tab: cmd.tab, rest: m[2] } : null;
  }
  const rows: SeRow[] = COMMANDS.filter((c) => c.name.startsWith(`/${word}`)).map((c) => ({
    kind: "command",
    key: c.tab ? `cmd:${c.tab}` : "cmd:plugins",
    name: c.name,
    tab: c.tab,
    label: c.label,
  }));
  return rows.length ? { kind: "list", rows } : null;
}

/**
 * Whether the top result is final: every section above the first one with
 * items has finished. Enter typed before that waits (IDEA opens the first
 * result of the new query, never a stale row of the previous one).
 * With `mix`, any section can still outrank the top row; only a slow text
 * search is not waited for once the top row beats every text hit, and nothing
 * outranks the calculator's result.
 */
export function topResultSettled(sections: ReadonlyMap<SectionId, SectionState>, mix?: string): boolean {
  if (mix?.trim()) {
    const top = mixItems(sections, mix.trim())[0]?.weight ?? -Infinity;
    return top === Infinity || MIXED.every((id) => !sections.get(id)?.loading || (id === "text" && top > TEXT_WEIGHT));
  }
  for (const id of [...SECTION_ORDER, ...[...sections.keys()].filter(isCustomTab)]) {
    const s = sections.get(id);
    if (!s) continue;
    if (s.loading) return false;
    if (s.items.length) return true;
  }
  return true;
}

/**
 * Keeps the selection on the same item while results stream in: returns the
 * index of `key` if still present, otherwise the first selectable row
 * (or the clamped previous index after the user navigated).
 */
export function stableIndex(rows: readonly SeRow[], key: string | null, prevIndex: number, userMoved: boolean): number {
  if (key) {
    const i = rows.findIndex((r) => r.key === key);
    if (i >= 0) return i;
  }
  if (userMoved && prevIndex >= 0 && rows.length) {
    for (let i = Math.min(prevIndex, rows.length - 1); i >= 0; i--) if (!isSectionRow(rows[i]!)) return i;
  }
  return rows.findIndex((r) => !isSectionRow(r));
}
