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
  type PythonHierarchy,
} from "@/editor/navigation/pythonHierarchy";
import { whenAllSynced } from "@/editor/api";
import { incompleteNote } from "@/editor/lsp/lsp";
import { updateInheritanceGraphForEdits } from "@/editor/navigation/inheritanceGraph";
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
import { currentRange, followEdits, resultAt, watchEdits, type ResultRange } from "@/editor/resultPositions";
import { getContext } from "@/platform/context";
import { IpcError, call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { projectViewFolders, projectViewSelection, toolWindowService } from "@/workbench/contributions";
import { removeTask, upsertTaskSoon } from "@/workbench/tasks";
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

const rootPlaces = new WeakMap<HierarchyRoot, readonly ResultRange[]>();
const placesOfRoot = (root: HierarchyRoot): readonly ResultRange[] => {
  let places = rootPlaces.get(root);
  if (!places) rootPlaces.set(root, (places = [{ line: root.line, col: root.col, endCol: root.col }]));
  return places;
};

/** The place of `root`, which follows its code. */
export const rootPlace = (root: HierarchyRoot): ResultRange => placesOfRoot(root)[0]!;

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

const levelPlaces = new WeakMap<readonly HierarchyNode[], ReadonlyMap<string, readonly ResultRange[]>>();
/** A caller's call site, which its row opens; a callee's is in the file of its caller. */
const callSite = ({ mode, direction }: Pick<HierarchyState, "mode" | "direction">, item: HierarchyItem) =>
  mode === "call" && direction === "incoming" ? item.fromRanges[0] : undefined;

/** Where the row of `item` is and leads. */
function placesOfRow(shown: Pick<HierarchyState, "mode" | "direction">, item: HierarchyItem): readonly ResultRange[] {
  const call = callSite(shown, item);
  return [item.selectionRange, ...(call ? [call] : [])].map(resultAt);
}

/** `placesOfRow` of a level, by file. */
function placesIn(
  shown: Pick<HierarchyState, "mode" | "direction">,
  level: readonly HierarchyNode[],
): ReadonlyMap<string, readonly ResultRange[]> {
  let byPath = levelPlaces.get(level);
  if (!byPath) {
    const files = new Map<string, ResultRange[]>();
    for (const { item } of level) {
      let places = files.get(item.path);
      if (!places) files.set(item.path, (places = []));
      places.push(...placesOfRow(shown, item));
    }
    levelPlaces.set(level, (byPath = files));
  }
  return byPath;
}

followEdits((path) => {
  const s = useHierarchy.getState();
  return s.tabs.flatMap((tab) => {
    const shown = tabHierarchy(s, tab);
    const { root, children } = shown;
    const roots = root ? [...new Set([root, openedAt(root)])] : [];
    return [
      ...roots.filter((r) => r.path === path).map(placesOfRoot),
      ...[...children.values()].flatMap((level) => {
        const places = placesIn(shown, level).get(path);
        return places ? [places] : [];
      }),
    ];
  });
});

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

/** A read-only Ctrl+H probe whose answer is applied by the following `loadRoot`, avoiding a second request. */
let prefetchedAnswer: (CallHierarchy & Asked) | null = null;

function cancelInflight() {
  abortExpandAll();
  for (const request of inflight) void commands.cancelRequest(request).catch(() => {});
  inflight.clear();
}

/** The window switched projects: the tree refers to the previous one's documents. */
export function resetHierarchy() {
  lastTurn++;
  prefetchedAnswer = null;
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

/** Whether the first level has arrived (or failed) and Expand All isn't loading more. */
export function canExportHierarchy(s: HierarchyState = useHierarchy.getState()): boolean {
  return !!s.root && !s.loading && !s.expandingAll && (s.children.has(ROOT_ID) || s.failed.has(ROOT_ID));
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

/** A server without type hierarchy can still resolve an annotation to a class name. */
async function pythonClassDefinition(hierarchy: PythonHierarchy, doc: number, pos: Pos, generation: number) {
  try {
    const targets = await lspRequest(() => commands.lspGoto(doc, pos, "definition", true));
    if (useHierarchy.getState().generation !== generation) return null;
    const target = targets[0];
    if (!target || targets.length !== 1 || !isPythonPath(target.path)) return null;
    const classes = hierarchy.index.byPath.get(target.path) ?? (await PYTHON_LIBRARIES.fileClasses(target.path));
    const { line, col } = target.range.start;
    return classes.find((c) => c.line === line && c.col === col) ?? null;
  } catch (e) {
    if (!(e instanceof IpcError)) throw e;
    if (isUnavailable(e) || e.kind === "notFound") return null;
    // Both the LSP timeout and a missing command on an older server arrive as protocol errors.
    if (
      e.kind === "protocol" &&
      (e.message.endsWith(": textDocument/definition timed out") ||
        e.message === "command nav_python_file_classes is not available remotely")
    )
      return null;
    throw e;
  }
}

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
  rootGeneration?: number,
): Promise<TypeHierarchy> {
  const python = isPythonPath(path);
  // Read before the server's answer: in the text `pos` is in, for `classAt`.
  if (python) updateInheritanceGraphForEdits();
  const graphed = python ? projectPythonHierarchy() : null;
  // The server's failure is reported first.
  graphed?.catch(() => {});
  let served: TypeHierarchy = { items: [] };
  let unavailable = false;
  try {
    served = await inflightRequest(async (id) => {
      if (rootGeneration !== undefined) {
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
  if (!graphed) return served;
  // `Base` in `class Middle(Base)`: the class declared on this line isn't the one asked about.
  const { root } = served;
  if (root && (root.path !== path || root.selectionRange.start.line !== pos.line)) return served;
  const hierarchy = await graphed;
  // Supertypes are the whole chain, subtypes only the direct ones: each node expands lazily.
  const relations = async (file: string, at: Pos) => {
    if (direction === "incoming") return pythonAncestorsWithLibraries(hierarchy, PYTHON_LIBRARIES, file, at);
    const cls = classAt(hierarchy, file, at);
    return cls ? pythonSubtypes(hierarchy, cls) : librarySubtypes(hierarchy, PYTHON_LIBRARIES, file, at);
  };
  if (rootGeneration !== undefined && useHierarchy.getState().generation !== rootGeneration) return served;
  const graph = await relations(path, pos);
  if (!graph && rootGeneration === useHierarchy.getState().generation && !root && !served.items.length) {
    const cls = await pythonClassDefinition(hierarchy, doc, pos, rootGeneration);
    if (cls && rootGeneration === useHierarchy.getState().generation) {
      const item = classItem(cls);
      const related = await relations(item.path, item.selectionRange.start);
      if (related) return { root: item, items: related.map(classItem) };
    }
  }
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
  pos: Pos,
  direction: HierarchyDirection,
  rootGeneration?: number,
): Promise<CallHierarchy> {
  if (mode !== "call") return { ...(await typeHierarchy(path, doc, pos, direction, rootGeneration)), incomplete: null };
  return inflightRequest((id) => lspRequest(() => commands.lspCallHierarchy(id, doc, pos, direction)));
}

/** What an answer is read with: the keys `ancestors` had when it was asked for, and the edits made since. */
interface Asked {
  ancestors: readonly Ancestor[];
  keys: ReadonlySet<string>;
  edits: ReturnType<typeof watchEdits>;
}

/** Runs `ask` with where the last of `ancestors` is, in the text the backend has. */
async function askAt<T>(ancestors: readonly Ancestor[], ask: (pos: Pos) => Promise<T>): Promise<T & Asked> {
  await whenAllSynced();
  const { line, col } = currentRange(ancestors.at(-1)!.place);
  const keys = keysOf(ancestors);
  const edits = watchEdits();
  try {
    return { ...(await ask({ line, col })), ancestors, keys, edits };
  } finally {
    edits.done();
  }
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

/** Position-unique key of a symbol: the same one always has the same key. */
const symbolKey = ({ path, name }: { path: string; name: string }, { line, col }: Pos) =>
  `${path}:${line}:${col}:${name}`;

const itemKey = (item: HierarchyItem) => symbolKey(item, item.selectionRange.start);

/** A symbol above a level, at its place in the code. */
interface Ancestor {
  path: string;
  name: string;
  place: ResultRange;
}

/** The `itemKey` of each of `ancestors` where they are now. */
const keysOf = (ancestors: readonly Ancestor[]): ReadonlySet<string> =>
  new Set(ancestors.map((a) => symbolKey(a, currentRange(a.place))));

const ancestorOf = (item: HierarchyItem): Ancestor => ({
  path: item.path,
  name: item.name,
  place: resultAt(item.selectionRange),
});

/** Each node's symbol after its ancestors', so a child repeating one is a cycle. */
const nodeAncestors = new WeakMap<HierarchyNode, readonly Ancestor[]>();

function setChildren(
  generation: number,
  parent: string,
  { ancestors, keys, edits }: Asked,
  items: HierarchyItem[],
  note: string | null,
) {
  const s = useHierarchy.getState();
  if (s.generation !== generation) return;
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
    const node: HierarchyNode = keys.has(key) ? { id, item, recursion: true } : { id, item };
    if (node.recursion) children.set(id, []);
    nodeAncestors.set(node, [...ancestors, ancestorOf(item)]);
    nodes.push(node);
    edits.arrived(item.path, placesOfRow(s, item));
  }
  useHierarchy.setState({
    children,
    ...(note ? { notes: new Map(s.notes).set(parent, note) } : {}),
  });
}

/** A root in the answers `finding` gets, which are read from now on. */
async function findRoot<T extends HierarchyRoot | null>(finding: Promise<T>): Promise<T> {
  const edits = watchEdits();
  try {
    const root = await finding;
    if (root) edits.arrived(root.path, placesOfRoot(root));
    return root;
  } finally {
    edits.done();
  }
}

type RootResult = "loaded" | "noTarget" | "failed" | "stale";

/**
 * The document's language has no type-inheritance provider (e.g. TOML), so Ctrl+H is a no-op.
 * Deliberately excludes "no running language server supports type hierarchy": that can mean a
 * configured language server is not ready or failed, which is a real error the user must see.
 */
function noTypeProvider(e: unknown): boolean {
  return (
    e instanceof IpcError &&
    e.kind === "unavailable" &&
    /doesn't support type hierarchy|does not support type hierarchy/i.test(e.message)
  );
}

/**
 * A language with no language server configured at all (e.g. `.gitignore`) also has no type
 * hierarchy, and the backend reports it with the same "no running language server" error as a
 * server that is starting or failed. Only the former is a no-op; check the language's config
 * to tell them apart.
 */
async function noTypeProviderFor(e: unknown, path: string): Promise<boolean> {
  if (noTypeProvider(e)) return true;
  if (
    !(e instanceof IpcError) ||
    e.kind !== "unavailable" ||
    !/^no running language server supports type hierarchy$/i.test(e.message)
  ) {
    return false;
  }
  try {
    const [id, langs] = await Promise.all([call(commands.fsLanguage(path)), commands.languages()]);
    return !langs.find((l) => l.id === id)?.languageServers?.length;
  } catch {
    return false;
  }
}

/**
 * Only "no symbol at the caret" is an expected no-op. Other `notFound` errors (a closed document,
 * a file the backend can no longer read) are failures the user must see.
 */
function noHierarchyTarget(e: unknown): boolean {
  return (
    e instanceof IpcError &&
    e.kind === "notFound" &&
    /No symbol to show the hierarchy of at the caret|No type at the caret/i.test(e.message)
  );
}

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
  let answer = prefetchedAnswer;
  prefetchedAnswer = null;
  try {
    if (!answer) {
      if (s.mode === "method" && !root.method) {
        root = await findRoot(methodRoot(root));
        if (useHierarchy.getState().generation !== generation) return "stale";
        useHierarchy.setState({ root });
      }
      const at = openedAt(root);
      const ancestor = { path: at.path, name: at.name, place: rootPlace(at) };
      answer = await withDocument(at.path, (doc) =>
        askAt([ancestor], (pos) => request(s.mode, doc, at.path, pos, s.direction, generation)),
      );
    }
    const opened = openedAt(root);
    const { root: called, items, incomplete, edits } = answer;
    if (useHierarchy.getState().generation !== generation) return "stale";
    const shown = called ? declaredRoot(opened, called, s.mode) : opened;
    if (called) edits.arrived(shown.path, placesOfRoot(shown));
    useHierarchy.setState({ root: shown });
    if (called && isUnplaced(called)) void placeRoot(called);
    const declared = called && { path: called.path, name: called.name, place: rootPlace(shown) };
    const asked = declared ? { ancestors: [declared], keys: new Set([itemKey(called)]), edits } : answer;
    setChildren(generation, ROOT_ID, asked, items, incomplete && incompleteNote(incomplete, opened.name));
    if (s.mode === "method" && root.method) void markPresence(generation, ROOT_ID, root.method);
    return "loaded";
  } catch (e) {
    if (useHierarchy.getState().generation !== generation) return "stale";
    const noTarget = noHierarchyTarget(e);
    // A language without a type provider is never a load failure, even on the enclosing-root
    // fallback path (non-quiet); a missing language server or document still is.
    if ((s.mode === "type" && (await noTypeProviderFor(e, openedAt(root).path))) || (quiet && noTarget))
      return "noTarget";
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
async function markPresence(generation: number, parent: string, signature: string, classes?: HierarchyNode[]) {
  const nodes = useHierarchy.getState().children.get(parent) ?? [];
  const files = new Map<string, HierarchyNode[]>();
  for (const node of classes ?? nodes) {
    if (node.recursion) continue;
    const inFile = files.get(node.item.path);
    if (inFile) inFile.push(node);
    else files.set(node.item.path, [node]);
  }
  await whenAllSynced();
  const edits = watchEdits();
  const marks: [string, MethodPresence][] = [];
  const again: HierarchyNode[] = [];
  await Promise.all(
    [...files].map(async ([path, inFile]) => {
      const places = inFile.map((node) => currentRange(resultAt(node.item.selectionRange)));
      const outline = await withDocument(path, (doc) => call(commands.docOutline(doc))).catch(() => null);
      if (!outline) return;
      inFile.forEach((node, i) => {
        const place = places[i]!;
        // The outline can be of the text before or after the edit.
        if (edits.touched(path, place)) return again.push(node);
        // Without a place (`isUnplaced`), its class is found by name.
        const item = isUnplaced(node.item) ? node.item : { ...node.item, selectionRange: { start: place, end: place } };
        const found = overridersInType(outline, item, signature);
        if (found) marks.push([node.id, found.length ? "defines" : "absent"]);
      });
    }),
  );
  edits.done();
  const s = useHierarchy.getState();
  if (s.generation !== generation || s.children.get(parent) !== nodes) return;
  useHierarchy.setState({ presence: new Map([...s.presence, ...marks]) });
  if (again.length) await markPresence(generation, parent, signature, again);
}

let requests = 0;
/** Node id → the latest request that answered its level, in the tree of `answeredGeneration`. */
const answered = new Map<string, number>();
let answeredGeneration = -1;

/** Whether `request` is the latest that answered the level of `id`: one sent before an edit can answer after it. */
function isLatestAnswer(generation: number, id: string, request: number): boolean {
  if (useHierarchy.getState().generation !== generation) return false;
  if (answeredGeneration !== generation) answered.clear();
  answeredGeneration = generation;
  if ((answered.get(id) ?? 0) > request) return false;
  answered.set(id, request);
  return true;
}

/** Loads `node`'s level. `ahead`: a look-ahead load (prefetchLevel), which reports nothing. */
export async function loadChildren(node: HierarchyNode, ahead = false) {
  const { mode, direction, generation } = useHierarchy.getState();
  const { path } = node.item;
  const ancestors = nodeAncestors.get(node) ?? [ancestorOf(node.item)];
  let sent = ++requests;
  try {
    const answer = await withDocument(path, async (doc) => {
      // Opening the document took a while: a look-ahead still gives way and drops a replaced tree's.
      if (ahead) await background();
      const now = useHierarchy.getState();
      if (ahead && (now.generation !== generation || now.children.has(node.id)))
        throw new IpcError({ kind: "cancelled", message: "cancelled" });
      return askAt(ancestors, (pos) => {
        sent = ++requests;
        return request(mode, doc, path, pos, direction);
      });
    });
    if (!isLatestAnswer(generation, node.id, sent)) return;
    const { items, incomplete } = answer;
    setChildren(generation, node.id, answer, items, incomplete && incompleteNote(incomplete, node.item.name));
    const method = useHierarchy.getState().root?.method;
    if (mode === "method" && method) void markPresence(generation, node.id, method);
  } catch (e) {
    if (ahead || !isLatestAnswer(generation, node.id, sent)) return;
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
  return withDocument(asked.path, async (doc) => {
    await whenAllSynced();
    const { line, col } = currentRange(rootPlace(asked));
    const pos = { line, col };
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

/** The root of the method hierarchy at the caret, or null outside every method. */
async function methodRootAt(c: CaretContext): Promise<HierarchyRoot | null> {
  await caretSynced(c);
  const asked: HierarchyRoot = { name: c.word ?? basename(c.path), path: c.path, line: c.line, col: c.col };
  const around = await declaredMethod(c.path, c.doc, asked).catch(() => null);
  if (around) return around.named ? around.root : asked;
  return Promise.race([
    methodRoot(asked).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), CALLED_METHOD_WAIT_MS)),
  ]);
}

async function showMethodHierarchy(c: CaretContext, turn: number) {
  // Outside a method there may be none to show: the shown tree stays until one is found.
  const root = await findRoot(methodRootAt(c));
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

/**
 * Reads the type hierarchy at the caret without touching the tool window, the tabs or any
 * load in progress. Its answer is cached for the following `loadRoot`, so a Ctrl+H press
 * makes one request and never opens a window where there is no type.
 */
async function prefetchTypeRoot(
  c: CaretContext,
  asked: HierarchyRoot,
  direction: HierarchyDirection,
): Promise<HierarchyRoot | "noTarget" | "failed"> {
  await caretSynced(c);
  const generation = useHierarchy.getState().generation;
  const ask = (root: HierarchyRoot) => {
    const opened = openedAt(root);
    const ancestor = { path: opened.path, name: opened.name, place: rootPlace(opened) };
    return withDocument(opened.path, (doc) =>
      askAt([ancestor], (pos) => request("type", doc, opened.path, pos, direction, generation)),
    );
  };
  const stale = () => useHierarchy.getState().generation !== generation;
  try {
    const answer = await ask(asked);
    if (stale()) return "failed";
    prefetchedAnswer = answer;
    return asked;
  } catch (e) {
    if (stale()) return "failed";
    // No provider is a property of the document's language, not the caret: no enclosing-type retry.
    if (await noTypeProviderFor(e, openedAt(asked).path)) return "noTarget";
    if (!noHierarchyTarget(e)) return "failed";
    // Nothing at the caret: retry at the enclosing type declaration.
    const at = currentRange(rootPlace(asked));
    const enclosing = await findRoot(enclosingRoot({ ...c, line: at.line, col: at.col }, "type"));
    if (stale()) return "failed";
    if (!enclosing) return "noTarget";
    try {
      const answer = await ask(enclosing);
      if (stale()) return "failed";
      prefetchedAnswer = answer;
      return enclosing;
    } catch (e2) {
      if (stale()) return "failed";
      return noHierarchyTarget(e2) || (await noTypeProviderFor(e2, openedAt(enclosing).path)) ? "noTarget" : "failed";
    }
  }
}

/**
 * IDEA: Ctrl+H on a single file selected in the Project tree opens that file's main type hierarchy.
 * Reads the project-view selection contribution so features never import each other.
 */
async function selectedFileTarget(): Promise<{ c: CaretContext; asked: HierarchyRoot } | null> {
  if (!getContext().projectViewFocus) return null;
  const selected = projectViewSelection();
  if (selected.length !== 1 || projectViewFolders().includes(selected[0]!)) return null;
  const path = selected[0]!;
  const found = await withDocument(path, async (doc) => {
    await whenAllSynced();
    const outline = await call(commands.docOutline(doc));
    const decl = outline.find((i) => TYPES.has(i.kind));
    if (!decl) return null;
    const { line, col } = decl.selection_range.start;
    return { name: decl.name, path, line, col };
  }).catch(() => null);
  if (!found) return null;
  return {
    // `withDocument` released its doc id; the prefetch opens its own. `view: null` skips caret sync.
    c: { doc: 0, path, line: found.line, col: found.col, word: found.name, view: null },
    asked: found,
  };
}

async function showTypeHierarchy(c: CaretContext, asked: HierarchyRoot, turn: number) {
  const s = useHierarchy.getState();
  const direction = s.mode === "type" ? s.direction : "outgoing";
  // The tool window opens with the answer, which can take a while in a large project.
  const task = { id: `type-hierarchy-${turn}`, title: tx("Type Hierarchy"), message: null, fraction: null };
  upsertTaskSoon({ ...task, done: false });
  const target = await prefetchTypeRoot(c, asked, direction).finally(() => {
    upsertTaskSoon({ ...task, done: true });
    removeTask(task.id);
  });
  if (turn !== lastTurn || useHierarchy.getState().generation !== s.generation) {
    prefetchedAnswer = null;
    return;
  }
  if (target === "noTarget") {
    hint("No type at the caret to show the hierarchy of");
    return;
  }
  openTab();
  useHierarchy.setState({ mode: "type", direction, root: target === "failed" ? asked : target });
  // IDEA opens the Hierarchy tool window once the target is known, then shows the tree.
  toolWindowService().show("hierarchy");
  await loadRoot();
}

export async function showHierarchy(mode: HierarchyMode) {
  const turn = ++lastTurn;
  const c = caretContext();
  if (!c) {
    if (mode === "type") {
      const fromTree = await selectedFileTarget();
      if (turn !== lastTurn) return;
      if (fromTree) return showTypeHierarchy(fromTree.c, fromTree.asked, turn);
      return;
    }
    hint("Open a file to show the hierarchy");
    return;
  }
  if (mode === "method") return showMethodHierarchy(c, turn);
  const asked: HierarchyRoot = { name: c.word ?? basename(c.path), path: c.path, line: c.line, col: c.col };
  if (mode === "type") return showTypeHierarchy(c, asked, turn);
  openTab();
  const s = useHierarchy.getState();
  const direction = s.mode === mode ? s.direction : "incoming";
  useHierarchy.setState({ mode, direction, root: asked });
  toolWindowService().show("hierarchy");
  await caretSynced(c);
  if ((await loadRoot(true)) !== "noTarget") return;
  // Nothing at the caret: retry at the enclosing method / class.
  await caretSynced(c);
  const at = currentRange(rootPlace(asked));
  const root = await findRoot(enclosingRoot({ ...c, line: at.line, col: at.col }, mode));
  const now = useHierarchy.getState();
  // By identity: another hierarchy has another root. A Refresh meanwhile may have found a symbol.
  if (now.mode !== mode || now.root !== asked || now.children.has(ROOT_ID)) return;
  if (root && (root.line !== at.line || root.col !== at.col)) {
    useHierarchy.setState({ root });
    await loadRoot();
  } else {
    useHierarchy.setState((st) => ({ failed: new Set(st.failed).add(ROOT_ID) }));
    hint("No method at the caret to show the call hierarchy of");
  }
}

/** Where activating a node goes: a caller's call site (as IDEA), else the symbol itself. */
export function hierarchyTarget(
  mode: HierarchyMode,
  direction: HierarchyDirection,
  item: HierarchyItem,
): { path: string; line: number; col: number } {
  const { line, col } = currentRange(resultAt(callSite({ mode, direction }, item) ?? item.selectionRange));
  return { path: item.path, line, col };
}

export function setDirection(direction: HierarchyDirection) {
  if (useHierarchy.getState().direction === direction) return;
  lastTurn++;
  prefetchedAnswer = null;
  useHierarchy.setState({ direction });
  void loadRoot();
}

export function refreshHierarchy() {
  lastTurn++;
  prefetchedAnswer = null;
  void loadRoot();
}
