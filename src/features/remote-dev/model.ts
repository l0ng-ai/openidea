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

/** A typed remote path split into the directory to list and the folder-name prefix to match. */
export type DirectoryQuery = {
  /** The trimmed text this query came from. */
  typed: string;
  /** The directory to list on the host. */
  dir: string;
  /** The partial name of the folder being typed inside `dir`. */
  prefix: string;
  /** Text before the completed name; empty for a bare relative name. */
  base: string;
};

/** Splits `typed` into the remote directory to list and the folder-name prefix. */
export function directoryQuery(typed: string): DirectoryQuery | null {
  const value = typed.trim();
  if (!value) return null;
  const slash = value.lastIndexOf("/");
  if (slash < 0) {
    if (value === "~" || value === "." || value === "..") return { typed: value, dir: value, prefix: "", base: value };
    return { typed: value, dir: ".", prefix: value, base: "" };
  }
  const base = slash === 0 ? "/" : value.slice(0, slash);
  return { typed: value, dir: base, prefix: value.slice(slash + 1), base };
}

/** Folders of `entries` whose name starts with `prefix` (hidden folders only when the prefix is hidden). */
export function matchingDirectories(entries: readonly RemoteEntry[], prefix: string): RemoteEntry[] {
  const lower = prefix.toLowerCase();
  const showHidden = prefix.startsWith(".");
  return browsableFolders(entries).filter(
    (entry) => (showHidden || !entry.name.startsWith(".")) && entry.name.toLowerCase().startsWith(lower),
  );
}

/** The path that completes `query` with folder `name`, keeping the typed prefix style. */
export function completeDirectoryPath(query: DirectoryQuery, name: string): string {
  if (!query.base) return name;
  return query.base === "/" ? `/${name}` : `${query.base}/${name}`;
}
