/**
 * The Project view's context menu for one file or folder outside the tree: IDEA's navigation
 * bar shows it on a right-click of a folder or file segment.
 */
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { prepareMenuGroups } from "@/workbench/contributions";
import { prepareLibraryTargets } from "./addLibrary";
import { contextMenuItems, projectViewMenuGroupContext } from "./contextMenu";
import type { ProjectNode } from "./model";
import { isReadOnlyPath, selectModel, useProjectTree } from "./store";

/** The tree's node for `path` when it is loaded, else one built from the path alone. */
export function nodeForPath(path: string, dir: boolean): ProjectNode {
  const model = selectModel(useProjectTree.getState());
  const key = model.keyOfPath.get(path);
  const node = key === undefined ? undefined : model.byKey.get(key);
  if (node && !node.placeholder && !node.group) return node;
  const root = useProject.getState().project?.root === path;
  return {
    key: path,
    path,
    chain: [path],
    label: path.slice(path.lastIndexOf("/") + 1) || path,
    dir,
    root,
    entry: null,
    ignored: false,
    excluded: false,
    symlink: false,
    ...(isReadOnlyPath(path) && { readOnly: true }),
  };
}

export async function projectItemMenuItems(
  path: string,
  dir: boolean,
  at: { x: number; y: number },
): Promise<MenuItem[]> {
  const node = nodeForPath(path, dir);
  const contributionContext = projectViewMenuGroupContext([node]);
  // Contributed groups and library folders may read the filesystem first, as in the tree.
  await Promise.all([prepareMenuGroups("projectView", contributionContext), prepareLibraryTargets([node])]);
  return contextMenuItems([node], at, { outsideTree: true, contributionContext });
}
