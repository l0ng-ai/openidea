import { call, commands } from "@/platform/ipc";

const origins = new Map<string, Promise<string | null>>();

/**
 * The `origin` URL of `repoRoot` (any `~/.ssh/config` host alias resolved), read once per
 * repository: every session header and reply of an agent asks for it.
 */
export function originRemoteUrl(repoRoot: string | null): Promise<string | null> {
  const key = repoRoot ?? "";
  let origin = origins.get(key);
  if (!origin) {
    origin = call(commands.vcsRemotes(repoRoot)).then(
      (remotes) => {
        const remote = remotes.find((r) => r.name === "origin");
        return remote ? (remote.resolvedUrl ?? remote.url) : null;
      },
      () => {
        origins.delete(key);
        return null;
      },
    );
    origins.set(key, origin);
  }
  return origin;
}
