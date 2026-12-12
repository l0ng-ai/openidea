/**
 * The run configurations of the active root of an attached workspace: when the project is a
 * multi-root workspace, the chooser lists the configurations that run inside the root holding
 * the active editor file; every configuration shows when the active root has none.
 */
import type { RunConfig } from "@/platform/ipc";
import { projectFolder, useProject } from "@/platform/project";
import { runDirectory } from "./navigate";

/**
 * `true` when `config` runs inside `root` (or `root` is its default working directory):
 * its `module` (absolute, or relative to the project root) or its resolved `cwd` points there.
 */
function configRunsInRoot(config: RunConfig, root: string): boolean {
  const module = config.module?.trim();
  if (module) return module === root || module.startsWith(root + "/");
  return runDirectory(config.cwd) === root || (config.cwd ?? "").startsWith(root + "/");
}

/**
 * The configurations to list in the chooser: with an attached workspace, the ones of the root
 * holding the active editor file, or the folder's path (`activePath` when it is a directory),
 * else every configuration (a single-root project never filters).
 */
export function configsForActiveRoot(configs: readonly RunConfig[], activePath: string | null): readonly RunConfig[] {
  const project = useProject.getState().project;
  if (!project?.workspace || project.workspace.projects.length < 2) return configs;
  const root = projectFolder(project, activePath ?? "")?.root;
  if (!root) return configs;
  const matching = configs.filter((c) => configRunsInRoot(c, root));
  return matching.length ? matching : configs;
}
