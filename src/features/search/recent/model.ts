import type { EditorInput, OpenEditorTab, ToolWindowContribution } from "@/workbench/contributions";
import type { OutlineItem } from "@/platform/ipc";
import { formatTimestamp } from "@/platform/dateFormat";
import type { CodeToken } from "@/editor/lsp/markdown";
import { basename, relDir, symbolDisplayName } from "../common/open";
import type { RecentLocation } from "../common/locations";
import { byScore, matchText } from "../common/rank";
import { materializedLibraryContainer } from "@/platform/libraryOrigin";
import { isVirtualUri, virtualContainer } from "@/platform/virtualDocs";
import { toolWindowTitle } from "@/workbench/toolwindows/title";

export interface RecentFileItem {
  path: string;
  rel: string;
  name: string;
  dir: string;
  indices: number[];
  /** Switcher: an open editor that is not a file (agent session, diff…); `path` is its input key. */
  editor?: { input: EditorInput; icon: string };
}

/** A folder outside the project shown by its label (the Scratches root): `Scratches/requests.http`. */
export interface LabelledRoot {
  path: string;
  label: string;
}

function displayPath(path: string, root: string | null, labelled: readonly LabelledRoot[] = []): string {
  if (root && path.startsWith(root + "/")) return path.slice(root.length + 1);
  const outside = labelled.find((r) => path.startsWith(r.path + "/"));
  return outside ? `${outside.label}/${path.slice(outside.path.length + 1)}` : path;
}

export function filterRecentFiles(
  paths: readonly string[],
  query: string,
  opts: {
    root: string | null;
    labelled?: readonly LabelledRoot[];
    edited?: ReadonlySet<string>;
    editedOnly?: boolean;
  },
): RecentFileItem[] {
  const named: Array<{ item: RecentFileItem; score: number }> = [];
  const byPath: RecentFileItem[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (opts.editedOnly && !opts.edited?.has(path)) continue;
    const rel = displayPath(path, opts.root, opts.labelled);
    const name = basename(rel);
    const item: RecentFileItem = {
      path,
      rel,
      name,
      dir: isVirtualUri(path) ? virtualContainer(path) : (materializedLibraryContainer(path) ?? relDir(rel)),
      indices: [],
    };
    if (query.trim()) {
      const nameHit = matchText(name, query);
      if (nameHit) {
        item.indices = nameHit.indices;
        named.push({ item, score: nameHit.score });
        continue;
      }
      // A path-only match must be tight (contiguous or word-aligned): scattered letters in
      // folder names otherwise match almost every file in a deep project.
      if (!matchText(rel, query, { wordAligned: true })) continue;
      byPath.push(item);
      continue;
    }
    named.push({ item, score: 0 });
  }
  // Name matches rank by score (recency breaks ties); path-only matches stay after them in recency order.
  return [...byScore(named).map(({ item }) => item), ...byPath];
}

/**
 * Recent Files (⌘E) rows for open editors that are not files (agent sessions), placed among
 * the files by when each was last active this session: before the first file that was active
 * less recently, else at the end.
 */
export function withListedEditors(
  files: readonly RecentFileItem[],
  tabs: readonly OpenEditorTab[],
  listedKinds: ReadonlySet<string>,
  query: string,
): RecentFileItem[] {
  const activity = new Map<string, number>(tabs.filter(isFileTab).map((t) => [t.input.path!, t.lastActive]));
  const out = [...files];
  const rows = tabs.filter((t) => listedKinds.has(t.input.kind)).sort((a, b) => b.lastActive - a.lastActive);
  for (const t of rows) {
    let indices: number[] = [];
    if (query.trim()) {
      const hit = matchText(t.title, query);
      if (!hit) continue;
      indices = hit.indices;
    }
    activity.set(t.input.key, t.lastActive);
    const at = out.findIndex((f) => (activity.get(f.path) ?? 0) < t.lastActive);
    out.splice(at < 0 ? out.length : at, 0, {
      path: t.input.key,
      rel: t.title,
      name: t.title,
      dir: "",
      indices,
      editor: { input: t.input, icon: t.icon },
    });
  }
  return out;
}

/** Names that more than one listed file has; IDEA shows the directory only to tell those apart. */
export function sharedFileNames(items: readonly RecentFileItem[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const item of items) {
    if (item.editor) continue;
    if (seen.has(item.name)) shared.add(item.name);
    else seen.add(item.name);
  }
  return shared;
}

/** IDEA preselects the previous file so ⌘E ↵ toggles between the last two. */
export function initialFileIndex(items: readonly RecentFileItem[], activePath: string | null, query: string): number {
  if (!items.length) return -1;
  if (!query && items.length > 1 && items[0]!.path === activePath) return 1;
  return 0;
}

/** Switcher (⌃⇥) files: only open editors, most recently opened first. */
export function switcherPaths(recent: readonly string[], open: readonly string[]): string[] {
  const isOpen = new Set(open);
  const out = [...new Set(recent.filter((p) => isOpen.has(p)))];
  const listed = new Set(out);
  for (const p of open) if (!listed.has(p)) out.push(p);
  return out;
}

const isFileTab = (t: OpenEditorTab) => !!t.input.path && (t.input.kind === "file" || t.input.kind === "virtual");

/** Switcher rows only consult recent files to order open editors not active this session. */
export function switcherNeedsRecent(tabs: readonly OpenEditorTab[]): boolean {
  return tabs.some((t) => t.lastActive === 0 && isFileTab(t));
}

/**
 * Switcher (⌃⇥) rows: every open editor, like IDEA (whose editors are all files). Tabs active
 * this session come first, most recent first; then the other open files in recent-files
 * order; then the other editors in tab order.
 */
export function switcherItems(
  recent: readonly string[],
  tabs: readonly OpenEditorTab[],
  query: string,
  root: string | null,
  labelled: readonly LabelledRoot[] = [],
): RecentFileItem[] {
  const fileTabs = new Map(tabs.filter(isFileTab).map((t) => [t.input.path!, t]));
  const ordered = [
    ...tabs.filter((t) => t.lastActive > 0),
    ...switcherPaths(recent, [...fileTabs.keys()]).flatMap((p) => {
      const t = fileTabs.get(p)!;
      return t.lastActive > 0 ? [] : [t];
    }),
    ...tabs.filter((t) => t.lastActive === 0 && !isFileTab(t)),
  ];
  const out: RecentFileItem[] = [];
  for (const t of ordered) {
    if (isFileTab(t)) {
      out.push(...filterRecentFiles([t.input.path!], query, { root, labelled }));
      continue;
    }
    let indices: number[] = [];
    if (query.trim()) {
      const hit = matchText(t.title, query);
      if (!hit) continue;
      indices = hit.indices;
    }
    const path = t.input.path;
    const rel = path && root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
    out.push({
      path: t.input.key,
      rel: rel ?? t.title,
      name: t.title,
      dir: rel ? relDir(rel) : "",
      indices,
      editor: { input: t.input, icon: t.icon },
    });
  }
  return out;
}

/**
 * Switcher selection `step` rows away from file row `base`: moving past the end
 * of one column continues in the other (files, then tool windows), like IDEA.
 */
export function switcherSelection(
  base: number,
  step: number,
  files: number,
  tools: number,
): { column: "files" | "tools"; index: number } | null {
  const n = files + tools;
  if (!n) return null;
  const at = (((base + step) % n) + n) % n;
  return at < files ? { column: "files", index: at } : { column: "tools", index: at - files };
}

const ANCHOR_ORDER = { left: 0, bottom: 1, right: 2 } as const;

export function switcherToolWindows(
  windows: Iterable<ToolWindowContribution>,
  projectOpen: boolean,
  query: string,
): Array<{ tw: ToolWindowContribution; title: string; indices: number[] }> {
  const list = [...windows]
    .filter((tw) => projectOpen || tw.requiresProject === false)
    .sort(
      (a, b) =>
        ANCHOR_ORDER[a.anchor] - ANCHOR_ORDER[b.anchor] ||
        Number(!!a.secondary) - Number(!!b.secondary) ||
        (a.order ?? 0) - (b.order ?? 0),
    )
    .map((tw) => ({ tw, title: toolWindowTitle(tw), indices: [] as number[] }));
  if (!query.trim()) return list;
  const out: Array<{ tw: ToolWindowContribution; title: string; indices: number[] }> = [];
  for (const row of list) {
    const hit = matchText(row.title, query);
    // The English name still finds a translated window, without highlights.
    if (hit) out.push({ ...row, indices: hit.indices });
    else if (row.title !== row.tw.title && matchText(row.tw.title, query)) out.push(row);
  }
  return out;
}

export function filterLocations(
  list: readonly RecentLocation[],
  query: string,
  opts: { changedOnly: boolean; root: string | null },
): Array<RecentLocation & { rel: string; nameIndices: number[] }> {
  const q = query.trim().toLowerCase();
  const out: Array<RecentLocation & { rel: string; nameIndices: number[] }> = [];
  for (const l of list) {
    if (opts.changedOnly && !l.changed) continue;
    const rel = opts.root && l.path.startsWith(opts.root + "/") ? l.path.slice(opts.root.length + 1) : l.path;
    let nameIndices: number[] = [];
    if (q) {
      const hit = matchText(basename(rel), q);
      if (hit) nameIndices = hit.indices;
      else if (!l.snippet.some((s) => s.toLowerCase().includes(q)) && !rel.toLowerCase().includes(q)) continue;
    }
    out.push({ ...l, rel, nameIndices });
  }
  return out;
}

/** IDEA's Recent Locations time: "Just now", "14 minutes ago", then the pretty timestamp ("Yesterday 22:52"). */
export function locationTime(
  ms: number,
  now = Date.now(),
  format: (ms: number, now: number) => string = formatTimestamp,
): string {
  if (!ms) return "";
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes >= 0 && minutes < 1) return "Just now";
  if (minutes >= 1 && minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return format(ms, now);
}

/** Breadcrumb of the symbols around a location ("OrderController > list()"). */
export function locationBreadcrumb(path: readonly Pick<OutlineItem, "name" | "kind">[]): string {
  return path.map((s) => symbolDisplayName(s.name, s.kind)).join(" > ");
}

export interface CodeSegment {
  text: string;
  /** Lezer `classHighlighter` classes, "" for plain text. */
  cls: string;
}

/** Splits highlight tokens of `lines.join("\n")` into per-line segments. */
export function lineSegments(lines: readonly string[], tokens: readonly CodeToken[]): CodeSegment[][] {
  const out: CodeSegment[][] = [];
  let start = 0;
  let t = 0;
  for (const line of lines) {
    const end = start + line.length;
    const segs: CodeSegment[] = [];
    let pos = start;
    while (t < tokens.length && tokens[t]!.to <= start) t++;
    for (let i = t; i < tokens.length && tokens[i]!.from < end; i++) {
      const from = Math.max(tokens[i]!.from, start);
      const to = Math.min(tokens[i]!.to, end);
      if (from > pos) segs.push({ text: line.slice(pos - start, from - start), cls: "" });
      if (to > from) segs.push({ text: line.slice(from - start, to - start), cls: tokens[i]!.cls });
      pos = Math.max(pos, to);
    }
    if (pos < end) segs.push({ text: line.slice(pos - start), cls: "" });
    out.push(segs);
    start = end + 1;
  }
  return out;
}
