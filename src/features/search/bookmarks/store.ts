/**
 * Bookmarks, persisted per project in localStorage: line bookmarks (F3) and
 * file / folder bookmarks, kept in named bookmark lists (one is the default
 * that new bookmarks go to). A line bookmark may carry a mnemonic (0-9 / A-Z,
 * unique: ⌥F3, ⌃⇧digit) and a description.
 */
import { create } from "zustand";
import type { MenuItem } from "@/ui";
import { openEditorPaths } from "@/editor/api";
import { archiveDiskPath } from "@/platform/fileManager";
import { movedPath, pendingFileMoves } from "@/platform/fileOps";
import { call, commands, isErrorKind, isTauri, type FileMove } from "@/platform/ipc";
import { clip, sanitizeLineMark, type LineMark } from "@/platform/lineMark";
import { insideAnyOf } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { projectRelative } from "@/platform/projectRoots";
import { isVirtualUri } from "@/platform/virtualDocs";
import { loadJson, saveJson } from "../common/open";

/** A `lost` one is greyed out. */
export interface Bookmark extends LineMark {
  path: string;
  /** Line text when the bookmark was set / last moved. */
  text: string;
  created: number;
  /** `0`-`9` or `A`-`Z`; at most one bookmark has each. */
  mnemonic?: string;
  /** User text shown instead of the line (F3 on a selection, Rename). */
  description?: string;
  /** Id of its bookmark list; unset until stored (then the default list). */
  list?: string;
}

/** A bookmarked file or folder (project view / editor tab). */
export interface PathBookmark {
  path: string;
  dir: boolean;
  list: string;
  created: number;
}

export interface BookmarkList {
  id: string;
  name: string;
}

export const MNEMONICS = [..."1234567890", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

export function isMnemonic(c: unknown): c is string {
  return typeof c === "string" && /^[0-9A-Z]$/.test(c);
}

const KEY_PREFIX = "openidea.bookmarks.v1:";
/** Lists and file / folder bookmarks; line bookmarks stay under `KEY_PREFIX` (readable by older versions). */
const LISTS_PREFIX = "openidea.bookmarkLists.v1:";
export const BOOKMARK_PREVIEW_KEY = "openidea.bookmarks.previewEnabled.v1";
export const BOOKMARK_AUTOSCROLL_KEY = "openidea.bookmarks.autoscrollToSource.v1";
export const BOOKMARK_GROUP_LINES_KEY = "openidea.bookmarks.groupLineBookmarks.v1";
export const BOOKMARK_ASK_BEFORE_DELETE_KEY = "openidea.bookmarks.askBeforeDelete.v1";
export const DEFAULT_LIST_ID = "default";

// --- pure helpers -----------------------------------------------------------

export function sortBookmarks(list: readonly Bookmark[]): Bookmark[] {
  return [...list].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}

/** Whether `b` is what `a` points to: the bookmark of a line, or with `created` that one of several there. */
export const isSameMark = (a: BookmarkTarget, b: BookmarkTarget) =>
  a.path === b.path &&
  a.line === b.line &&
  !a.lost === !b.lost &&
  (a.created === undefined || b.created === undefined || a.created === b.created);

export function hasBookmark(list: readonly Bookmark[], path: string, line: number): boolean {
  return !!bookmarkAt(list, { path, line });
}

export function bookmarkAt(list: readonly Bookmark[], target: LineTarget): Bookmark | undefined {
  return list.find((b) => isSameMark(b, target));
}

/** F3: removes the line's bookmark or adds one (`description`: the selected text, as IDEA). */
export function toggleBookmark(
  list: readonly Bookmark[],
  path: string,
  line: number,
  text: string,
  now = Date.now(),
  description?: string | null,
): Bookmark[] {
  if (hasBookmark(list, path, line)) return list.filter((b) => !isSameMark(b, { path, line }));
  const b: Bookmark = { path, line, text: clip(text), created: now };
  if (description?.trim()) b.description = clip(description);
  return sortBookmarks([...list, b]);
}

/**
 * Gives the line's bookmark (created if needed) `mnemonic`, taking it from any
 * other bookmark; `null` turns it into a plain bookmark. `description` replaces
 * the description when given (empty clears it).
 */
export function assignMnemonic(
  list: readonly Bookmark[],
  path: string,
  line: number,
  text: string,
  mnemonic: string | null,
  description?: string,
  now = Date.now(),
): Bookmark[] {
  const here = (b: Bookmark) => isSameMark(b, { path, line });
  const out = list.filter((b) => !here(b)).map((b) => (mnemonic && b.mnemonic === mnemonic ? withoutMnemonic(b) : b));
  const b: Bookmark = { ...(list.find(here) ?? { path, line, text: clip(text), created: now }) };
  if (mnemonic) b.mnemonic = mnemonic;
  else delete b.mnemonic;
  if (description !== undefined) {
    if (description.trim()) b.description = clip(description);
    else delete b.description;
  }
  return sortBookmarks([...out, b]);
}

function withoutMnemonic(b: Bookmark): Bookmark {
  const { mnemonic: _, ...rest } = b;
  return rest;
}

/** ⌃⇧digit: the line already has `mnemonic` → remove the bookmark; otherwise assign it. */
export function toggleMnemonic(
  list: readonly Bookmark[],
  path: string,
  line: number,
  text: string,
  mnemonic: string,
): Bookmark[] {
  if (bookmarkAt(list, { path, line })?.mnemonic === mnemonic)
    return list.filter((b) => !isSameMark(b, { path, line }));
  return assignMnemonic(list, path, line, text, mnemonic);
}

export function bookmarkByMnemonic(list: readonly Bookmark[], mnemonic: string): Bookmark | undefined {
  return list.find((b) => b.mnemonic === mnemonic);
}

/** Rename (F2 in the Bookmarks view): an empty description shows the line again. */
export function describeBookmark(list: readonly Bookmark[], target: LineTarget, description: string): Bookmark[] {
  return list.map((b) => {
    if (!isSameMark(b, target)) return b;
    const { description: _, ...rest } = b;
    return description.trim() ? { ...rest, description: clip(description) } : rest;
  });
}

/** What the Bookmarks view and popup show for a bookmark. */
export function bookmarkLabel(b: Bookmark): string {
  return b.description?.trim() || b.text.trim();
}

export function removeBookmarks(list: readonly Bookmark[], pred: (b: Bookmark) => boolean): Bookmark[] {
  return list.filter((b) => !pred(b));
}

export function linesOf(list: readonly Bookmark[], path: string): number[] {
  return list
    .filter((b) => b.path === path)
    .map((b) => b.line)
    .sort((a, b) => a - b);
}

/** Lines of `path`'s bookmarks with their mnemonics (gutter), sorted by line. */
export function marksOf(list: readonly Bookmark[], path: string): Array<{ line: number; mnemonic: string | null }> {
  return list
    .filter((b) => b.path === path)
    .map((b) => ({ line: b.line, mnemonic: b.mnemonic ?? null }))
    .sort((a, b) => a.line - b.line);
}

function sanitize(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return [];
  return sortBookmarks(
    raw
      .filter(
        (b): b is Bookmark =>
          !!b &&
          typeof b === "object" &&
          typeof (b as Bookmark).path === "string" &&
          Number.isInteger((b as Bookmark).line),
      )
      .map((b) => {
        const out: Bookmark = {
          path: b.path,
          line: Math.max(0, b.line),
          text: String(b.text ?? ""),
          created: Number(b.created) || 0,
        };
        Object.assign(out, sanitizeLineMark(b));
        if (isMnemonic(b.mnemonic)) out.mnemonic = b.mnemonic;
        if (typeof b.description === "string" && b.description.trim()) out.description = b.description;
        if (typeof b.list === "string" && b.list) out.list = b.list;
        return out;
      }),
  );
}

// --- lists -------------------------------------------------------------------

/** Everything persisted for a project. */
export interface BookmarkData {
  items: Bookmark[];
  paths: PathBookmark[];
  lists: BookmarkList[];
  defaultList: string;
}

export function pathBookmarkAt(
  paths: readonly PathBookmark[],
  { path, dir }: { path: string; dir: boolean },
): PathBookmark | undefined {
  return paths.find((b) => b.path === path && b.dir === dir);
}

/** Adds `targets` to the default list, or removes them all when every one is bookmarked already. */
export function togglePathBookmarks(
  data: BookmarkData,
  targets: ReadonlyArray<{ path: string; dir: boolean }>,
  now = Date.now(),
): BookmarkData {
  if (!targets.length) return data;
  const all = targets.every((t) => pathBookmarkAt(data.paths, t));
  const set = new Set(targets.map(targetKey));
  if (all) return { ...data, paths: data.paths.filter((b) => !set.has(targetKey(b))) };
  const added = targets
    .filter((t) => !pathBookmarkAt(data.paths, t))
    .map((t) => ({ path: t.path, dir: t.dir, list: data.defaultList, created: now }));
  return { ...data, paths: sortPaths([...data.paths, ...added]) };
}

/**
 * Puts `files` into list `list` as file bookmarks (IDEA's Bookmark Open Tabs…). A file has one file bookmark,
 * so one bookmarked in another list moves to `list`.
 */
export function fileBookmarksInList(
  data: BookmarkData,
  files: readonly string[],
  list: string,
  now = Date.now(),
): BookmarkData {
  if (!files.length || !data.lists.some((l) => l.id === list)) return data;
  const moved = moveBookmarks(
    data,
    files.map((path) => ({ path })),
    list,
  );
  const have = new Set(moved.paths.map(targetKey));
  const added = [...new Set(files)]
    .filter((path) => !have.has(path))
    .map((path) => ({ path, dir: false, list, created: now }));
  return added.length ? { ...moved, paths: sortPaths([...moved.paths, ...added]) } : moved;
}

function sortPaths(list: readonly PathBookmark[]): PathBookmark[] {
  return [...list].sort((a, b) => a.path.localeCompare(b.path));
}

function newListId(lists: readonly BookmarkList[]): string {
  for (let i = lists.length + 1; ; i++) if (!lists.some((l) => l.id === `list${i}`)) return `list${i}`;
}

/** Error text for a proposed list name, or null when valid. */
export function validateListName(lists: readonly BookmarkList[], name: string, ownId?: string): string | null {
  const n = name.trim();
  if (!n) return "Name cannot be empty";
  return lists.some((l) => l.id !== ownId && l.name === n) ? `A list named '${n}' already exists` : null;
}

export function createList(data: BookmarkData, name: string): { data: BookmarkData; id: string } {
  const id = newListId(data.lists);
  return { id, data: { ...data, lists: [...data.lists, { id, name: name.trim() }] } };
}

export function renameList(data: BookmarkData, id: string, name: string): BookmarkData {
  return { ...data, lists: data.lists.map((l) => (l.id === id ? { ...l, name: name.trim() } : l)) };
}

export function setDefaultList(data: BookmarkData, id: string): BookmarkData {
  return data.lists.some((l) => l.id === id) ? { ...data, defaultList: id } : data;
}

/** Deletes a list with its bookmarks; the default moves to the first remaining list (a fresh one when none). */
export function deleteList(data: BookmarkData, id: string, fallbackName: string): BookmarkData {
  const lists = data.lists.filter((l) => l.id !== id);
  const next: BookmarkData = {
    items: data.items.filter((b) => b.list !== id),
    paths: data.paths.filter((b) => b.list !== id),
    lists: lists.length ? lists : [{ id: DEFAULT_LIST_ID, name: fallbackName }],
    defaultList: data.defaultList,
  };
  if (!next.lists.some((l) => l.id === next.defaultList)) next.defaultList = next.lists[0]!.id;
  return next;
}

/** What a bookmark points to: a line (`path` + `line`), a file or a folder (`dir`). */
export type BookmarkTarget = { path: string; line?: number; dir?: boolean; lost?: boolean; created?: number };

/** A line's bookmark, or a `lost` one that was there. */
export type LineTarget = { path: string; line: number; lost?: boolean; created?: number };

/** Tells a folder from a file with its path, which another branch can have. */
export const targetKey = (b: BookmarkTarget) => (b.dir ? `${b.path}/` : b.path);

export function moveBookmarks(data: BookmarkData, refs: readonly BookmarkTarget[], to: string): BookmarkData {
  if (!data.lists.some((l) => l.id === to)) return data;
  const paths = new Set(refs.filter((r) => r.line === undefined).map(targetKey));
  return {
    ...data,
    items: data.items.map((b) => (refs.some((r) => isSameMark(r, b)) ? { ...b, list: to } : b)),
    paths: data.paths.map((b) => (paths.has(targetKey(b)) ? { ...b, list: to } : b)),
  };
}

/** Whether `b` is greyed out: its file or folder is not on disk (IDEA's InvalidBookmark). */
export const isBookmarkMissing = (missing: ReadonlySet<string>, b: BookmarkTarget) => missing.has(targetKey(b));

/** Whether `b` is on disk, once the disk has answered if it is being looked up. */
export async function isBookmarkThere(b: BookmarkTarget): Promise<boolean> {
  // oxlint-disable-next-line no-await-in-loop -- a newer lookup can replace the one waited for
  for (let lookup; (lookup = lookups.get(targetKey(b)));) await lookup;
  return !isBookmarkMissing(useBookmarks.getState().missing, b);
}

/** Opens a bookmark whose file is there or still has a tab; looks again for a missing one first. */
export async function openBookmark(b: BookmarkTarget, open: () => unknown) {
  const { scope, missing } = useBookmarks.getState();
  const key = targetKey(b);
  const gone = isBookmarkMissing(missing, b);
  const hasTab = !b.dir && openEditorPaths().includes(b.path);
  if (!hasTab && (gone || lookups.has(key))) {
    if (gone) await checkBookmarkFiles((other) => targetKey(other) === key);
    if (!(await isBookmarkThere(b)) || useBookmarks.getState().scope !== scope) return;
  }
  return open();
}

/** Bookmarks that another file's bookmark was moved onto: they stay when that file leaves again. */
const covered = new WeakSet<object>();

/** `next` replaces `b` in the list and is the same bookmark. */
export function replaced<T extends object>(b: T, next: T): T {
  if (covered.has(b)) covered.add(next);
  return next;
}

/**
 * Files were renamed or moved: their bookmarks follow. Those of a missing file stay (IDEA's InvalidBookmark keeps its
 * URL), and where two meet both are kept.
 */
export function followMoves<T extends BookmarkTarget>(
  list: readonly T[],
  moves: readonly FileMove[],
  missing: ReadonlySet<string>,
): T[] {
  const place = (b: T) => `${targetKey(b)}\0${b.line}`;
  const next = list.map((b) => {
    const path = movedPath(b.path, moves);
    return path === b.path || isBookmarkMissing(missing, b) || covered.delete(b) ? b : { ...b, path };
  });
  const landed = new Set(next.filter((b, i) => b !== list[i]).map(place));
  next.forEach((b, i) => {
    if (b === list[i] && landed.has(place(b))) covered.add(b);
  });
  return next;
}

export function followFileMoves(moves: readonly FileMove[]) {
  const { missing } = useBookmarks.getState();
  updateBookmarkData((d) => ({
    ...d,
    items: sortBookmarks(followMoves(d.items, moves, missing)),
    paths: sortPaths(followMoves(d.paths, moves, missing)),
  }));
}

function sanitizeData(raw: unknown, items: Bookmark[], projectName: string): BookmarkData {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const lists: BookmarkList[] = [];
  for (const l of Array.isArray(o.lists) ? o.lists : []) {
    const id = (l as BookmarkList | null)?.id;
    const name = (l as BookmarkList | null)?.name;
    if (typeof id === "string" && id && typeof name === "string" && !lists.some((x) => x.id === id))
      lists.push({ id, name: name.trim() || id });
  }
  if (!lists.length) lists.push({ id: DEFAULT_LIST_ID, name: projectName });
  const ids = new Set(lists.map((l) => l.id));
  const defaultList = typeof o.defaultList === "string" && ids.has(o.defaultList) ? o.defaultList : lists[0]!.id;
  const paths = (Array.isArray(o.paths) ? o.paths : [])
    .filter((b): b is PathBookmark => !!b && typeof b === "object" && typeof (b as PathBookmark).path === "string")
    .map((b) => ({
      path: b.path,
      dir: b.dir === true,
      list: typeof b.list === "string" && ids.has(b.list) ? b.list : defaultList,
      created: Number(b.created) || 0,
    }));
  return {
    // Bookmarks saved before lists existed belong to the default list.
    items: items.map((b) => (b.list && ids.has(b.list) ? b : { ...b, list: defaultList })),
    paths: sortPaths(paths),
    lists,
    defaultList,
  };
}

// --- store ------------------------------------------------------------------

interface BookmarksState extends BookmarkData {
  scope: string | null;
  /** Targets that are not on disk; not saved, see `checkBookmarkFiles`. */
  missing: ReadonlySet<string>;
}

const projectName = (scope: string) => scope.slice(scope.lastIndexOf("/") + 1) || scope;

const EMPTY: BookmarkData = {
  items: [],
  paths: [],
  lists: [{ id: DEFAULT_LIST_ID, name: "Bookmarks" }],
  defaultList: DEFAULT_LIST_ID,
};

export const useBookmarks = create<BookmarksState>(() => ({ scope: null, missing: new Set(), ...EMPTY }));

/** A line bookmark's key in the tree. */
export const markKey = (b: Bookmark) => `b:${b.path}:${b.line}:${b.created}`;

/** The tree's selection and expansion, shared with the toolbar; its view options are remembered. */
export const useBookmarkTreeState = create<{
  selected: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  showPreview: boolean;
  autoscroll: boolean;
  /** Line bookmarks are under their file (IDEA: on); off, they are directly in the list. */
  groupLines: boolean;
  /** Deleting a list or several bookmarks at once is confirmed first (IDEA: on). */
  askBeforeDelete: boolean;
}>(() => ({
  selected: new Set(),
  expanded: new Set(),
  showPreview: loadJson(BOOKMARK_PREVIEW_KEY, false),
  autoscroll: loadJson(BOOKMARK_AUTOSCROLL_KEY, false),
  groupLines: loadJson(BOOKMARK_GROUP_LINES_KEY, true),
  askBeforeDelete: loadJson(BOOKMARK_ASK_BEFORE_DELETE_KEY, true),
}));

export function setAskBeforeDelete(askBeforeDelete: boolean) {
  useBookmarkTreeState.setState({ askBeforeDelete });
  saveJson(BOOKMARK_ASK_BEFORE_DELETE_KEY, askBeforeDelete);
}

/** The Bookmarks tool window's ⋮ menu entries. */
export function useBookmarksHeaderMenu(): MenuItem[] {
  const autoscroll = useBookmarkTreeState((s) => s.autoscroll);
  const groupLines = useBookmarkTreeState((s) => s.groupLines);
  const askBeforeDelete = useBookmarkTreeState((s) => s.askBeforeDelete);
  return [
    {
      id: "autoscroll",
      label: "Autoscroll to Source",
      checked: autoscroll,
      run: () => {
        const enabled = !useBookmarkTreeState.getState().autoscroll;
        useBookmarkTreeState.setState({ autoscroll: enabled });
        saveJson(BOOKMARK_AUTOSCROLL_KEY, enabled);
      },
    },
    {
      id: "groupLines",
      label: "Group Line Bookmarks by File",
      checked: groupLines,
      run: () => {
        const { groupLines: grouped, selected, expanded } = useBookmarkTreeState.getState();
        const enabled = !grouped;
        // The selected bookmarks stay in view under their files.
        const files = useBookmarks
          .getState()
          .items.filter((b) => enabled && selected.has(markKey(b)))
          .map((b) => `f:${b.list}:${b.path}`);
        useBookmarkTreeState.setState({ groupLines: enabled, expanded: new Set([...expanded, ...files]) });
        saveJson(BOOKMARK_GROUP_LINES_KEY, enabled);
      },
    },
    {
      id: "askBeforeDelete",
      label: "Ask Before Deleting Multiple Bookmarks",
      checked: askBeforeDelete,
      run: () => setAskBeforeDelete(!useBookmarkTreeState.getState().askBeforeDelete),
    },
  ];
}

useBookmarks.subscribe((s, prev) => {
  if (s.scope !== prev.scope) {
    useBookmarkTreeState.setState({ selected: new Set(), expanded: new Set() });
    return;
  }
  const keys: string[] = [];
  if (s.items !== prev.items)
    for (const b of addedBookmarks(prev.items, s.items, (b) => `${b.path}:${b.line}`))
      keys.push(`l:${b.list}`, `f:${b.list}:${b.path}`);
  if (s.paths !== prev.paths) for (const p of addedBookmarks(prev.paths, s.paths, targetKey)) keys.push(`l:${p.list}`);
  if (!keys.length) return;
  const { expanded } = useBookmarkTreeState.getState();
  if (keys.every((k) => expanded.has(k))) return;
  useBookmarkTreeState.setState({ expanded: new Set([...expanded, ...keys]) });
});

function addedBookmarks<T extends { created: number }>(previous: T[], current: T[], key: (b: T) => string): T[] {
  const previousAt = new Map(previous.map((b) => [key(b), b.created]));
  const currentAt = new Map(current.map((b) => [key(b), b.created]));
  // A rename or line edit preserves the creation time. Match unchanged locations first since two bookmarks can
  // share a timestamp.
  const relocated = new Map<number, number>();
  for (const b of previous) {
    if (currentAt.get(key(b)) !== b.created) relocated.set(b.created, (relocated.get(b.created) ?? 0) + 1);
  }
  return current.filter((b) => {
    if (previousAt.get(key(b)) === b.created) return false;
    const remaining = relocated.get(b.created) ?? 0;
    if (remaining === 0) return true;
    relocated.set(b.created, remaining - 1);
    return false;
  });
}

export function loadBookmarks(scope: string | null) {
  const missing = new Set<string>();
  lookups.clear();
  if (!scope) return useBookmarks.setState({ scope, missing, ...EMPTY });
  const items = sanitize(loadJson<unknown>(KEY_PREFIX + scope, []));
  useBookmarks.setState({
    scope,
    missing,
    ...sanitizeData(loadJson<unknown>(LISTS_PREFIX + scope, null), items, projectName(scope)),
  });
  void checkBookmarkFiles();
}

/**
 * Whether nothing of the bookmark's kind is at its path; for an entry of an archive, whether the archive is gone.
 * Undefined when the disk gives no answer.
 */
async function isGone({ path, dir }: BookmarkTarget): Promise<boolean | undefined> {
  const onDisk = archiveDiskPath(path);
  try {
    return (await call(commands.fsEntryKind(onDisk))) !== (dir && onDisk === path ? "dir" : "file");
  } catch (e) {
    // `invalidInput`: a parent folder was replaced by a file.
    return isErrorKind(e, "notFound") || isErrorKind(e, "invalidInput") || undefined;
  }
}

/** The latest lookup of each target; an answer counts only while its lookup is still here. */
const lookups = new Map<string, Promise<void>>();

/** Looks up which bookmarked files and folders are on disk: all of them, or the `affected` ones. */
export async function checkBookmarkFiles(affected: (b: BookmarkTarget) => boolean = () => true): Promise<void> {
  if (!isTauri()) return;
  // Until a move is reported, the bookmarks of the moved file have its old path.
  const moving = pendingFileMoves(useBookmarks.getState().scope);
  if (moving) await moving;
  // The host being connected to may answer already; asked again once the project is open.
  if (useProject.getState().opening) return;
  const { items, paths } = useBookmarks.getState();
  const targets = new Map(
    [...items, ...paths]
      .filter((b) => !isVirtualUri(b.path) && affected(b))
      .map((b: BookmarkTarget) => [targetKey(b), b]),
  );
  await Promise.all(
    [...targets].map(([key, b]) => {
      const lookup: Promise<void> = isGone(b).then((gone) => {
        if (lookups.get(key) !== lookup) return;
        lookups.delete(key);
        // The file may be the one being moved: its bookmarks follow first.
        if (gone && pendingFileMoves(useBookmarks.getState().scope))
          return checkBookmarkFiles((other) => targetKey(other) === key);
        const { missing } = useBookmarks.getState();
        if (gone === undefined || missing.has(key) === gone) return;
        const next = new Set(missing);
        if (gone) next.add(key);
        else next.delete(key);
        useBookmarks.setState({ missing: next });
      });
      lookups.set(key, lookup);
      return lookup;
    }),
  );
}

/** For files that change without an event: outside the project's folders, or on a disk mounted again. */
export function recheckBookmarkFiles() {
  const { missing } = useBookmarks.getState();
  void checkBookmarkFiles((b) => isBookmarkMissing(missing, b) || projectRelative(b.path) === null);
}

/** Files or folders at or above the bookmarked ones changed on disk. */
export function checkBookmarksIn(changed: readonly string[]) {
  const isChanged = insideAnyOf(changed);
  void checkBookmarkFiles((b) => isChanged(archiveDiskPath(b.path)));
}

/** Changes lists / file bookmarks (and line bookmarks); new line bookmarks go to the default list. */
export function updateBookmarkData(fn: (data: BookmarkData) => BookmarkData) {
  const { scope, items, paths, lists, defaultList } = useBookmarks.getState();
  const prev: BookmarkData = { items, paths, lists, defaultList };
  const next = fn(prev);
  if (next === prev) return;
  const known = new Set([...items, ...paths].map(targetKey));
  const filled = next.items.some((b) => !b.list)
    ? next.items.map((b) => (b.list ? b : { ...b, list: next.defaultList }))
    : next.items;
  useBookmarks.setState({ ...next, items: filled });
  if ([...filled, ...next.paths].some((b) => !known.has(targetKey(b))))
    void checkBookmarkFiles((b) => !known.has(targetKey(b)));
  if (!scope) return;
  if (filled !== items) saveJson(KEY_PREFIX + scope, filled);
  if (next.paths !== paths || next.lists !== lists || next.defaultList !== defaultList)
    saveJson(LISTS_PREFIX + scope, { lists: next.lists, defaultList: next.defaultList, paths: next.paths });
}

export function updateBookmarks(fn: (list: readonly Bookmark[]) => Bookmark[]) {
  updateBookmarkData((data) => {
    const items = fn(data.items);
    return items === data.items ? data : { ...data, items };
  });
}

// --- popups -----------------------------------------------------------------

export interface MnemonicTarget {
  path: string;
  line: number;
  /** Line text, for a bookmark created by the chooser. */
  text: string;
  /** Where to show the chooser (the caret); centred without. */
  at?: { x: number; y: number };
}

interface BookmarkPopupsState {
  /** ⌥F3: the mnemonic chooser for this line. */
  chooser: MnemonicTarget | null;
  /** ⌘F3: the Bookmarks popup. */
  list: boolean;
  /** Edit Description dialog (F2 in the Bookmarks view / popup). */
  editing: LineTarget | null;
  /** New / rename bookmark list dialog; `then` receives the new list's id. */
  naming: { listId?: string; then?: (id: string) => void } | null;
}

export const useBookmarkPopups = create<BookmarkPopupsState>(() => ({
  chooser: null,
  list: false,
  editing: null,
  naming: null,
}));
