/** File › Remote Development…: state of the connect dialog and the folder browser helpers. */
import { create } from "zustand";
import type { RemoteEntry } from "@/platform/ipc";
export { remoteStageLabel as stageLabel } from "@/platform/remote";

/** `open`: the dialog in this page. `inWindow`: connecting for the Remote Development window. */
export const useConnectDialog = create<{ open: boolean; inWindow: boolean }>(() => ({ open: false, inWindow: false }));

export function openConnectDialog() {
  useConnectDialog.setState({ open: true });
}

export function closeConnectDialog() {
  useConnectDialog.setState({ open: false });
}

/** The Windows share of `distro` that the folder picker browses for a WSL project. */
export function wslSharePath(distro: string): string {
  return `\\\\wsl.localhost\\${distro}`;
}

/** The parent of absolute POSIX path `path` (`/` stays `/`). */
export function remoteParent(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i <= 0 ? "/" : trimmed.slice(0, i);
}

/** The folders of a listing, sorted by name (hidden ones last). */
export function browsableFolders(entries: readonly RemoteEntry[]): RemoteEntry[] {
  const hidden = (e: RemoteEntry) => e.name.startsWith(".");
  return entries
    .filter((e) => e.isDir)
    .sort((a, b) => Number(hidden(a)) - Number(hidden(b)) || a.name.localeCompare(b.name));
}

/** The directory a listing of `requested` stands for (`~` resolves on the server). */
export function listedDirectory(requested: string, entries: readonly RemoteEntry[]): string {
  if (requested.startsWith("/")) return requested.replace(/(.)\/+$/, "$1");
  const first = entries[0];
  return first ? remoteParent(first.path) : requested;
}

/**
 * `text` as the project directory being typed: the directory whose folders complete it, written
 * with its last separator, and the start of the name after that. A path that doesn't say from
 * where is relative to the home folder, as in Browse. `null`: nothing to complete.
 */
export function typedDirectory(text: string): { directory: string; name: string } | null {
  const path = text.trimStart();
  if (!path) return null;
  const windows = /^(?:[A-Za-z]:|\\\\)/.test(path);
  const cut = Math.max(path.lastIndexOf("/"), windows ? path.lastIndexOf("\\") : -1) + 1;
  // These name a directory without a separator after them.
  const whole = path === "~" || path.slice(cut) === "..";
  const directory = whole ? `${path}/` : path.slice(0, cut);
  const name = whole ? "" : path.slice(cut);
  // Nothing lists the servers of a network, or the shares of one.
  if (windows || path.startsWith("//"))
    return /^(?:[A-Za-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\])/.test(directory) ? { directory, name } : null;
  return { directory: /^(?:\/|~\/)/.test(directory) ? directory : `~/${directory}`, name };
}

/**
 * `path` without the separator that completing a directory leaves at its end. It stays after a
 * space, which would otherwise be trimmed from the name. `\` is part of a name on other hosts
 * than Windows.
 */
export function withoutTrailingSlash(path: string): string {
  const windows = /^(?:[A-Za-z]:|\\\\)/.test(path);
  return path.replace(windows ? /([^/\\\s:])[/\\]+$/ : /([^/\s:])\/+$/, "$1");
}
