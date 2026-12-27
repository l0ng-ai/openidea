import type { ProjectInfo } from "@/platform/ipc";

/** What a route index is of: the project and its workspace members. */
export function indexKey(root: string, project: ProjectInfo | null): string {
  return JSON.stringify([root, project?.workspace?.projects ?? null]);
}
