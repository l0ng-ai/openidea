/**
 * The Python inheritance graph of the project, shared by every feature that needs it
 * (gutter markers, type hierarchy, structure view, inspections).
 *
 * A language server's `typeHierarchy` is not used: basedpyright and pyrefly declare no
 * `typeHierarchyProvider`, and a server analyses a single root, so an attached
 * dependency project's classes would be invisible anyway. The IDE index knows every
 * `class X(Base)` of every content root, which is the whole answer this needs.
 */
import type { Text } from "@codemirror/state";
import { commands, type ClassInheritance, type Location, type OutlineItem } from "@/platform/ipc";
import { lspRequest } from "@/editor/lsp/lsp";
import { useProject } from "@/platform/project";
import { readManyFileLines } from "@/editor/lsp/files";
import { onEditorEvent, openEditorPaths } from "@/editor/api";
import { followEdits } from "@/editor/resultPositions";
import { useTasks } from "@/workbench/tasks";
import { baseName } from "./structureNav";

/**
 * The graph of the open project, shared across documents and kept across edits: it is a
 * whole-project index answer, not a per-document one. Dropped when other files change or
 * a server settles (the index may have moved on).
 */
let cache: { root: string; promise: Promise<ClassInheritance[]> } | null = null;

/** Python files edited since the cached graph read them. */
const edited = new Set<string>();
/** Python files edited since they were saved. */
const unsaved = new Set<string>();
/** Those of them whose unsaved classes the cached graph has: closed without a save, they would stay in it. */
const ahead = new Set<string>();
// Not `docChanged`, which is told only once the backend has the edit.
followEdits((path) => {
  if (!isPythonFile(path)) return [];
  unsaved.add(path);
  if (cache) edited.add(path);
  return [];
});
onEditorEvent((e) => {
  if (e.type !== "docSaved" && e.type !== "docClosed") return;
  unsaved.delete(e.path);
  if (ahead.delete(e.path) && e.type === "docClosed") forgetInheritanceGraph();
});

/** Forgets the cached graph and everything derived from it (files changed, a server settled, or tests). */
export function forgetInheritanceGraph() {
  cache = null;
  indexCache = null;
  ahead.clear();
}

// A partial graph can outlive the editor or Structure popup that requested it.
useTasks.subscribe((state, previous) => {
  if (previous.indexing && !state.indexing) forgetInheritanceGraph();
});

/** A Python source file: the only kind that changes the inheritance graph. */
export const isPythonFile = (path: string) => path.endsWith(".py") || path.endsWith(".pyi");

/**
 * The changed files the graph was just patched for: the gutter and the inspections both hear one
 * change in the same task, and the second skips it. Cleared after that task, so a later save of
 * the same files patches again.
 */
let patched: string | null = null;

/**
 * Brings the cached graph up to date with changed files. A save of open Python files fetches
 * only their classes (from the live buffers) and replaces their entries, so the class just
 * added to an open file reaches the gutter markers and the inspections without re-serialising
 * every class of the project into the webview, which froze the editor for seconds per save in
 * projects with tens of thousands of Python files (#9069). A Python file changed outside an
 * editor drops the graph: the index may not have caught up with it yet.
 */
export function updateInheritanceGraphForChanged(paths: readonly string[]) {
  const python = [...new Set(paths.filter(isPythonFile))].sort();
  if (!python.length || !cache) return;
  const open = openEditorPaths();
  if (!python.every((p) => open.includes(p))) {
    forgetInheritanceGraph();
    return;
  }
  const key = python.join("\0");
  if (patched === key) return;
  patched = key;
  queueMicrotask(() => {
    if (patched === key) patched = null;
  });
  const { root, promise: previous } = cache;
  const changed = new Set(python);
  const freshPromise = lspRequest(() => commands.navInheritanceOf(python));
  const promise = Promise.all([previous, freshPromise]).then(([graph, fresh]) => [
    ...graph.filter((c) => !changed.has(c.path)),
    ...fresh,
  ]);
  cache = { root, promise };
  // Keep the project index across an open-file patch: replace the changed files' classes in it
  // rather than rebuilding every map, read and module resolution from the whole graph.
  if (indexCache?.source === previous) {
    const next = Promise.all([indexCache.pending, freshPromise, promise]).then(([indexed, fresh, graph]) => {
      const freshByPath = new Map<string, ClassInheritance[]>();
      for (const cls of fresh) if (changed.has(cls.path)) addClass(freshByPath, cls.path, cls);
      for (const [path, classes] of freshByPath) indexed.index.replaceClasses(path, classes);
      for (const path of python) if (!freshByPath.has(path)) indexed.index.replaceClasses(path, []);
      return { classes: graph, index: indexed.index, subclasses: indexed.subclasses };
    });
    indexCache = { source: promise, pending: next };
    next.catch(() => {
      if (indexCache?.pending === next) indexCache = null;
    });
  }
  // A failed patch must not stick: the next caller fetches the whole graph again.
  promise.catch(() => {
    if (cache?.promise === promise) cache = null;
  });
}

/** Brings the cached graph up to date with edits that aren't saved yet, for its lines to be those of the open files. */
export function updateInheritanceGraphForEdits() {
  // A closed file's save has been patched in already, or drops the graph once it is reported.
  const open = openEditorPaths();
  const paths = [...edited].filter((path) => open.includes(path));
  edited.clear();
  updateInheritanceGraphForChanged(paths);
  for (const path of paths) if (unsaved.has(path)) ahead.add(path);
}

/** The project's classes and their base names, fetched once per project and invalidation. */
export function pythonInheritanceGraph(): Promise<ClassInheritance[]> {
  const root = useProject.getState().project?.root ?? "";
  if (!cache || cache.root !== root) {
    const promise = lspRequest(() => commands.navInheritance());
    cache = { root, promise };
    edited.clear();
    // A failed request must not stick: the next caller retries it.
    promise.catch(() => {
      if (cache?.promise === promise) cache = null;
    });
  }
  return cache.promise;
}

/** The paths a loaded inheritance graph depends on: class-bearing files plus files whose imports resolved a base. */
export interface InheritanceGraphPaths {
  has(path: string): boolean;
  [Symbol.iterator](): Iterator<string>;
}

/**
 * Paths of the Python files the loaded inheritance graph depends on: those declaring its classes
 * and those whose imports resolved a base. Null when no graph is loaded (never fetched,
 * forgotten, or its request failed). A change to one of these files can change another open
 * document's inheritance checks; callers refresh everything when this is null because they
 * cannot tell which documents the change affects. With a project index the result is a live
 * view over its maps, not a snapshot: consume it before the next patch mutates the index.
 */
export function inheritanceGraphPaths(): Promise<InheritanceGraphPaths | null> | null {
  const loaded = cache;
  if (!loaded) return null;
  const indexed = indexCache?.source === loaded.promise ? indexCache.pending : null;
  return Promise.all([loaded.promise, indexed]).then(
    ([graph, project]): InheritanceGraphPaths | null => {
      if (cache !== loaded) return null;
      if (!project) return new Set(graph.map((cls) => cls.path));
      const { byPath, importSources } = project.index;
      return {
        has: (path: string) => byPath.has(path) || importSources.has(path),
        *[Symbol.iterator]() {
          yield* byPath.keys();
          for (const path of importSources) if (!byPath.has(path)) yield path;
        },
      };
    },
    () => null,
  );
}

/** Where a name written in a file comes from: the module of a `from` import and the name it is declared under there. */
export interface ImportBinding {
  module: string;
  name: string;
}

/**
 * The local name -> declaration bindings of a file's `from` imports:
 * `from a.b import X as Y` binds `Y` to (`a.b`, `X`). Plain `import a.b` statements are
 * skipped: a base written through them keeps its qualifier, which the graph does not store.
 */
export function importBindings(lines: readonly string[]): Map<string, ImportBinding> {
  const out = new Map<string, ImportBinding>();
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/#.*$/, "");
    const from = /^\s*from\s+(\.*[\w.]*)\s+import\s+(.*)$/.exec(line);
    if (!from) continue;
    let body = from[2]!.trim();
    if (body.startsWith("(")) {
      // The names may span lines inside the parentheses.
      let text = body.slice(1);
      while (!text.includes(")") && i + 1 < lines.length) text += ` ${(lines[++i] ?? "").replace(/#.*$/, "")}`;
      body = text.slice(0, text.indexOf(")") < 0 ? undefined : text.indexOf(")"));
    }
    for (const part of body.split(",")) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      const declared = (name ?? "").trim();
      if (!declared || declared === "*" || !/^\w+$/.test(declared)) continue;
      const local = (alias ?? declared).trim();
      if (!/^\w+$/.test(local)) continue;
      out.set(local, { module: from[1]!, name: declared });
    }
  }
  return out;
}

/** By document text: each keystroke compares with the text the one before it left. */
const textBindings = new WeakMap<Text, Map<string, ImportBinding>>();

function textImportBindings(text: Text): Map<string, ImportBinding> {
  let bindings = textBindings.get(text);
  if (!bindings) textBindings.set(text, (bindings = importBindings([...text.iterLines()])));
  return bindings;
}

function sameImportBindings(before: Map<string, ImportBinding>, after: Map<string, ImportBinding>): boolean {
  if (before.size !== after.size) return false;
  for (const [local, binding] of before) {
    const next = after.get(local);
    if (!next || next.module !== binding.module || next.name !== binding.name) return false;
  }
  return true;
}

/** What an index needs from the editor: a file's lines, and a module's file. */
export interface InheritanceDeps {
  readFiles: (paths: readonly string[]) => Promise<Map<string, string[] | null>>;
  /** `from a.b import X`: the file `a.b` names, `.x` resolved relative to `from`. */
  moduleFile?: (module: string, from: string) => Promise<string | null>;
}

/** Resolves the base names the graph stores to class declarations. */
export interface InheritanceIndex {
  /** The graph's classes by name. */
  byName: ReadonlyMap<string, ClassInheritance[]>;
  /** The graph's classes declared in one file. */
  byPath: ReadonlyMap<string, ClassInheritance[]>;
  /** Direct subclasses across the project, resolved and cached on first use. */
  subclasses(): Promise<Map<string, ClassInheritance[]>>;
  /** Files whose imports were read to resolve a base, a package's re-exports among them. */
  importSources: ReadonlySet<string>;
  /** Gutter lookups only consider bases named by declarations in this file. */
  subclassesIn(path: string): Promise<ReadonlyMap<string, ClassInheritance[]>>;
  /** Drop resolutions based on the previous text of an open file. */
  invalidateImports(path: string): void;
  /** Replace the classes one file declares after the graph was patched from its live buffer. */
  replaceClasses(path: string, classes: readonly ClassInheritance[]): void;
  /** A base declared in the subclass's own file. */
  exact(name: string, from: string): ClassInheritance[];
  /** Local declarations first, then imports, then a unique project class if there is no binding. */
  resolve(name: string, from: string): Promise<ClassInheritance[]>;
  /** Reads the imports of `paths` in one batch, ahead of the `resolve` calls that need them. */
  readImports(paths: readonly string[]): Promise<void>;
}

function addClass(map: Map<string, ClassInheritance[]>, key: string, decl: ClassInheritance) {
  const list = map.get(key);
  if (list) list.push(decl);
  else map.set(key, [decl]);
}

function removeClass(map: Map<string, ClassInheritance[]>, key: string, decl: ClassInheritance) {
  const list = map.get(key);
  if (!list) return;
  const at = list.indexOf(decl);
  if (at < 0) return;
  list.splice(at, 1);
  if (!list.length) map.delete(key);
}

/**
 * A unique name elsewhere in the project can still be unrelated: an import alias
 * may bind that name to a different class, or refer to an unindexed dependency.
 */
export function inheritanceIndex(graph: readonly ClassInheritance[], deps: InheritanceDeps): InheritanceIndex {
  const byName = new Map<string, ClassInheritance[]>();
  const byPath = new Map<string, ClassInheritance[]>();
  const byBase = new Map<string, ClassInheritance[]>();
  for (const cls of graph) {
    addClass(byName, cls.name, cls);
    addClass(byPath, cls.path, cls);
    for (const base of new Set(cls.bases)) addClass(byBase, base, cls);
  }
  let projectSubclasses: Promise<Map<string, ClassInheritance[]>> | undefined;
  const subclasses = new Map<string, Promise<ReadonlyMap<string, ClassInheritance[]>>>();
  const imports = new Map<string, Promise<Map<string, ImportBinding> | null>>();
  const importSources = new Set<string>();
  const moduleFiles = new Map<string, Promise<string | null>>();
  const answers = new Map<string, Map<string, Promise<ClassInheritance[]>>>();
  const exact = (name: string, from: string): ClassInheritance[] => {
    const found = byName.get(name) ?? [];
    return found.length <= 1
      ? found.filter((c) => c.path === from)
      : (byPath.get(from) ?? []).filter((c) => c.name === name);
  };
  const bindingsOf = (from: string): Promise<Map<string, ImportBinding> | null> => {
    let pending = imports.get(from);
    if (!pending) {
      importSources.add(from);
      pending = deps
        .readFiles([from])
        .then((files) => {
          const lines = files.get(from);
          return lines ? importBindings(lines) : null;
        })
        .catch(() => null);
      imports.set(from, pending);
    }
    return pending;
  };
  // Module resolution depends on the file layout, not on edited declarations: keep it so
  // patching a file does not re-ask the server for every unchanged importer's module.
  const moduleFileOf = (module: string, from: string): Promise<string | null> => {
    const resolve = deps.moduleFile;
    if (!resolve) return Promise.resolve(null);
    const key = `${from}\0${module}`;
    let pending = moduleFiles.get(key);
    if (!pending) {
      pending = resolve(module, from).then(
        (file) => {
          if (!file) moduleFiles.delete(key);
          return file;
        },
        () => {
          moduleFiles.delete(key);
          return null;
        },
      );
      moduleFiles.set(key, pending);
    }
    return pending;
  };
  // Follow only explicit re-exports. Bound the chain and avoid awaiting a cached
  // resolution that may itself depend on this one through a circular import.
  const resolveImport = async (
    { module, name }: ImportBinding,
    from: string,
    remaining: number,
  ): Promise<ClassInheritance[]> => {
    if (!remaining || !deps.moduleFile) return [];
    // `from . import X` names the package itself: resolve its `__init__`.
    const named = /^\.+$/.test(module) ? `${module}__init__` : module;
    const file = await moduleFileOf(named, from);
    if (file) {
      const declared = (byPath.get(file) ?? []).filter((decl) => decl.name === name);
      if (declared.length) return declared;
      const next = (await bindingsOf(file))?.get(name);
      return next ? resolveImport(next, file, remaining - 1) : [];
    }
    if (!module || module.startsWith(".")) return [];
    // A nested Python project can be indexed without being a module search root.
    const suffix = `/${module.replaceAll(".", "/")}`;
    const matches = (byName.get(name) ?? []).filter((decl) =>
      [".py", ".pyi", "/__init__.py", "/__init__.pyi"].some((ending) => decl.path.endsWith(suffix + ending)),
    );
    return matches.length === 1 ? matches : [];
  };
  const index: InheritanceIndex = {
    byName,
    byPath,
    importSources,
    subclasses: () => (projectSubclasses ??= subclassMap(index)),
    subclassesIn: (path) => {
      let pending = subclasses.get(path);
      if (!pending) {
        pending = collectSubclasses(
          index,
          (function* () {
            for (const name of new Set(byPath.get(path)?.map((cls) => cls.name))) {
              for (const cls of byBase.get(name) ?? []) yield [cls, name];
            }
          })(),
          path,
        );
        subclasses.set(path, pending);
      }
      return pending;
    },
    invalidateImports: (path) => {
      if (!imports.delete(path)) return;
      // Any importer may have followed a re-export through this file.
      answers.clear();
      subclasses.clear();
      projectSubclasses = undefined;
    },
    replaceClasses: (path, classes) => {
      for (const cls of byPath.get(path) ?? []) {
        removeClass(byName, cls.name, cls);
        for (const base of new Set(cls.bases)) removeClass(byBase, base, cls);
      }
      byPath.delete(path);
      for (const cls of classes) {
        addClass(byName, cls.name, cls);
        addClass(byPath, path, cls);
        for (const base of new Set(cls.bases)) addClass(byBase, base, cls);
      }
      // The file's declarations changed: its imports may have too, and any cached
      // resolution or subclass map may have named one of its classes.
      imports.delete(path);
      answers.clear();
      subclasses.clear();
      projectSubclasses = undefined;
    },
    exact,
    readImports: async (paths) => {
      // Without a module lookup an import never resolves a base: nothing to read for it.
      const unread = deps.moduleFile ? [...new Set(paths)].filter((p) => !imports.has(p)) : [];
      if (!unread.length) return;
      const files = deps.readFiles(unread).catch(() => new Map<string, string[] | null>());
      for (const p of unread) {
        importSources.add(p);
        imports.set(
          p,
          files.then((f) => {
            const lines = f.get(p);
            return lines ? importBindings(lines) : null;
          }),
        );
      }
      await files;
    },
    resolve: (name, from) => {
      const found = exact(name, from);
      if (found.length) return Promise.resolve(found);
      const global = byName.get(name) ?? [];
      const fallback = global.length === 1 ? [...global] : [];
      if (!deps.moduleFile) return Promise.resolve(fallback);
      let resolved = answers.get(from);
      if (!resolved) answers.set(from, (resolved = new Map()));
      let pending = resolved.get(name);
      if (!pending) {
        pending = (async () => {
          const binding = (await bindingsOf(from))?.get(name);
          if (!binding) return fallback;
          return resolveImport(binding, from, 4);
        })();
        resolved.set(name, pending);
      }
      return pending;
    },
  };
  return index;
}

/** The graph indexed once per project, with what every consumer derives from it. */
export interface PythonIndex {
  classes: readonly ClassInheritance[];
  index: InheritanceIndex;
  /**
   * Direct subclasses, keyed by [`declarationKey`] of the base they write. Built on first use:
   * it resolves every base of the project, which supertype lookups never need.
   */
  subclasses: () => Promise<Map<string, ClassInheritance[]>>;
}

let indexCache: { source: Promise<ClassInheritance[]>; pending: Promise<PythonIndex> } | null = null;

/**
 * The project's graph indexed once, shared by every consumer: the gutter, the type
 * hierarchy and the inspections all need the same name map, resolver and subclass map,
 * and rebuilding them per call (or per feature) would walk the graph again.
 */
/** What the project index reads: file lines and the file a module names. */
const PROJECT_DEPS: InheritanceDeps = {
  readFiles: readManyFileLines,
  moduleFile: (module, from) => lspRequest(() => commands.navResolveModule(module, from)),
};

export function projectPythonIndex(): Promise<PythonIndex> {
  const source = pythonInheritanceGraph();
  if (!indexCache || indexCache.source !== source) {
    const pending = source.then(async (graph) => {
      const index = inheritanceIndex(graph, PROJECT_DEPS);
      return { classes: graph, index, subclasses: index.subclasses };
    });
    indexCache = { source, pending };
    pending.catch(() => {
      if (indexCache?.pending === pending) indexCache = null;
    });
  }
  return indexCache.pending;
}

/** An open buffer's imports can change before the saved declarations refresh the index. */
export function invalidatePythonImports(path: string, before?: Text, after?: Text) {
  if (!indexCache) return;
  // The index keeps nothing else of a file's text, so other edits leave the subclass maps alone.
  if (before && after && sameImportBindings(textImportBindings(before), textImportBindings(after))) return;
  void indexCache.pending.then(
    ({ index }) => index.invalidateImports(path),
    () => {},
  );
}

/** Identifies one class declaration in the graph. */
export function declarationKey(cls: ClassInheritance): string {
  return `${cls.path}:${cls.line}:${cls.col}`;
}

/** The class declaration itself as a navigation target (its name identifier). */
export function classLocation(cls: ClassInheritance): Location {
  const start = { line: cls.line, col: cls.col };
  return { path: cls.path, range: { start, end: start } };
}

/** The method `method` (bare name) directly inside the class at `cls`'s position. */
export function methodInOutline(
  outline: readonly OutlineItem[],
  cls: ClassInheritance,
  method: string,
): OutlineItem | null {
  const find = (items: readonly OutlineItem[]): OutlineItem | null => {
    for (const it of items) {
      if (
        it.kind === "class" &&
        it.selection_range.start.line === cls.line &&
        it.selection_range.start.col === cls.col
      ) {
        return it.children.find((ch) => ch.kind === "method" && baseName(ch.name) === method) ?? null;
      }
      const deeper = find(it.children);
      if (deeper) return deeper;
    }
    return null;
  };
  return find(outline);
}

/** Direct subclasses, keyed by [`declarationKey`] of the base they write. */
export function subclassMap(index: InheritanceIndex): Promise<Map<string, ClassInheritance[]>> {
  return collectSubclasses(
    index,
    (function* () {
      for (const sameNamed of index.byName.values()) {
        for (const cls of sameNamed) for (const base of new Set(cls.bases)) yield [cls, base];
      }
    })(),
  );
}

async function collectSubclasses(
  index: InheritanceIndex,
  pairs: Iterable<[ClassInheritance, string]>,
  targetPath?: string,
): Promise<Map<string, ClassInheritance[]>> {
  const out = new Map<string, ClassInheritance[]>();
  const batch: Array<[ClassInheritance, string]> = [];
  let deadline = performance.now() + 8;
  const resolveBatch = async () => {
    const unresolved = batch.filter(([cls, base]) => !index.exact(base, cls.path).length);
    if (unresolved.length) await index.readImports(unresolved.map(([cls]) => cls.path));
    const declarations = await Promise.all(batch.map(([cls, base]) => index.resolve(base, cls.path)));
    batch.forEach(([cls], i) => {
      for (const decl of declarations[i]!) {
        if (targetPath === undefined || decl.path === targetPath) addClass(out, declarationKey(decl), cls);
      }
    });
    batch.length = 0;
    // Exact resolutions may all finish in microtasks. Give queued input and paint a turn.
    if (performance.now() >= deadline) {
      await new Promise<void>((resume) => setTimeout(resume, 0));
      deadline = performance.now() + 8;
    }
  };
  for (const pair of pairs) {
    batch.push(pair);
    // oxlint-disable-next-line no-await-in-loop -- bound both source text and module lookups in flight
    if (batch.length === 128) await resolveBatch();
  }
  if (batch.length) await resolveBatch();
  return out;
}

/** The declarations `cls` directly inherits from, in the order it writes them. */
export async function baseDeclarations(index: InheritanceIndex, cls: ClassInheritance): Promise<ClassInheritance[]> {
  const resolved = await Promise.all(cls.bases.map((base) => index.resolve(base, cls.path)));
  return resolved.flat();
}

/**
 * Standard bases that declare no method a project class could override or implement (only
 * dunders), so a chain ending in them is still fully known: `class Shape(ABC)`.
 */
const EMPTY_BASES: ReadonlySet<string> = new Set(["object", "ABC", "Generic", "Protocol"]);

/** One class `cls` inherits from, and how far up it sits (its direct bases are depth 1). */
export interface AncestorNode {
  decl: ClassInheritance;
  depth: number;
}

/** Ancestors of `cls`, and how deep the first base the project does not declare sits. */
export interface AncestryResolution {
  /** The declarations `cls` inherits from, nearest first. */
  ancestors: AncestorNode[];
  /**
   * Depth of the shallowest base name that names no class of the project (`dict`, a library
   * class), or `Infinity` when the chain resolved completely. A rule may trust the chain up
   * to that depth only: a foreign base can declare or implement anything.
   */
  firstUnresolvedDepth: number;
}

/**
 * Walks `cls`'s ancestry nearest first (breadth-first, each declaration once) and reports
 * at which depth the chain leaves the project. A rule that reasons about an ancestor at
 * depth `d` is sound exactly while `firstUnresolvedDepth > d`.
 */
export async function ancestryResolution(
  index: InheritanceIndex,
  cls: ClassInheritance,
  depth = 8,
): Promise<AncestryResolution> {
  // `cls` itself is not pre-seen: a cycle lists it once as its own ancestor.
  const seen = new Set<string>();
  const out: AncestorNode[] = [];
  let firstUnresolvedDepth = Infinity;
  let level: ClassInheritance[] = [cls];
  for (let d = 1; d <= depth && level.length; d++) {
    const next: ClassInheritance[] = [];
    const pairs = level.flatMap((current) => current.bases.map((base) => ({ current, base })));
    // oxlint-disable-next-line no-await-in-loop -- levels are sequential; resolves within a level are parallel
    const resolved = await Promise.all(pairs.map(({ current, base }) => index.resolve(base, current.path)));
    pairs.forEach(({ base }, i) => {
      const found = resolved[i]!;
      if (!found.length) {
        if (!EMPTY_BASES.has(base)) firstUnresolvedDepth = Math.min(firstUnresolvedDepth, d);
        return;
      }
      for (const parent of found) {
        const key = declarationKey(parent);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ decl: parent, depth: d });
        next.push(parent);
      }
    });
    level = next;
  }
  return { ancestors: out, firstUnresolvedDepth };
}

/** Every ancestor of `cls`, nearest first, up to `depth` levels. */
export async function ancestors(
  index: InheritanceIndex,
  cls: ClassInheritance,
  depth = 8,
): Promise<ClassInheritance[]> {
  return (await ancestryResolution(index, cls, depth)).ancestors.map((node) => node.decl);
}
