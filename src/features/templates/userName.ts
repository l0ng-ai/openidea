/** The user name for `$USER$` in file templates and the `user()` live-template variable. */
import { isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";

/** User name in a home-style path: `/Users/me/x`, `/home/me/x`, `C:\Users\me\x` or `C:/Users/me/x`. */
export function userNameFromPath(path: string): string {
  const p = path.replace(/\\/g, "/");
  return /^(?:\/(?:Users|home)\/|[A-Za-z]:\/Users\/)([^/]+)/.exec(p)?.[1] ?? "";
}

let osUser: string | null = null;
let loadingUser: Promise<void> | null = null;

function rootUser(): string {
  return userNameFromPath(useProject.getState().project?.root ?? "");
}

/** The OS account's name (the desktop app reads it once from the home directory), else the project path's. */
export async function loadUserName(): Promise<string> {
  if (isTauri()) {
    loadingUser ??= import("@tauri-apps/api/path")
      .then(({ homeDir }) => homeDir())
      .then((home) => {
        const p = home.replace(/\\/g, "/").replace(/\/+$/, "");
        osUser = p.slice(p.lastIndexOf("/") + 1) || null;
      })
      .catch(() => {});
    await loadingUser;
  }
  return osUser ?? rootUser();
}

/** Current OS user name if already known, so expansions without async variables stay synchronous. */
export function knownUser(): string | null {
  return isTauri() ? osUser : rootUser();
}
