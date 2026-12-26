import type { ProjectViewNativeNode, ProjectViewPaneId, ProjectViewProjectionNode } from "@/workbench/projectViewPanes";
import { GROUP_PREFIX, type ProjectNode, type TreeModel } from "./model";
import { isInside, parentOf, relativeTo } from "./paths";

export interface DirectoryProjection {
  signature: string;
  nodes: ProjectViewProjectionNode[] | null;
}

const MAX_NODES = 4096;
const MAX_DEPTH = 32;

const acceptsNativeNode = (node: ProjectNode) => !node.placeholder && !node.group && !node.readOnly && !node.member;

const describe = (node: ProjectNode): ProjectViewNativeNode => ({
  id: node.key,
  path: node.path,
  label: node.label,
  kind: node.dir ? "directory" : "file",
});

export function projectionInput(model: TreeModel, key: string) {
  const folder = model.byKey.get(key);
  if (!folder?.dir || !acceptsNativeNode(folder)) return null;
  const children = model.children.get(key)?.filter(acceptsNativeNode).map(describe);
  if (!children || children.length > MAX_NODES) return null;
  const parent = describe(folder);
  return { parent, children, signature: JSON.stringify([parent, children]) };
}

function projectDirectory(
  mode: ProjectViewPaneId,
  key: string,
  native: ProjectNode[],
  rows: ProjectViewProjectionNode[],
) {
  if (!rows.length || rows.length > MAX_NODES) return null;
  const originals = new Map(native.filter(acceptsNativeNode).map((n) => [n.key, n]));
  const folders = new Map<string, ProjectViewProjectionNode & { kind: "virtualFolder" }>();
  const usedOriginals = new Set<string>();
  for (const row of rows) {
    if (row.kind === "existingNode") {
      if (!originals.has(row.id) || usedOriginals.has(row.id)) return null;
      usedOriginals.add(row.id);
    } else if (row.kind === "virtualFolder") {
      if (!row.id || !row.label || folders.has(row.id)) return null;
      folders.set(row.id, row);
    } else if (row.kind !== "inlineFolder") return null;
  }
  for (const row of rows) {
    if (row.kind === "inlineFolder") continue;
    for (let parent = row.parent, depth = 0; parent != null; depth++) {
      const folder = folders.get(parent);
      if (!folder || depth >= MAX_DEPTH) return null;
      parent = folder.parent;
    }
  }

  // Tuple encoding keeps virtual IDs disjoint even for several parents and plugin panes.
  const virtualKey = (id: string) => GROUP_PREFIX + "plugin:" + JSON.stringify([mode, key, id]);
  const children = new Map<string, ProjectNode[]>([[key, []]]);
  const byKey = new Map<string, ProjectNode>();
  for (const entry of folders.values()) {
    const id = virtualKey(entry.id);
    children.set(id, []);
    byKey.set(id, {
      key: id,
      path: id,
      chain: [],
      label: entry.label,
      dir: true,
      root: false,
      entry: null,
      ignored: false,
      excluded: false,
      symlink: false,
      icon: entry.icon ?? undefined,
      group: true,
      readOnly: true,
      virtualFolder: true,
      virtualFolderId: entry.id,
    });
  }
  for (const row of rows) {
    if (row.kind === "inlineFolder") continue;
    const node = row.kind === "existingNode" ? originals.get(row.id)! : byKey.get(virtualKey(row.id))!;
    const parent = row.parent == null ? key : virtualKey(row.parent);
    children.get(parent)!.push(node);
  }
  const top = children.get(key)!;
  for (const node of native) if (!node.placeholder && !usedOriginals.has(node.key)) top.push(node);
  top.unshift(...native.filter((n) => n.placeholder));
  return { children, byKey };
}

export function projectNativeTree(
  model: TreeModel,
  mode: ProjectViewPaneId,
  projections: ReadonlyMap<string, DirectoryProjection>,
  inlinedFolders: ReadonlySet<string>,
): TreeModel {
  let result: TreeModel | undefined;
  const projectedDirectories = new Set<string>();
  for (const [key, projection] of projections) {
    if (!projection.nodes || projectionInput(model, key)?.signature !== projection.signature) continue;
    const projected = projectDirectory(mode, key, model.children.get(key)!, projection.nodes);
    if (!projected) continue;
    result ??= { ...model, children: new Map(model.children), byKey: new Map(model.byKey), projectedDirectories };
    for (const [parent, rows] of projected.children) {
      result.children.set(parent, rows);
      projectedDirectories.add(parent);
    }
    for (const [id, node] of projected.byKey) result.byKey.set(id, node);
  }
  return inlineFolders(result ?? model, inlinedFolders);
}

/** The folders the answers show as their contents: each below the directory it answers for, or a project root. */
export function inlinedFoldersOf(
  model: TreeModel,
  projections: ReadonlyMap<string, DirectoryProjection>,
): ReadonlySet<string> {
  const folders = new Set<string>();
  for (const [key, { nodes }] of projections) {
    const parent = model.byKey.get(key);
    if (!parent || !nodes || nodes.length > MAX_NODES) continue;
    for (const row of nodes)
      if (row.kind === "inlineFolder" && (row.path === parent.path ? parent.root : isInside(row.path, parent.path)))
        folders.add(row.path);
  }
  return folders;
}

/** Puts the children of each inlined folder where its row was; empty and loading folders keep their row. */
function inlineFolders(model: TreeModel, folders: ReadonlySet<string>): TreeModel {
  const inlined = new Set<string>();
  for (const path of folders) {
    const key = model.keyOfPath.get(path);
    if (key !== undefined && model.byKey.get(key)?.path === path && model.children.get(key)?.length) inlined.add(key);
  }
  if (!inlined.size) return model;
  const flat = (rows: ProjectNode[]): ProjectNode[] => {
    if (!rows.some((row) => inlined.has(row.key))) return rows;
    const origins = new Map<string, string>();
    const expand = (nodes: ProjectNode[], base?: string): ProjectNode[] =>
      nodes.flatMap((node) => {
        if (!inlined.has(node.key)) return [node];
        const from = base ?? (node.root ? node.path : parentOf(node.path));
        const children = model.children.get(node.key)!;
        for (const child of children) origins.set(child.key, relativeTo(from, node.path));
        return expand(children, from);
      });
    const shown = expand(rows);
    // Rows are keyed by path; the grey text tells apart the ones that look the same.
    const count = new Map<string, number>();
    for (const { label } of shown) count.set(label, (count.get(label) ?? 0) + 1);
    return shown.map((node) => {
      const origin = count.get(node.label)! > 1 && origins.get(node.key);
      return origin ? { ...node, detail: node.detail ?? origin } : node;
    });
  };
  const children = new Map(model.children);
  const projectedDirectories = new Set(model.projectedDirectories);
  for (const [key, rows] of model.children) {
    const shown = flat(rows);
    if (shown === rows) continue;
    children.set(key, shown);
    projectedDirectories.add(key);
  }
  return { ...model, roots: flat(model.roots), children, projectedDirectories, inlined };
}

export function ancestorsInTree(model: TreeModel): (key: string) => string[] {
  const parents = new Map<string, string>();
  for (const [parent, children] of model.children)
    if (!model.inlined?.has(parent)) for (const child of children) parents.set(child.key, parent);
  return (key) => {
    const ancestors: string[] = [];
    for (let parent = parents.get(key); parent !== undefined; parent = parents.get(parent)) ancestors.push(parent);
    return ancestors;
  };
}
