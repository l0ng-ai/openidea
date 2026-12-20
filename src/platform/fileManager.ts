import type { RemoteTarget } from "./ipc";
import { call, commands, isTauri } from "./ipc";
import { usePlatform } from "./platformInfo";
import { useRemote } from "./remote";
import { libraryArchiveRoot } from "./virtualDocs";
import { isWebMode } from "./webBridge";

function wslSharePath(path: string, target: RemoteTarget | null): string {
  if (target?.kind !== "wsl" || !path.startsWith("/")) return path;
  return `\\\\wsl.localhost\\${target.distro}${path.replaceAll("/", "\\")}`;
}

function windowTarget(): RemoteTarget | null {
  return useRemote.getState().session?.target ?? null;
}

/**
 * The real file or directory behind a library entry path shown under External
 * Libraries (`lib.jar!/p/C.class`, `C:\lib.jar!\p\C.class`, `classes!`, or a
 * `jdt:` / `jar:` URI). Those paths do not exist on disk: the OS can only
 * reveal the archive or class directory that contains the entry.
 */
export function archiveContainerPath(path: string): string | null {
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(path)?.[1]?.toLowerCase();
  if (scheme === "jar" || scheme === "jdt" || scheme === "file") {
    const root = libraryArchiveRoot(path);
    return root?.endsWith("!") ? root.slice(0, -1) : null;
  }
  // A drive letter (`C:`) is not a URI scheme; other schemes are left alone.
  if (scheme && scheme.length > 1) return null;
  const match = /^([^!]+)!(?:[\\/]|$)/.exec(path);
  return match?.[1] ?? null;
}

/**
 * A path in the form the local OS file manager's Shell APIs accept. Project
 * paths use `/` separators and may be Windows verbatim paths, but Explorer's
 * `ILCreateFromPathW` rejects `\\?\UNC\...`.
 */
/**
 * Archive extensions whose contents the IDE browses through virtual `<archive>!…` paths; mirrors
 * the backend's `ARCHIVE_EXTENSIONS`.
 */
const ARCHIVE_EXTENSIONS = /\.(?:jar|zip|war|ear|aar|srcjar)$/i;

/**
 * The disk path a virtual archive path stands for: `<archive>!` roots and `<archive>!/<entry>`
 * entries (the External Libraries jars) reveal as the archive file itself — the OS file manager
 * can only show real files. A `!` inside a real name stays. Mirrors `ide_vfs::split_archive_path`.
 */
export function archiveDiskPath(path: string): string {
  for (let i = path.indexOf("!"); i >= 0; i = path.indexOf("!", i + 1)) {
    const rest = path.slice(i + 1);
    if (rest.length > 0 && !rest.startsWith("/") && !rest.startsWith("\\")) continue;
    const archive = path.slice(0, i);
    if (ARCHIVE_EXTENSIONS.test(archive)) return archive;
  }
  return path;
}

export function fileManagerPath(path: string, os = usePlatform.getState().os, target = windowTarget()): string {
  path = archiveDiskPath(path);
  if (os !== "windows") return path;
  path = wslSharePath(path, target);
  if (/^\/\/\?\/unc\//i.test(path)) path = `\\\\${path.slice(8).replaceAll("/", "\\")}`;
  else if (path.startsWith("//?/")) path = path.slice(4);
  if (/^\\\\\?\\unc\\/i.test(path)) return `\\\\${path.slice(8)}`;
  if (path.startsWith("\\\\?\\")) return path.slice(4);
  if (path.startsWith("//")) return path.replaceAll("/", "\\");
  if (/^[A-Za-z]:\//.test(path)) return path.replaceAll("/", "\\");
  return path;
}

/** English source text; callers and the action registry translate it. */
export function fileManagerName(os = usePlatform.getState().os): string {
  return os === "macos" ? "Finder" : os === "windows" ? "Explorer" : "Files";
}

export function showInFileManagerLabel(os = usePlatform.getState().os): string {
  return os === "macos" ? "Show in Finder" : os === "windows" ? "Show in Explorer" : "Show in Files";
}

/** The project action has historically used "Reveal" on macOS. */
export function revealInFileManagerLabel(os = usePlatform.getState().os): string {
  return os === "macos" ? "Reveal in Finder" : showInFileManagerLabel(os);
}

/**
 * Whether this desktop's file manager can show paths of `target` (default: this window's; `null`: this
 * desktop's own). SSH and dev-container paths exist only on the server; WSL ones are reachable on
 * Windows through their `\\wsl.localhost` share.
 */
export function canRevealInFileManager(target = windowTarget(), os = usePlatform.getState().os): boolean {
  if (isWebMode()) return false;
  return target === null || (target.kind === "wsl" && os === "windows");
}

/**
 * Reveals files in Explorer, Finder or the Linux desktop's file manager. `target` says where the paths
 * live (default: this window's project host); `false` when this desktop cannot show them.
 */
export async function revealInFileManager(
  paths: string | readonly string[],
  target = windowTarget(),
): Promise<boolean> {
  if (!isTauri() || isWebMode() || !canRevealInFileManager(target)) return false;
  const list = (typeof paths === "string" ? [paths] : paths).map((path) =>
    fileManagerPath(archiveContainerPath(path) ?? path, undefined, target),
  );
  if (!list.length) return false;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(list.length === 1 ? list[0]! : [...list]);
  return true;
}

/**
 * Whether this desktop can launch files of `target` (default: this window's). Only this desktop's own
 * projects qualify: the backend refuses remote windows (SSH, dev container, WSL), whose files live on
 * their server.
 */
export function canOpenWithSystemApp(target = windowTarget()): boolean {
  return isTauri() && !isWebMode() && target === null;
}

/**
 * Launches `path` with its associated application. The backend checks that the window is trusted and
 * that the file lies inside its project. False when this desktop cannot, or the launch was refused.
 */
export async function openWithSystemApp(path: string, target = windowTarget()): Promise<boolean> {
  if (!canOpenWithSystemApp(target)) return false;
  try {
    await call(commands.fsOpenWithSystem(path));
    return true;
  } catch (e) {
    console.warn(`cannot open ${path} with its application`, e);
    return false;
  }
}
