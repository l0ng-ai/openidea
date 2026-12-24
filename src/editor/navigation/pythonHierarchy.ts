/**
 * Type hierarchy, super methods and implementations for Python from the IDE's inheritance
 * graph. basedpyright and pyrefly declare no `typeHierarchyProvider` and analyse a single
 * root, so those features cannot be answered by the server; the graph knows every
 * `class X(Base)` of the project, attached dependency roots included.
 */
import { type ClassInheritance, type HierarchyItem, type Location, type OutlineItem, type Pos } from "@/platform/ipc";
import {
  ancestors,
  baseDeclarations,
  classLocation,
  declarationKey,
  importBindings,
  inheritanceIndex,
  methodInOutline,
  projectPythonIndex,
  subclassMap,
  type InheritanceDeps,
  type InheritanceIndex,
} from "./inheritanceGraph";
import { baseName, memberAt, type SuperDeps } from "./structureNav";

/** The project's classes with their base names, indexed for lookups. */
export interface PythonHierarchy {
  index: InheritanceIndex;
  /** Classes by `path:line`, so a position lookup does not scan the whole project graph. */
  byLine: ReadonlyMap<string, ClassInheritance[]>;
  /** Direct subclasses by [`declarationKey`] of the base they write (from the shared index). */
  subclasses?: () => Promise<ReadonlyMap<string, ClassInheritance[]>>;
}

/** Indexes `classes`; `deps` reads the files an ambiguous base name's imports point at. */
export function pythonHierarchy(classes: readonly ClassInheritance[], deps: InheritanceDeps): PythonHierarchy {
  const byLine = new Map<string, ClassInheritance[]>();
  for (const cls of classes) {
    const key = `${cls.path}:${cls.line}`;
    byLine.set(key, [...(byLine.get(key) ?? []), cls]);
  }
  return { index: inheritanceIndex(classes, deps), byLine };
}

/** Whether `path` is a Python source the inheritance graph covers. */
export const isPythonPath = (path: string) => /\.pyi?$/.test(path);

let cache: { classes: readonly ClassInheritance[]; byLine: Map<string, ClassInheritance[]> } | null = null;

/** The open project's graph, indexed once and shared with the gutter and the inspections. */
export async function projectPythonHierarchy(): Promise<PythonHierarchy> {
  const project = await projectPythonIndex();
  if (cache?.classes !== project.classes) {
    const byLine = new Map<string, ClassInheritance[]>();
    for (const cls of project.classes) {
      const key = `${cls.path}:${cls.line}`;
      byLine.set(key, [...(byLine.get(key) ?? []), cls]);
    }
    cache = { classes: project.classes, byLine };
  }
  return { index: project.index, byLine: cache.byLine, subclasses: project.subclasses };
}

/** The graph's class declared on `pos`'s line in `path` (the column picks between two on one line). */
export function classAt(hierarchy: PythonHierarchy, path: string, pos: Pos): ClassInheritance | null {
  const onLine = hierarchy.byLine.get(`${path}:${pos.line}`) ?? [];
  return onLine.find((c) => c.col === pos.col) ?? (onLine.length === 1 ? onLine[0]! : null);
}

/** A graph class as the type-hierarchy / supertype item a language server would return. */
export function classItem(cls: ClassInheritance): HierarchyItem {
  const range = { start: { line: cls.line, col: cls.col }, end: { line: cls.line, col: cls.col + cls.name.length } };
  return {
    name: cls.name,
    kind: "class",
    detail: null,
    path: cls.path,
    range,
    selectionRange: range,
    fromRanges: [],
  };
}

/** The declarations `cls` directly inherits from, in the order it writes them. */
export const pythonSupertypes = (hierarchy: PythonHierarchy, cls: ClassInheritance) =>
  baseDeclarations(hierarchy.index, cls);

/** The Python supertypes of the type at `pos` in `path`, as hierarchy items. */
export async function pythonSupertypeItems(
  hierarchy: PythonHierarchy,
  path: string,
  pos: Pos,
): Promise<HierarchyItem[]> {
  const cls = classAt(hierarchy, path, pos);
  return cls ? (await pythonSupertypes(hierarchy, cls)).map(classItem) : [];
}

const subclassMaps = new WeakMap<PythonHierarchy, Promise<Map<string, ClassInheritance[]>>>();

/** Direct subclasses: the shared index's map, or one derived for a hand-built hierarchy. */
function subclassesOf(hierarchy: PythonHierarchy): Promise<ReadonlyMap<string, ClassInheritance[]>> {
  if (hierarchy.subclasses) return hierarchy.subclasses();
  let map = subclassMaps.get(hierarchy);
  if (!map) subclassMaps.set(hierarchy, (map = subclassMap(hierarchy.index)));
  return map;
}

/** The declarations directly inheriting from `cls`. */
export async function pythonSubtypes(hierarchy: PythonHierarchy, cls: ClassInheritance): Promise<ClassInheritance[]> {
  return (await subclassesOf(hierarchy)).get(declarationKey(cls)) ?? [];
}

/** Every ancestor of `cls`, nearest first. */
export const pythonAncestors = (hierarchy: PythonHierarchy, cls: ClassInheritance) => ancestors(hierarchy.index, cls);

/** Every descendant of `cls`, nearest level first, each declaration once. */
export async function pythonDescendants(
  hierarchy: PythonHierarchy,
  cls: ClassInheritance,
  depth = 8,
): Promise<ClassInheritance[]> {
  const subclasses = await subclassesOf(hierarchy);
  const seen = new Set<string>([declarationKey(cls)]);
  const out: ClassInheritance[] = [];
  let level = [cls];
  for (let d = 0; d < depth && level.length; d++) {
    const next: ClassInheritance[] = [];
    for (const parent of level) {
      for (const sub of subclasses.get(declarationKey(parent)) ?? []) {
        const key = declarationKey(sub);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(sub);
        next.push(sub);
      }
    }
    level = next;
  }
  return out;
}

/** Super Method (⌘U) deps backed by the graph, for a language server without a type hierarchy. */
export function pythonSuperDeps(
  hierarchy: PythonHierarchy,
  outline: (path: string) => Promise<OutlineItem[]>,
): SuperDeps {
  return {
    supertypes: (path, pos) => pythonSupertypeItems(hierarchy, path, pos),
    outline,
  };
}

/** A base's construction never runs a subclass's constructor: its usages are no usages of the subclass's. */
const CONSTRUCTORS = new Set(["__init__", "__new__"]);

const onName = (item: OutlineItem, pos: Pos) =>
  pos.line === item.selection_range.start.line &&
  pos.col >= item.selection_range.start.col &&
  pos.col <= item.selection_range.end.col;

/** The methods the Python method named at `pos` in `path` overrides, in every ancestor of its class, nearest first. */
export async function pythonOverriddenMethods(
  hierarchy: PythonHierarchy,
  path: string,
  pos: Pos,
  outline: (path: string) => Promise<OutlineItem[]>,
): Promise<Location[]> {
  const { method, type } = memberAt(await outline(path), pos);
  if (!method || !type || !type.children.includes(method) || !onName(method, pos)) return [];
  const name = baseName(method.name);
  if (CONSTRUCTORS.has(name)) return [];
  // The graph is rebuilt on save: after an unsaved edit, another class can sit on the line it knows.
  const cls = classAt(hierarchy, path, type.selection_range.start);
  if (cls?.name !== type.name) return [];
  const own = declarationKey(cls);
  // `class TestCase(django.test.TestCase)` keeps only the base's last segment, which names the class itself.
  const ancestors = (await pythonAncestors(hierarchy, cls)).filter((a) => declarationKey(a) !== own);
  const outlines = await Promise.all(ancestors.map((a) => outline(a.path).catch(() => [] as OutlineItem[])));
  return ancestors.flatMap((a, i) => {
    const declared = methodInOutline(outlines[i]!, a, name);
    return declared ? [{ path: a.path, range: declared.selection_range }] : [];
  });
}

/**
 * Go to Implementation targets of the Python class or method at `pos` in `path`: the classes
 * inheriting from it, or the methods overriding it, anywhere below it in the graph.
 */
export async function pythonImplementationTargets(
  hierarchy: PythonHierarchy,
  path: string,
  pos: Pos,
  outline: (path: string) => Promise<OutlineItem[]>,
  depth = 8,
): Promise<Location[]> {
  const outlines = new Map<string, Promise<OutlineItem[]>>();
  const outlineOf = (p: string) => {
    let o = outlines.get(p);
    if (!o) outlines.set(p, (o = outline(p).catch(() => [] as OutlineItem[])));
    return o;
  };
  const member = memberAt(await outlineOf(path), pos);
  if (!member.type) return [];
  const cls = classAt(hierarchy, path, member.type.selection_range.start);
  if (!cls) return [];
  const descendants = await pythonDescendants(hierarchy, cls, depth);
  if (!member.method) return descendants.map(classLocation);
  const name = baseName(member.method.name);
  const subOutlines = await Promise.all(descendants.map((sub) => outlineOf(sub.path)));
  const targets: Location[] = [];
  descendants.forEach((sub, i) => {
    const method = methodInOutline(subOutlines[i]!, sub, name);
    if (method) targets.push({ path: sub.path, range: method.selection_range });
  });
  return targets;
}

/** What the classes of installed packages are looked up with. */
export interface LibraryDeps {
  readFiles: InheritanceDeps["readFiles"];
  /** The file a module names, in the project, the installed packages or the standard library. */
  moduleFile: (module: string, from: string) => Promise<string | null>;
  /** The classes a file declares. */
  fileClasses: (path: string) => Promise<ClassInheritance[]>;
  /** The classes `path` declares, and the installed packages' ones named like the one at `pos` or inheriting from that name. */
  relatedClasses: (path: string, pos: Pos) => Promise<ClassInheritance[]>;
}

/**
 * The direct subclasses, in the project and the installed packages, of the class at `pos` in the
 * library file `path`; null when no class is declared there. The project graph has no library class.
 */
export async function librarySubtypes(
  project: PythonHierarchy,
  deps: LibraryDeps,
  path: string,
  pos: Pos,
): Promise<ClassInheritance[] | null> {
  const related = await deps.relatedClasses(path, pos);
  const cls = related.find((c) => c.path === path && c.line === pos.line);
  if (!cls) return null;
  const known = new Set(related.map(declarationKey));
  const own = [...project.index.byName.values()]
    .flat()
    .filter((c) => (c.name === cls.name || c.bases.includes(cls.name)) && !known.has(declarationKey(c)));
  const index = inheritanceIndex([...own, ...related], deps);
  return (await index.subclassesIn(path)).get(declarationKey(cls)) ?? [];
}

/**
 * Every ancestor of the class at `pos` in `path`, nearest first, following bases into the installed
 * packages and the standard library; null when no class is declared there.
 */
export async function pythonAncestorsWithLibraries(
  project: PythonHierarchy,
  deps: LibraryDeps,
  path: string,
  pos: Pos,
  depth = 12,
): Promise<ClassInheritance[] | null> {
  const files = new Map<string, Promise<ClassInheritance[]>>();
  const classesOf = (file: string) => {
    let classes = files.get(file);
    if (!classes) files.set(file, (classes = deps.fileClasses(file).catch(() => [])));
    return classes;
  };
  const declared = async (name: string, from: string, remaining: number): Promise<ClassInheritance | null> => {
    const here = (await classesOf(from)).find((c) => c.name === name);
    if (here || !remaining) return here ?? null;
    const lines = (await deps.readFiles([from]).catch(() => null))?.get(from);
    const binding = lines && importBindings(lines).get(name);
    if (!binding) return null;
    // `from . import X` names the package itself.
    const module = /^\.+$/.test(binding.module) ? `${binding.module}__init__` : binding.module;
    const file = await deps.moduleFile(module, from).catch(() => null);
    return file && file !== from ? declared(binding.name, file, remaining - 1) : null;
  };
  const cls = classAt(project, path, pos) ?? (await classesOf(path)).find((c) => c.line === pos.line);
  if (!cls) return null;
  const inProject = (c: ClassInheritance) => project.index.byPath.has(c.path);
  const basesOf = async (c: ClassInheritance): Promise<ClassInheritance[]> => {
    const found = await Promise.all(
      c.bases.map(async (base) => {
        const own = inProject(c) ? await project.index.resolve(base, c.path) : [];
        if (own.length) return own;
        const library = await declared(base, c.path, 6);
        return library ? [library] : [];
      }),
    );
    return found.flat();
  };
  const seen = new Set([declarationKey(cls)]);
  const out: ClassInheritance[] = [];
  let level = [cls];
  for (let d = 0; d < depth && level.length; d++) {
    // oxlint-disable-next-line no-await-in-loop -- each level is found from the one before
    const next = (await Promise.all(level.map(basesOf))).flat();
    level = next.filter((c) => !seen.has(declarationKey(c)) && seen.add(declarationKey(c)));
    out.push(...level);
  }
  return out;
}
