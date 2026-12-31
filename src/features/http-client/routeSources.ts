import type { ProjectInfo, RouteSource } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { basename, projectFolder, useProject } from "@/platform/project";

/** The commands that list a language's files that may declare routes. */
export type RouteSourcesCommand = Extract<keyof typeof commands, `${string}RouteSources`>;

const primed = new Map<RouteSourcesCommand, RouteSource[]>();

/** Hands an index about to scan the project the sources already read for it; they are let go right after. */
export function primeRouteSources(command: RouteSourcesCommand, sources: RouteSource[]): void {
  primed.set(command, sources);
  setTimeout(() => primed.delete(command));
}

const openRoot = () => useProject.getState().project?.root ?? null;

/** The project's files that may declare routes, as `command` finds them. */
export async function readRouteSources(command: RouteSourcesCommand): Promise<RouteSource[]> {
  const project = openRoot();
  const sources = primed.get(command) ?? (await call(commands[command]()));
  // Another project may have been opened meanwhile.
  if (project !== openRoot()) return sources;
  if (outside.project !== project) outside = { project, folders: new Set() };
  for (const { root } of sources) if (root) outside.folders.add(ipcPath(root));
  return sources;
}

/** The content roots outside the project folder (its modules elsewhere) that files were found in. */
let outside: { project: string | null; folders: Set<string> } = { project: null, folders: new Set() };

/** The project folder `path` belongs to, or the content root outside the project that holds it. */
export function routeFolder(project: ProjectInfo | null, path: string): { root: string; name: string } | null {
  const own = projectFolder(project, path);
  if (own && isSameOrInside(path, ipcPath(own.root))) return own;
  if (!project || outside.project !== project.root) return null;
  let root = "";
  for (const folder of outside.folders) if (folder.length > root.length && isSameOrInside(path, folder)) root = folder;
  return root ? { root, name: basename(root) } : null;
}
