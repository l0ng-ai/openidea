import type { ProjectViewNativeNode, ProjectViewPaneId, ProjectViewProjectionNode } from "@/workbench/projectViewPanes";
import { GROUP_PREFIX, type ProjectNode, type TreeModel } from "./model";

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
    } else return null;
  }
  for (const row of rows) {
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
  return result ?? model;
}

export function ancestorsInTree(model: TreeModel): (key: string) => string[] {
  const parents = new Map<string, string>();
  for (const [parent, children] of model.children) for (const child of children) parents.set(child.key, parent);
  return (key) => {
    const ancestors: string[] = [];
    for (let parent = parents.get(key); parent !== undefined; parent = parents.get(parent)) ancestors.push(parent);
    return ancestors;
  };
}
