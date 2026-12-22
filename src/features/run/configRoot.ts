/** The workspace folder a run configuration belongs to. */
import type { ProjectInfo, RunConfig } from "@/platform/ipc";
import { projectFolder } from "@/platform/project";
import { joinPath } from "./links";

/**
 * The folder of a multi-root workspace holding `config`: its `module` (absolute, or relative to
 * the project root) decides, else its working directory. `null` elsewhere.
 */
export function configFolder(
  config: Pick<RunConfig, "module" | "cwd">,
  project: ProjectInfo | null,
): { root: string; name: string } | null {
  if (!project?.workspace || project.workspace.projects.length < 2) return null;
  return projectFolder(project, joinPath(project.root, config.module?.trim() || config.cwd || ""));
}
