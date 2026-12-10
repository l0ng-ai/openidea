/** Local user's home directory for expanding agent-authored `~/` paths outside remote windows. */
import { useEffect, useState } from "react";
import { isTauri } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useRemote } from "@/platform/remote";

let cached: Promise<string | null> | null = null;
/** The resolved directory, so components mounted after it arrives start with it. */
let resolved: string | null | undefined;

/** Home directory on the local machine (`/`-separated, no trailing slash); null outside Tauri. */
export function loadHomeDir(): Promise<string | null> {
  if (!isTauri()) return Promise.resolve(null);
  return (cached ??= import("@tauri-apps/api/path")
    .then(({ homeDir }) => homeDir())
    .then((dir) => {
      if (!dir) return null;
      const norm = ipcPath(dir);
      const trimmed = norm.replace(/\/+$/, "");
      return trimmed || (norm.startsWith("/") ? "/" : null);
    })
    .catch(() => null)
    .then((dir) => (resolved = dir)));
}

/** Local user's home directory, or `null` in remote/non-Tauri windows where `~/` refers to another host. */
export function useAgentsHomeDir(): string | null {
  const remote = useRemote((state) => state.session !== null);
  // A message rendered without the directory renders again once it arrives, which in a long
  // conversation moves the offset under the reader: start with it when it is known.
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    if (remote || resolved !== undefined) return;
    let alive = true;
    void loadHomeDir().then((dir) => {
      if (alive) setHome(dir);
    });
    return () => {
      alive = false;
    };
  }, [remote]);
  if (remote) return null;
  return resolved !== undefined ? resolved : home;
}
