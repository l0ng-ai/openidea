/**
 * Paths coming *into* the UI from a native API (`appDataDir()` from
 * `@tauri-apps/api/path`, the file dialogs) are native strings: `C:\a\b` on
 * Windows. Everything the UI stores and compares — what the backend returns
 * (`IpcPath` in `crates/ide-core/src/ipc_path.rs`), the editor's `ctx.path`, the
 * project tree — is `/`-separated on every OS, so such a path has to be
 * converted before it is used.
 */

const DRIVE = /^[A-Za-z]:\\/;
const NETWORK = /^\\\\/;

/**
 * `p` in the form the UI holds paths: `C:\a\b` and `\\?\C:\a\b` become
 * `C:/a/b`, `\\server\share` becomes `//server/share`. A path that already is
 * in that form — or one that is not a Windows path at all — is returned as is.
 */
export function ipcPath(p: string): string {
  let path = p;
  if (path.startsWith("\\\\?\\")) path = path.startsWith("\\\\?\\UNC\\") ? `\\\\${path.slice(8)}` : path.slice(4);
  return DRIVE.test(path) || NETWORK.test(path) ? path.replace(/\\/g, "/") : path;
}

/**
 * `p` (a path in the UI's `/`-separated form) as Windows writes it, for text the user pastes
 * elsewhere: `C:/a/b` becomes `C:\a\b`, `//server/share/x` becomes `\\server\share\x`. Any
 * other path (POSIX, remote) is returned as is.
 */
export function nativePath(p: string): string {
  const path = p.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "");
  return /^[A-Za-z]:\//.test(path) || /^\/\/[^/?.]/.test(path) ? path.replace(/\//g, "\\") : p;
}

const SHARE = /^[\\/]{2}/;
const SHARE_NAME = /^[\\/]{2}(?:\?[\\/]UNC[\\/])?([^\\/]+)[\\/]([^\\/]+)/i;

/** Recognizes POSIX roots, Windows drive roots and UNC paths on any host. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || SHARE.test(path);
}

/**
 * `server/share` of a path on a network share, in lower case; null for any other path. The
 * host hands out a share's paths as `//?/UNC/server/share/…`, the dialogs as `//server/share/…`.
 */
function shareOf(path: string): string | null {
  const m = SHARE_NAME.exec(path);
  // Any other device path (`//?/C:/…`, `//./…`) names no server to compare.
  return m && m[1] !== "?" && m[1] !== "." ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** The part of a path on a network share that names the share, as spelled there; empty for any other path. */
export function shareRoot(path: string): string {
  return shareOf(path) ? (SHARE_NAME.exec(path)?.[0] ?? "") : "";
}

/**
 * Whether `path` is on a network share that `base` is not on. Windows reads `//server/share`,
 * `\\server\share` and mixes of the two as a share, and opening one signs in to its server
 * with the user's credentials: a path that text someone else wrote leads to is followed to no
 * share but the one that text is on.
 */
export function onOtherShare(path: string, base: string): boolean {
  if (!SHARE.test(path)) return false;
  const share = shareOf(path);
  return share === null || share !== shareOf(base);
}

/**
 * `onOtherShare` for a path resolved against `base`, the folder or file of the text naming
 * it: also true when that text spells a share itself (`written`, decoded).
 */
export function opensOtherShare(path: string, written: string, base: string): boolean {
  return SHARE.test(written) || onOtherShare(path, base);
}

/** True when `path` equals `ancestor` or lies below it. */
/** The files `ide-vfs` browses as archives (`is_archive_file`); keep both lists in step. */
const ARCHIVE_FILE = /\.(jar|zip|war|ear|aar|srcjar|apk|egg|whl|nupkg|tar|tgz|tar\.gz)$/i;
const ARCHIVE_ROOT = /\.(jar|zip|war|ear|aar|srcjar|apk|egg|whl|nupkg|tar|tgz|tar\.gz)!$/i;
const ARCHIVE_ENTRY = /\.(jar|zip|war|ear|aar|srcjar|apk|egg|whl|nupkg|tar|tgz|tar\.gz)![/\\]/i;

/** Whether `path` is an archive root listing path (`<archive>!`). */
export const isArchiveRootPath = (path: string) => ARCHIVE_ROOT.test(path);

/** Whether `path` lies inside an archive (`<archive>!/…`). */
export const isArchiveEntryPath = (path: string) => ARCHIVE_ENTRY.test(path);

/** Whether `path` is an archive root (`<archive>!`) or entry (`<archive>!/…`). */
export const isArchivePath = (path: string) => isArchiveEntryPath(path) || isArchiveRootPath(path);

/** Whether `path` is an archive file browsed like a folder: not one nested in another archive. */
export const isArchiveFilePath = (path: string) => ARCHIVE_FILE.test(path) && !isArchiveEntryPath(path);

export function isSameOrInside(path: string, ancestor: string): boolean {
  path = ipcPath(path);
  ancestor = ipcPath(ancestor);
  return path === ancestor || path.startsWith(ancestor.endsWith("/") ? ancestor : ancestor + "/");
}

/**
 * `path => ancestors.some((a) => isSameOrInside(path, a))`, answered by looking up the path and each
 * of its parent folders in a set instead of comparing against every ancestor.
 */
export function insideAnyOf(ancestors: readonly string[]): (path: string) => boolean {
  if (!ancestors.length) return () => false;
  const same = new Set<string>();
  const below = new Set<string>();
  for (const a of ancestors) {
    const n = ipcPath(a);
    same.add(n);
    below.add(n.endsWith("/") ? n : `${n}/`);
  }
  return (path) => {
    const n = ipcPath(path);
    if (same.has(n)) return true;
    for (let i = n.indexOf("/"); i >= 0; i = n.indexOf("/", i + 1)) if (below.has(n.slice(0, i + 1))) return true;
    return false;
  };
}

const URI_FORBIDDEN = /[?#]/g;

/**
 * `path` (the UI's `/`-separated form) as an LSP document URI: `C:/a/b` becomes
 * `file:///C:/a/b`, `/a/b` becomes `file:///a/b`, `//server/share/x` becomes
 * `file://server/share/x`. Mirrors `ide_lsp::uri::path_to_uri_string`.
 */
export function pathToFileUri(path: string): string {
  const encode = (s: string) =>
    encodeURI(s).replace(URI_FORBIDDEN, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  if (path.startsWith("//")) return `file://${encode(path.slice(2))}`;
  if (path.startsWith("/")) return `file://${encode(path)}`;
  return `file:///${encode(path)}`;
}

/** The absolute path of a stored Git path, which is relative to its repository `root`. */
export function repositoryPath(root: string | null | undefined, path: string): string {
  if (!root) return path;
  const base = ipcPath(root).replace(/\/$/, "");
  // Backslashes are separators on Windows, but can be literal filename characters on POSIX.
  const relative = /^[A-Za-z]:\//.test(`${base}/`) || base.startsWith("//") ? path.replace(/\\/g, "/") : path;
  return `${base}/${relative}`;
}
