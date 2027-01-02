/**
 * Nested Java classes under External Libraries: group `Outer$Inner.class`
 * files as children of `Outer.class`, recursively. Anonymous and local
 * classes (`Outer$1`, `Outer$1State`) have a digit-leading segment and are
 * never shown. A document outline, once loaded, replaces the fallback
 * location (the inner class file) with the symbol's declaration range.
 */
import type { ClassKind, FileEntry, OutlineItem, Pos } from "@/bindings";
import type { ProjectNode } from "./model";

const CLASS_SUFFIX = /\.class$/i;
const HIDDEN_SEGMENT = /^\d/;
const TYPE_KINDS: ReadonlySet<OutlineItem["kind"]> = new Set(["class", "interface", "enum", "struct"]);

const basename = (path: string) => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

export interface NestedClass {
  /** Stable key, independent of the outline: `<outer>\0class:<A$B>`. */
  key: string;
  /** Real outer `.class` file; resolved to its source when navigating. */
  outerPath: string;
  /** Real class file of this nested class. */
  path: string;
  label: string;
  segments: readonly string[];
  children: NestedClass[];
  /** Where a click lands: the inner class file, or the outline's document. */
  navPath: string;
  /** Where a click lands in `navPath`; zero until an outline supplies it. */
  selection: Pos;
  /** Declared type from the outline symbol; null until known or when unknown. */
  kind: ClassKind | null;
}

/** Whether a listing entry is an inner class of `outerPath`, including hidden anonymous/local ones. */
export function isNestedClassEntry(entry: FileEntry, outerPath: string): boolean {
  if (!CLASS_SUFFIX.test(entry.name)) return false;
  const parts = entry.name.replace(CLASS_SUFFIX, "").split("$");
  return parts.length > 1 && parts[0] === basename(outerPath).replace(CLASS_SUFFIX, "");
}

/** Groups the `.class` entries of one folder that belong to `outerPath`. */
export function nestedClasses(outerPath: string, entries: readonly FileEntry[]): NestedClass[] {
  const outerSimple = basename(outerPath).replace(CLASS_SUFFIX, "");
  const bySimple = new Map<string, FileEntry>();
  for (const entry of entries)
    if (CLASS_SUFFIX.test(entry.name)) bySimple.set(entry.name.replace(CLASS_SUFFIX, ""), entry);

  const roots: NestedClass[] = [];
  const byKey = new Map<string, NestedClass>();
  for (const [simple, entry] of bySimple) {
    const parts = simple.split("$");
    if (parts.length < 2 || parts[0] !== outerSimple || parts.some((p) => HIDDEN_SEGMENT.test(p))) continue;
    for (let i = 1; i < parts.length; i++) {
      const chain = parts.slice(0, i + 1);
      const key = chain.join("$");
      let node = byKey.get(key);
      if (node) continue;
      const file = bySimple.get(key) ?? entry;
      node = {
        key: `${outerPath}\u0000class:${key}`,
        outerPath,
        path: file.path,
        label: parts[i]!,
        segments: chain,
        children: [],
        navPath: file.path,
        selection: { line: 0, col: 0 },
        kind: null,
      };
      byKey.set(key, node);
      if (i === 1) roots.push(node);
      else byKey.get(chain.slice(0, -1).join("$"))?.children.push(node);
    }
  }
  const sort = (nodes: NestedClass[]) => {
    nodes.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    for (const n of nodes) sort(n.children);
  };
  sort(roots);
  return roots;
}

/**
 * Enriches the tree with declaration positions from a loaded outline. Symbols
 * absent from the outline keep the fallback: open the nested class file itself.
 */
export function applyOutline(
  roots: readonly NestedClass[],
  outline: readonly OutlineItem[] | undefined,
  documentPath: string,
): void {
  const walk = (nodes: readonly NestedClass[], items: readonly OutlineItem[]) => {
    for (const node of nodes) {
      const item =
        items.find((i) => i.name === node.label && TYPE_KINDS.has(i.kind)) ?? items.find((i) => i.name === node.label);
      if (item) {
        node.navPath = documentPath;
        node.selection = { line: item.selection_range.start.line, col: item.selection_range.start.col };
        node.kind = symbolClassKind(item.kind);
        walk(node.children, item.children);
      } else walk(node.children, []);
    }
  };
  const items = outline ?? [];
  // A Java source / decompiled class lists the outer type once; its children
  // are the declarations we want to match, as in "Show Members".
  const outer = basename(documentPath).replace(/\.(class|java|kt)$/i, "");
  const sole = items.length === 1 ? items[0]! : null;
  walk(roots, sole && TYPE_KINDS.has(sole.kind) && sole.name === outer ? sole.children : items);
}

const findType = (items: readonly OutlineItem[], name: string): OutlineItem | undefined =>
  items.find((i) => i.name === name && TYPE_KINDS.has(i.kind)) ?? items.find((i) => i.name === name);

/**
 * Finds a nested type by its `$` chain in an outline of the *resolved source*
 * document. Servers differ on whether the outer type is itself a top-level
 * symbol with the nested types as children, so both shapes are accepted.
 */
export function findNestedSymbol(
  outline: readonly OutlineItem[] | undefined,
  chain: readonly string[],
): OutlineItem | null {
  if (!outline?.length || chain.length < 2) return null;
  const wanted = chain.slice(1);
  const descend = (items: readonly OutlineItem[]): OutlineItem | null => {
    let found: OutlineItem | null = null;
    let level = items;
    for (const name of wanted) {
      const item = findType(level, name);
      if (!item) return null;
      found = item;
      level = item.children;
    }
    return found;
  };
  const outer = findType(outline, chain[0]!);
  return (outer && descend(outer.children)) || descend(outline);
}

/** Declaration of the outer type itself, so opening a class resets the caret off nested rows. */
export function findOuterSymbol(outline: readonly OutlineItem[] | undefined, name?: string): OutlineItem | null {
  if (!outline?.length) return null;
  const types = outline.filter((i) => TYPE_KINDS.has(i.kind));
  const named = name ? types.find((i) => i.name === name) : undefined;
  return named ?? types.find((i) => i.children.length) ?? types[0] ?? null;
}

/** LSP symbol kind → the declared class type shown as an icon. */
function symbolClassKind(kind: OutlineItem["kind"]): ClassKind | null {
  switch (kind) {
    case "class":
    case "struct":
      return "class";
    case "interface":
      return "interface";
    case "enum":
      return "enum";
    default:
      return null;
  }
}

/** Converts a grouped tree to rows, keyed by the row whose children they are. */
export function nestedClassTree(roots: readonly NestedClass[], outerKey: string): Map<string, ProjectNode[]> {
  const out = new Map<string, ProjectNode[]>();
  const convert = (nested: NestedClass): ProjectNode => {
    const node: ProjectNode = {
      key: nested.key,
      path: nested.navPath,
      chain: [],
      label: `${nested.label}.class`,
      dir: false,
      root: false,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      readOnly: true,
      classChild: true,
      classKind: nested.kind,
      classFilePath: nested.path,
      classOuterPath: nested.outerPath,
      classChain: nested.segments,
      member: {
        name: nested.label,
        detail: null,
        kind: "class",
        range: { start: nested.selection, end: nested.selection },
        selection_range: { start: nested.selection, end: nested.selection },
        children: [],
      },
    };
    const children = nested.children.map(convert);
    if (children.length) out.set(node.key, children);
    return node;
  };
  out.set(outerKey, roots.map(convert));
  return out;
}
