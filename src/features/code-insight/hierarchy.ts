/** Call / type / method hierarchy state, with lazily expanded levels. */
import { create } from "zustand";
import type {
  CallHierarchy,
  HierarchyDirection,
  HierarchyItem,
  OutlineItem,
  Pos,
  RequestId,
  SymbolKind,
  TypeHierarchy,
} from "@/bindings";
import {
  classAt,
  classItem,
  isPythonPath,
  projectPythonHierarchy,
  librarySubtypes,
  pythonAncestorsWithLibraries,
  pythonSubtypes,
  type LibraryDeps,
} from "@/editor/navigation/pythonHierarchy";
import { incompleteNote } from "@/editor/lsp/lsp";
import {
  baseName,
  isUnplaced,
  outlineSignature,
  overridersInType,
  placeItem,
  promptOutline,
} from "@/editor/navigation/structureNav";
import { foreground, inForeground, onForeground } from "@/editor/lsp/foreground";
import { rangeContains } from "@/editor/lsp/positions";
import { IpcError, call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { toolWindowService } from "@/workbench/contributions";
import { basename } from "@/platform/project";
import {
  caretContext,
  caretSynced,
  hint,
  isUnavailable,
  lspRequest,
  readManyFileLines,
  reportError,
  withDocument,
  type CaretContext,
} from "./ipc";
import { tx } from "@/platform/i18n";

/** `method`: the type hierarchy of the class declaring a method, each class marked by whether it defines the method. */
export type HierarchyMode = "call" | "type" | "method";

/** Whether a class of a method hierarchy declares the method itself. */
export type MethodPresence = "defines" | "absent";

export interface HierarchyNode {
  id: string;
  item: HierarchyItem;
  /** Set when the node repeats an ancestor: it is kept a leaf and marked "recursive". */
  recursion?: boolean;
}

export interface HierarchyRoot {
  name: string;
  path: string;
  line: number;
  col: number;
  /** The server's detail for the root type (its package for Java), shown beside the name. */
  detail?: string | null;
  /** Method hierarchy: the method's signature as the outline names it (`eat(String)`); the root is its class. */
  method?: string;
  /** The root as it was opened, when the server resolved it to this declaration: requests keep asking there. */
  openedAt?: HierarchyRoot;
  /** The file it was opened in, when its requests ask in another one: a method called from there. */
  openedIn?: string;
  /** The server's item while its place isn't known (see `isUnplaced`). */
  unplaced?: HierarchyItem;
}

/** The file `root` was opened in: the scope's current file. */
export const openedPath = (root: HierarchyRoot) => root.openedIn ?? openedAt(root).path;

/** Where the requests for `root` ask: another project's server may not know what the one asked first does. */
export const openedAt = (root: HierarchyRoot) => root.openedAt ?? root;

/** `opened` at the declaration the server resolved it to. */
function declaredRoot(opened: HierarchyRoot, item: HierarchyItem, mode: HierarchyMode): HierarchyRoot {
  const { line, col } = item.selectionRange.start;
  // jdtls names a method with its signature and a nested type `Outer$Inner`: the plain name stays the title.
  const plain = mode === "call" ? baseName(item.name) : baseName(item.name).split(/[.$]/).pop();
  return {
    ...opened,
    name: plain === opened.name ? opened.name : item.name,
    path: item.path,
    line,
    col,
    // A type shows its package, like the types below it.
    ...(mode !== "call" && { detail: item.detail }),
    openedAt: opened,
    ...(isUnplaced(item) && { unplaced: item }),
  };
}

/** `item` at its declaration, for one the server gave no place. */
export const placedItem = (item: HierarchyItem) =>
  placeItem(item, (path) => withDocument(path, (doc) => promptOutline(call(commands.docOutline(doc)))));

/** Moves the shown root to its declaration, after the tree is shown: a class to decompile can take a while. */
async function placeRoot(unplaced: HierarchyItem) {
  const item = await placeItem(unplaced, (path) => withDocument(path, (doc) => call(commands.docOutline(doc))));
  const { root } = useHierarchy.getState();
  if (root?.unplaced !== unplaced || isUnplaced(item)) return;
  const { line, col } = item.selectionRange.start;
  useHierarchy.setState({ root: { ...root, line, col, unplaced: undefined } });
}

interface HierarchyState {
  mode: HierarchyMode;
  direction: HierarchyDirection;
  root: HierarchyRoot | null;
  /** Parent id ("root" for the top level) → loaded children. */
  children: ReadonlyMap<string, HierarchyNode[]>;
  /** Parent ids whose children failed to load. */
  failed: ReadonlySet<string>;
  /** Parent id → why its children may be missing callers. */
  notes: ReadonlyMap<string, string>;
  /** Method hierarchy: node id → whether its class defines the method (absent: not known yet, or undecidable). */
  presence: ReadonlyMap<string, MethodPresence>;
  loading: boolean;
  /** True while Expand All is loading levels; its toolbar button is disabled meanwhile. */
  expandingAll: boolean;
  /** Ids of the expanded nodes, so a tab shown again keeps its tree open. */
  expanded: readonly string[];
  /** Bumped per (re)query so stale responses are dropped and the tree resets. */
  generation: number;
  /** Content tabs; the selected one's hierarchy is the state above. */
  tabs: readonly HierarchyTab[];
  active: number | null;
}

/** The hierarchy of a tab that isn't selected. */
export type SavedHierarchy = Pick<
  HierarchyState,
  "mode" | "direction" | "root" | "children" | "failed" | "notes" | "presence" | "loading" | "expanded"
>;

export interface HierarchyTab {
  id: number;
  /** Pinned: a new hierarchy opens beside it instead of taking its place. */
  pinned: boolean;
  /** Null for the selected tab. */
  saved: SavedHierarchy | null;
}

export const ROOT_ID = "root";

export const useHierarchy = create<HierarchyState>(() => ({
  mode: "call",
  direction: "incoming",
  root: null,
  children: new Map(),
  failed: new Set(),
  notes: new Map(),
  presence: new Map(),
  loading: false,
  expandingAll: false,
  expanded: [ROOT_ID],
  generation: 0,
  tabs: [],
  active: null,
}));

let tabSeq = 0;

function saved(s: HierarchyState): SavedHierarchy {
  const { mode, direction, root, children, failed, notes, presence, loading, expanded } = s;
  return { mode, direction, root, children, failed, notes, presence, loading, expanded };
}

/** A tab's mode, direction and root: the live state's for the selected one. */
export function tabHierarchy(s: HierarchyState, tab: HierarchyTab): SavedHierarchy {
  return tab.saved ?? saved(s);
}

/**
 * As IDEA: a new hierarchy takes the place of the selected tab unless it is pinned,
 * then it opens in a tab of its own.
 */
function openTab() {
  const s = useHierarchy.getState();
  const current = s.tabs.find((t) => t.id === s.active);
  cancelInflight();
  if (current && !current.pinned) {
    // The replaced tree's late answers must not set the new root.
    useHierarchy.setState({ generation: s.generation + 1, expandingAll: false });
    return;
  }
  const id = ++tabSeq;
  useHierarchy.setState({
    tabs: [
      ...s.tabs.map((t) => (t.id === s.active ? { ...t, saved: saved(s) } : t)),
      { id, pinned: false, saved: null },
    ],
    active: id,
    root: null,
    children: new Map(),
    failed: new Set(),
    notes: new Map(),
    presence: new Map(),
    loading: false,
    expandingAll: false,
    expanded: [ROOT_ID],
    generation: s.generation + 1,
  });
}

export function selectHierarchyTab(id: number) {
  const s = useHierarchy.getState();
  const target = s.tabs.find((t) => t.id === id);
  if (id === s.active || !target?.saved) return;
  lastTurn++;
  cancelInflight();
  const next = target.saved;
  useHierarchy.setState({
    ...next,
    loading: false,
    expandingAll: false,
    generation: s.generation + 1,
    active: id,
    tabs: s.tabs.map((t) => (t.id === s.active ? { ...t, saved: saved(s) } : t.id === id ? { ...t, saved: null } : t)),
  });
  // Its requests were dropped when it was left: load it again.
  if (next.loading) void loadRoot();
}

/** Closes a tab; the tool window goes with the last one. */
export function closeHierarchyTab(id: number) {
  const s = useHierarchy.getState();
  const at = s.tabs.findIndex((t) => t.id === id);
  if (at < 0) return;
  const rest = s.tabs.filter((t) => t.id !== id);
  if (!rest.length) {
    closeHierarchy();
    return;
  }
  if (id !== s.active) {
    useHierarchy.setState({ tabs: rest });
    return;
  }
  useHierarchy.setState({ tabs: rest, active: null });
  selectHierarchyTab((s.tabs[at + 1] ?? s.tabs[at - 1])!.id);
}

export function pinHierarchyTab(id: number, pinned: boolean) {
  useHierarchy.setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, pinned } : t)) }));
}

/**
 * A method hierarchy not opened yet gives way to one asked for or shown later, and to closing.
 * Not `generation`: the shown tree's own reloads bump that too.
 */
let lastTurn = 0;

/** Hierarchy requests the current tree still waits for. */
const inflight = new Set<RequestId>();

function cancelInflight() {
  abortExpandAll();
  for (const request of inflight) void commands.cancelRequest(request).catch(() => {});
  inflight.clear();
}

/** The window switched projects: the tree refers to the previous one's documents. */
export function resetHierarchy() {
  lastTurn++;
  cancelInflight();
  useHierarchy.setState((s) => ({
    root: null,
    children: new Map(),
    failed: new Set(),
    notes: new Map(),
    presence: new Map(),
    loading: false,
    expandingAll: false,
    expanded: [ROOT_ID],
    generation: s.generation + 1,
    tabs: [],
    active: null,
  }));
}

/** Closes the hierarchy's content tab; with no content left the tool window and its stripe button go. */
export function closeHierarchy() {
  resetHierarchy();
  toolWindowService().hide("hierarchy", { removeFromStripe: true });
}

/** The empty-result line of the hierarchy tree. */
export function noneFoundLabel(mode: HierarchyMode, direction: HierarchyDirection): string {
  if (mode === "call") return direction === "incoming" ? tx`— no callers found` : tx`— no callees found`;
  return direction === "incoming" ? tx`— no supertypes found` : tx`— no subtypes found`;
}

export function directionLabel(mode: HierarchyMode, direction: HierarchyDirection): string {
  if (mode === "call") return direction === "incoming" ? tx("Callers") : tx("Callees");
  return direction === "incoming" ? tx("Supertypes") : tx("Subtypes");
}

/** The tab title of the hierarchy tree, e.g. "Callers of main". */
export function hierarchyTitle(mode: HierarchyMode, direction: HierarchyDirection, name: string): string {
  if (mode === "call") return direction === "incoming" ? tx`Callers of ${name}` : tx`Callees of ${name}`;
  if (mode === "method") return tx`Method Hierarchy of ${name}`;
  return direction === "incoming" ? tx`Supertypes of ${name}` : tx`Subtypes of ${name}`;
}

/** `first`, then the items of `more` no item of `first` already names. */
function mergeItems(first: readonly HierarchyItem[], more: readonly HierarchyItem[]): HierarchyItem[] {
  const seen = new Set(first.map(itemKey));
  return [...first, ...more.filter((item) => !seen.has(itemKey(item)))];
}

/** The classes of installed packages. An older remote server lacks these commands: only the project's classes then. */
const PYTHON_LIBRARIES: LibraryDeps = {
  readFiles: readManyFileLines,
  moduleFile: (module, from) => call(commands.navPythonLibraryModule(module, from)),
  fileClasses: (path) => call(commands.navPythonFileClasses(path)),
  relatedClasses: (path, pos) =>
    inflightRequest((id) => call(commands.navPythonLibraryClasses(path, pos, id))).catch((e: unknown) => {
      if (isCancelled(e)) throw e;
      return [];
    }),
};

/**
 * Type hierarchy of the type at `pos`. A Python server's answer is merged with the
 * IDE's inheritance graph rather than trusted: pyrefly answers only what it resolved in
 * its own root (`object` for a class whose base lives in an attached project), so a
 * non-empty answer still misses the attached project's supertypes.
 */
async function typeHierarchy(
  path: string,
  doc: number,
  pos: Pos,
  direction: HierarchyDirection,
  rooted: boolean,
): Promise<TypeHierarchy> {
  const python = isPythonPath(path);
  let served: TypeHierarchy = { items: [] };
  let unavailable = false;
  try {
    served = await inflightRequest(async (id) => {
      if (rooted) {
        try {
          return await lspRequest(() => commands.lspRootedTypeHierarchy(id, doc, pos, direction));
        } catch (e) {
          // An older remote backend only lists the related types: the root stays where it was opened.
          if (
            !(e instanceof Error) ||
            !e.message.includes("command lsp_rooted_type_hierarchy is not available remotely")
          ) {
            throw e;
          }
        }
      }
      return { items: await lspRequest(() => commands.lspTypeHierarchy(id, doc, pos, direction)) };
    });
  } catch (e) {
    if (!python || !isUnavailable(e)) throw e;
    unavailable = true;
  }
  if (!python) return served;
  // `Base` in `class Middle(Base)`: the class declared on this line isn't the one asked about.
  const { root } = served;
  if (root && (root.path !== path || root.selectionRange.start.line !== pos.line)) return served;
  const hierarchy = await projectPythonHierarchy();
  const cls = classAt(hierarchy, path, pos);
  // Supertypes are the whole chain, subtypes only the direct ones: each node expands lazily.
  const graph =
    direction === "incoming"
      ? await pythonAncestorsWithLibraries(hierarchy, PYTHON_LIBRARIES, path, pos)
      : cls
        ? await pythonSubtypes(hierarchy, cls)
        : await librarySubtypes(hierarchy, PYTHON_LIBRARIES, path, pos);
  if (!graph) {
    if (unavailable) throw new IpcError({ kind: "notFound", message: "No type at the caret" });
    return served;
  }
  return { ...served, items: mergeItems(served.items, graph.map(classItem)) };
}

async function request(
  mode: HierarchyMode,
  doc: number,
  path: string,
  line: number,
  col: number,
  direction: HierarchyDirection,
  rooted = false,
): Promise<CallHierarchy> {
  if (mode !== "call")
    return { ...(await typeHierarchy(path, doc, { line, col }, direction, rooted)), incomplete: null };
  return inflightRequest((id) => lspRequest(() => commands.lspCallHierarchy(id, doc, { line, col }, direction)));
}

async function inflightRequest<T>(run: (id: RequestId) => Promise<T>): Promise<T> {
  const id = nextRequestId();
  inflight.add(id);
  try {
    return await run(id);
  } finally {
    inflight.delete(id);
  }
}

export function childId(parent: string, item: HierarchyItem): string {
  const p = item.selectionRange.start;
  return `${parent}/${item.path}:${p.line}:${p.col}:${item.name}`;
}

/** Position-unique key of a hierarchy item: the same symbol always has the same one. */
function itemKey(item: HierarchyItem): string {
  const p = item.selectionRange.start;
  return `${item.path}:${p.line}:${p.col}:${item.name}`;
}

/** The root's key, matching itemKey of the item its position resolves to. */
function rootKey(root: HierarchyRoot): string {
  return `${root.path}:${root.line}:${root.col}:${root.name}`;
}

/** Each node's position key plus its ancestors', so a child repeating one is a cycle. */
const nodeKeys = new WeakMap<HierarchyNode, readonly string[]>();

function setChildren(
  generation: number,
  parent: string,
  parentKeys: readonly string[],
  items: HierarchyItem[],
  note: string | null,
) {
  const s = useHierarchy.getState();
  if (s.generation !== generation) return;
  const ancestors = new Set(parentKeys);
  const seen = new Set<string>();
  const nodes: HierarchyNode[] = [];
  const children = new Map(s.children);
  children.set(parent, nodes);
  for (const item of items) {
    const id = childId(parent, item);
    if (seen.has(id)) continue;
    seen.add(id);
    const key = itemKey(item);
    // A recursive symbol arrives with a fresh id on every level (the id carries the
    // parent chain); only its position key reveals the cycle. Keep such a node a
    // leaf — expanding it again would request the same level forever.
    const node: HierarchyNode = ancestors.has(key) ? { id, item, recursion: true } : { id, item };
    if (node.recursion) children.set(id, []);
    nodeKeys.set(node, [...parentKeys, key]);
    nodes.push(node);
  }
  useHierarchy.setState({
    children,
    ...(note ? { notes: new Map(s.notes).set(parent, note) } : {}),
  });
}

type RootResult = "loaded" | "noTarget" | "failed" | "stale";

/** Loads the root's level. `quiet`: a position without a symbol isn't reported (the caller retries). */
async function loadRoot(quiet = false): Promise<RootResult> {
  const s = useHierarchy.getState();
  let root = s.root;
  if (!root) return "stale";
  const generation = s.generation + 1;
  cancelInflight();
  useHierarchy.setState({
    generation,
    children: new Map(),
    failed: new Set(),
    notes: new Map(),
    presence: new Map(),
    loading: true,
    expandingAll: false,
    expanded: [ROOT_ID],
  });
  try {
    if (s.mode === "method" && !root.method) {
      root = await methodRoot(root);
      if (useHierarchy.getState().generation !== generation) return "stale";
      useHierarchy.setState({ root });
    }
    const opened = openedAt(root);
    const {
      root: called,
      items,
      incomplete,
    } = await withDocument(opened.path, (doc) =>
      request(s.mode, doc, opened.path, opened.line, opened.col, s.direction, true),
    );
    if (useHierarchy.getState().generation !== generation) return "stale";
    useHierarchy.setState({ root: called ? declaredRoot(opened, called, s.mode) : opened });
    if (called && isUnplaced(called)) void placeRoot(called);
    const key = called ? itemKey(called) : rootKey(opened);
    setChildren(generation, ROOT_ID, [key], items, incomplete && incompleteNote(incomplete, opened.name));
    if (s.mode === "method" && root.method) void markPresence(generation, ROOT_ID, root.method);
    return "loaded";
  } catch (e) {
    if (useHierarchy.getState().generation !== generation) return "stale";
    const noTarget = e instanceof IpcError && e.kind === "notFound";
    if (quiet && noTarget) return "noTarget";
    useHierarchy.setState((st) => ({ failed: new Set(st.failed).add(ROOT_ID) }));
    reportError(e);
    return noTarget ? "noTarget" : "failed";
  } finally {
    if (useHierarchy.getState().generation === generation) useHierarchy.setState({ loading: false });
  }
}

const CALLABLE = new Set<SymbolKind>(["function", "method", "constructor"]);
const TYPES = new Set<SymbolKind>(["class", "interface", "struct", "enum", "trait"]);

const before = (a: Pos, b: Pos) => a.line < b.line || (a.line === b.line && a.col <= b.col);

/** The innermost outline symbol of `kinds` whose extent contains `pos`. */
export function enclosingDeclaration(
  items: readonly OutlineItem[],
  pos: Pos,
  kinds: ReadonlySet<SymbolKind>,
): OutlineItem | null {
  for (const item of items) {
    if (!before(item.range.start, pos) || !before(pos, item.range.end)) continue;
    return enclosingDeclaration(item.children, pos, kinds) ?? (kinds.has(item.kind) ? item : null);
  }
  return null;
}

/** IDEA: inside a method / class body the hierarchy is the enclosing declaration's. */
async function enclosingRoot(c: CaretContext, mode: HierarchyMode): Promise<HierarchyRoot | null> {
  try {
    const outline = await call(commands.docOutline(c.doc));
    const decl = enclosingDeclaration(outline, { line: c.line, col: c.col }, mode === "call" ? CALLABLE : TYPES);
    if (!decl) return null;
    const at = decl.selection_range.start;
    return { name: decl.name, path: c.path, line: at.line, col: at.col };
  } catch {
    return null;
  }
}
/**
 * Marks each class of a method hierarchy level by whether it declares the method, from its outline.
 * A class whose outline can't tell (a library class, a generic base the server must settle) stays unmarked.
 */
async function markPresence(generation: number, parent: string, signature: string) {
  const nodes = useHierarchy.getState().children.get(parent) ?? [];
  const outlines = new Map<string, Promise<OutlineItem[] | null>>();
  const outlineOf = (path: string) => {
    let outline = outlines.get(path);
    if (!outline) {
      outline = withDocument(path, (doc) => call(commands.docOutline(doc))).catch(() => null);
      outlines.set(path, outline);
    }
    return outline;
  };
  const marks = await Promise.all(
    nodes.map(async (node): Promise<[string, MethodPresence] | null> => {
      if (node.recursion) return null;
      const outline = await outlineOf(node.item.path);
      const found = outline && overridersInType(outline, node.item, signature);
      return found ? [node.id, found.length ? "defines" : "absent"] : null;
    }),
  );
  const s = useHierarchy.getState();
  if (s.generation !== generation) return;
  const presence = new Map(s.presence);
  for (const mark of marks) if (mark) presence.set(...mark);
  useHierarchy.setState({ presence });
}

/** Loads `node`'s level. `ahead`: a look-ahead load (prefetchLevel), which reports nothing. */
export async function loadChildren(node: HierarchyNode, ahead = false) {
  const { mode, direction, generation } = useHierarchy.getState();
  const at = node.item.selectionRange.start;
  try {
    const { items, incomplete } = await withDocument(node.item.path, async (doc) => {
      // Opening the document took a while: a look-ahead still gives way and drops a replaced tree's.
      if (ahead) await background();
      const now = useHierarchy.getState();
      if (ahead && (now.generation !== generation || now.children.has(node.id)))
        throw new IpcError({ kind: "cancelled", message: "cancelled" });
      return request(mode, doc, node.item.path, at.line, at.col, direction);
    });
    setChildren(
      generation,
      node.id,
      nodeKeys.get(node) ?? [],
      items,
      incomplete && incompleteNote(incomplete, node.item.name),
    );
    const method = useHierarchy.getState().root?.method;
    if (mode === "method" && method) void markPresence(generation, node.id, method);
  } catch (e) {
    if (ahead || useHierarchy.getState().generation !== generation) return;
    useHierarchy.setState((st) => ({
      failed: new Set(st.failed).add(node.id),
      children: new Map(st.children).set(node.id, []),
    }));
    reportError(e);
  }
}

const AHEAD_CONCURRENCY = 4;
const ahead: HierarchyNode[] = [];
/** Look-ahead loads started and not settled, of any tree: each holds a slot until it settles. */
const aheadStarted = new Set<{ node: HierarchyNode; generation: number }>();
let aheadGeneration = -1;

/**
 * IDEA's type hierarchy shows no expand arrow on a type without subtypes (or supertypes): the
 * level below each row the tree shows is loaded ahead, a few requests at a time. Each is a
 * search of the whole workspace, so only rows on screen ask, and a row scrolled away before
 * its turn is dropped. Call hierarchies stay lazy, as in IDEA. Returns the row's release.
 */
export function prefetchLevel(node: HierarchyNode): () => void {
  const { mode, generation, children } = useHierarchy.getState();
  if (mode === "call" || node.recursion || children.has(node.id)) return () => {};
  if (aheadGeneration !== generation) {
    ahead.length = 0;
    aheadGeneration = generation;
  }
  // A level loaded again gives its rows new node objects with the same ids.
  const started = [...aheadStarted].some((run) => run.node.id === node.id && run.generation === generation);
  if (!started && !ahead.some((n) => n.id === node.id)) ahead.push(node);
  pumpAhead();
  return () => {
    const at = ahead.indexOf(node);
    if (at >= 0) ahead.splice(at, 1);
  };
}

function pumpAhead() {
  while (aheadStarted.size < AHEAD_CONCURRENCY && ahead.length && !inForeground()) {
    const node = ahead.shift()!;
    const { generation, children } = useHierarchy.getState();
    if (generation !== aheadGeneration || children.has(node.id)) continue;
    const run = { node, generation };
    aheadStarted.add(run);
    void loadChildren(node, true).finally(() => {
      aheadStarted.delete(run);
      pumpAhead();
    });
  }
}

// Requests the user waits for (Go to Declaration, a refactoring) go first: no look-ahead starts
// while one runs. Those in flight go on, since a server may keep searching after a cancel and
// asking again would search twice.
onForeground((foreground) => {
  if (!foreground) pumpAhead();
});

/** Resolves once no request the user waits for runs. */
function background(): Promise<void> {
  if (!inForeground()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = onForeground((foreground) => {
      if (foreground) return;
      off();
      resolve();
    });
  });
}

/** Most levels one Expand All batch loads, so a pathologically large hierarchy stops early. */
export const MAX_EXPAND_ALL_LOADS = 500;
const EXPAND_ALL_CONCURRENCY = 4;

export interface ExpandAllOptions {
  /** Only nodes this accepts are opened, and only their levels loaded (the active scope filter). */
  visible?: (node: HierarchyNode) => boolean;
  /** Most levels to load in this batch; defaults to `MAX_EXPAND_ALL_LOADS`. */
  maxLoads?: number;
}

/** Ids of every node in the loaded part of the tree, parents before their children. */
export function collectAllNodeIds(children: ReadonlyMap<string, readonly HierarchyNode[]>): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const queue: HierarchyNode[] = [];
  const push = (level: readonly HierarchyNode[] | undefined) => {
    if (!level) return;
    for (const node of level) queue.push(node);
  };
  push(children.get(ROOT_ID));
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    ids.push(node.id);
    push(children.get(node.id));
  }
  return ids;
}

/**
 * Ids of the nodes Expand All opens in the loaded tree: the root when its level has children,
 * then every node whose level has children or has not loaded yet. Loaded leaves and recursion
 * leaves are left out.
 */
export function expandableNodeIds(children: ReadonlyMap<string, readonly HierarchyNode[]>): string[] {
  const ids: string[] = [];
  const rootLevel = children.get(ROOT_ID);
  if (!rootLevel?.length) return ids;
  const seen = new Set<string>([ROOT_ID]);
  ids.push(ROOT_ID);
  const queue: HierarchyNode[] = [];
  const push = (level: readonly HierarchyNode[] | undefined) => {
    if (!level) return;
    for (const node of level) queue.push(node);
  };
  push(rootLevel);
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    if (seen.has(node.id) || node.recursion) continue;
    seen.add(node.id);
    const level = children.get(node.id);
    if (level?.length === 0) continue;
    ids.push(node.id);
    push(level);
  }
  return ids;
}

interface ExpandBatch {
  generation: number;
  cancelled: boolean;
}

let expandBatch: ExpandBatch | null = null;

function abortExpandAll() {
  if (!expandBatch) return;
  expandBatch.cancelled = true;
  expandBatch = null;
}

/** Stops an Expand All batch still loading: no further levels load or open. */
export function cancelExpandAll() {
  abortExpandAll();
  if (useHierarchy.getState().expandingAll) useHierarchy.setState({ expandingAll: false });
}

/** Collapses every level; the root stays shown. */
export function collapseAllHierarchy() {
  cancelExpandAll();
  useHierarchy.setState({ expanded: [] });
}

async function runExpandAll(batch: ExpandBatch, options: ExpandAllOptions): Promise<void> {
  const generation = batch.generation;
  const visible = options.visible;
  const maxLoads = Math.max(0, options.maxLoads ?? MAX_EXPAND_ALL_LOADS);
  const active = () => !batch.cancelled && expandBatch === batch && useHierarchy.getState().generation === generation;
  const scanned = new Set<string>();
  const pending: HierarchyNode[] = [];
  const pendingIds = new Set<string>();
  let toExpand: string[] = [];
  let loads = 0;

  const flushExpanded = () => {
    if (!toExpand.length || !active()) return;
    const ids = toExpand;
    toExpand = [];
    useHierarchy.setState((s) => ({ expanded: [...new Set([...s.expanded, ...ids])] }));
  };

  /** Scans loaded levels under `start` breadth-first, collecting nodes to open and levels to load. */
  const scan = (start: readonly string[]) => {
    const s = useHierarchy.getState();
    const work = [...start];
    for (let i = 0; i < work.length; i++) {
      const id = work[i]!;
      if (scanned.has(id)) continue;
      scanned.add(id);
      const level = s.children.get(id);
      if (level === undefined) continue;
      const shown = visible
        ? level.filter((node) => !node.recursion && visible(node))
        : level.filter((node) => !node.recursion);
      if (shown.length) toExpand.push(id);
      for (const node of shown) {
        if (s.failed.has(node.id)) continue;
        if (s.children.has(node.id)) work.push(node.id);
        else if (!pendingIds.has(node.id)) {
          pendingIds.add(node.id);
          pending.push(node);
        }
      }
    }
  };

  scan([ROOT_ID]);
  flushExpanded();

  while (pending.length && loads < maxLoads) {
    if (!active()) return;
    const wave: HierarchyNode[] = [];
    while (pending.length && wave.length < EXPAND_ALL_CONCURRENCY && loads + wave.length < maxLoads) {
      const node = pending.shift()!;
      const s = useHierarchy.getState();
      if (s.failed.has(node.id)) continue;
      if (s.children.has(node.id)) {
        scan([node.id]);
        continue;
      }
      wave.push(node);
    }
    flushExpanded();
    if (!wave.length) continue;
    loads += wave.length;
    // oxlint-disable-next-line no-await-in-loop -- each wave of 4 levels is scanned before the next is loaded, so loads stay breadth-first and a cancel stops between waves
    await Promise.all(wave.map((node) => loadChildren(node)));
    if (!active()) return;
    scan(wave.map((node) => node.id));
    flushExpanded();
  }
}

/**
 * Opens every level of the tree, loading the levels that have not loaded yet (Expand All).
 * A click while a batch is loading is ignored; a replaced tree or Collapse All stops the batch.
 */
export function expandAllHierarchy(options: ExpandAllOptions = {}): Promise<void> {
  const start = useHierarchy.getState();
  if (!start.root || start.children.get(ROOT_ID) === undefined) return Promise.resolve();
  if (expandBatch && !expandBatch.cancelled && expandBatch.generation === start.generation) return Promise.resolve();
  const batch: ExpandBatch = { generation: start.generation, cancelled: false };
  expandBatch = batch;
  useHierarchy.setState({ expandingAll: true });
  return runExpandAll(batch, options).finally(() => {
    if (expandBatch !== batch) return;
    expandBatch = null;
    if (useHierarchy.getState().generation === batch.generation) useHierarchy.setState({ expandingAll: false });
  });
}

const METHODS = new Set<SymbolKind>(["method"]);

/** The method at (or around) `pos` and the type declaring it, from the document's outline. */
async function declaredMethod(path: string, doc: number, pos: Pos) {
  const outline = await call(commands.docOutline(doc));
  const method = enclosingDeclaration(outline, pos, METHODS);
  const type = method && enclosingDeclaration(outline, method.selection_range.start, TYPES);
  if (!type) return null;
  const at = type.selection_range.start;
  const root: HierarchyRoot = {
    name: type.name,
    path,
    line: at.line,
    col: at.col,
    method: outlineSignature(method),
  };
  return { root, named: rangeContains(method.selection_range, pos) };
}

/**
 * IDEA's Method Hierarchy is the class hierarchy of the method's class, subtypes first, each class marked by
 * whether it defines the method or inherits it. The method is the one `asked` is on, declared or called, else
 * the one around it.
 */
async function methodRoot(asked: HierarchyRoot): Promise<HierarchyRoot> {
  const pos = { line: asked.line, col: asked.col };
  return withDocument(asked.path, async (doc) => {
    const around = await declaredMethod(asked.path, doc, pos).catch(() => null);
    if (around?.named) return around.root;
    try {
      const [target] = await foreground(() => lspRequest(() => commands.lspGoto(doc, pos, "definition", true)));
      const called =
        target && (await withDocument(target.path, (d) => declaredMethod(target.path, d, target.range.start)));
      if (called?.named) return { ...called.root, openedIn: asked.path };
    } catch {
      // No server to resolve the call: the method around it.
    }
    if (around) return around.root;
    throw new IpcError({ kind: "notFound", message: "No type at the caret" });
  });
}

/** How long a caret outside every method waits for the server to say it is on a call. */
const CALLED_METHOD_WAIT_MS = 1000;

async function showMethodHierarchy(c: CaretContext, turn: number) {
  await caretSynced(c);
  const asked: HierarchyRoot = { name: c.word ?? basename(c.path), path: c.path, line: c.line, col: c.col };
  const around = await declaredMethod(c.path, c.doc, asked).catch(() => null);
  // Outside a method there may be none to show: the shown tree stays until one is found.
  const root = around
    ? around.named
      ? around.root
      : asked
    : await Promise.race([
        methodRoot(asked).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), CALLED_METHOD_WAIT_MS)),
      ]);
  if (turn !== lastTurn) return;
  if (!root) {
    hint("No method at the caret to show the method hierarchy of");
    return;
  }
  openTab();
  const s = useHierarchy.getState();
  useHierarchy.setState({ mode: "method", direction: s.mode === "method" ? s.direction : "outgoing", root });
  toolWindowService().show("hierarchy");
  await loadRoot();
}

export async function showHierarchy(mode: HierarchyMode) {
  const c = caretContext();
  if (!c) {
    hint("Open a file to show the hierarchy");
    return;
  }
  const turn = ++lastTurn;
  if (mode === "method") return showMethodHierarchy(c, turn);
  openTab();
  const s = useHierarchy.getState();
  const direction = s.mode === mode ? s.direction : mode === "call" ? "incoming" : "outgoing";
  const asked: HierarchyRoot = { name: c.word ?? basename(c.path), path: c.path, line: c.line, col: c.col };
  useHierarchy.setState({ mode, direction, root: asked });
  toolWindowService().show("hierarchy");
  await caretSynced(c);
  if ((await loadRoot(true)) !== "noTarget") return;
  // Nothing at the caret: retry at the enclosing method / class.
  const root = await enclosingRoot(c, mode);
  const now = useHierarchy.getState();
  // By identity: another hierarchy has another root. A Refresh meanwhile may have found a symbol.
  if (now.mode !== mode || now.root !== asked || now.children.has(ROOT_ID)) return;
  if (root && (root.line !== c.line || root.col !== c.col)) {
    useHierarchy.setState({ root });
    await loadRoot();
  } else {
    useHierarchy.setState((st) => ({ failed: new Set(st.failed).add(ROOT_ID) }));
    hint(
      mode === "call"
        ? "No method at the caret to show the call hierarchy of"
        : "No type at the caret to show the hierarchy of",
    );
  }
}

/** Where activating a node goes: a caller's call site (as IDEA), else the symbol itself. */
export function hierarchyTarget(
  mode: HierarchyMode,
  direction: HierarchyDirection,
  item: HierarchyItem,
): { path: string; line: number; col: number } {
  const at =
    mode === "call" && direction === "incoming" && item.fromRanges[0]
      ? item.fromRanges[0].start
      : item.selectionRange.start;
  return { path: item.path, line: at.line, col: at.col };
}

export function setDirection(direction: HierarchyDirection) {
  if (useHierarchy.getState().direction === direction) return;
  useHierarchy.setState({ direction });
  void loadRoot();
}

export function refreshHierarchy() {
  void loadRoot();
}
