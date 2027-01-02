import { call, commands, isTauri } from "./ipc";

/** The tree-cache key prefix of every Remote Host tree of deployment server `server` (#8688). */
// The id is encoded so that one server's prefix never matches another id that extends it ("a" and "a:b").
export const deploymentCachePrefix = (server: string) => `deploy:${encodeURIComponent(server)}:`;

/** Deployment servers `ids` were deleted: drop their cached Remote Host trees (#8688). */
export function forgetDeploymentServers(ids: readonly string[]) {
  if (!isTauri()) return;
  for (const id of ids) void call(commands.remoteTreeCacheDeletePrefix(deploymentCachePrefix(id))).catch(() => {});
}
