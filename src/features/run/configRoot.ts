/**
 * The workspace root a run configuration belongs to: its `module` (absolute, or relative to
 * the project root) decides, falling back to its working directory. `null` outside a
 * multi-root workspace, or when no root owns it.
 */
import type { RunConfig } from "@/platform/ipc";
import { joinPath } from "./links";

export function configWorkspaceRoot(
  config: Pick<RunConfig, "module" | "cwd">,
  projectRoot: string,
  roots: readonly string[] | null | undefined,
): string | null {
  if (!roots || roots.length < 2) return null;
  const module = config.module?.trim();
  const dir = joinPath(projectRoot, module || config.cwd || "");
  return (
    [...roots].filter((root) => dir === root || dir.startsWith(root + "/")).sort((a, b) => b.length - a.length)[0] ??
    null
  );
}
