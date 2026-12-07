const FILE_URL = "file://";

/**
 * OSC 7 (`file://host/path`): the directory a shell reports at each prompt. A Windows
 * shell (Git Bash, PowerShell) reports `file://host/C:/dir`, whose URL path `/C:/dir` is
 * no Windows directory: the drive path is `C:/dir`. Shells and tools that don't
 * percent-encode the path print `#`, `?` and `%` as they are, so everything after the host
 * is the path, and a `%` that starts no `%XX` escape is kept.
 */
export function osc7Directory(data: string): string | null {
  const url = data.trim();
  if (url.slice(0, FILE_URL.length).toLowerCase() !== FILE_URL) return null;
  const slash = url.indexOf("/", FILE_URL.length);
  if (slash < 0) return null;
  let path: string;
  try {
    path = url.slice(slash).replace(/(%[0-9A-Fa-f]{2})+/g, (escapes) => decodeURIComponent(escapes));
  } catch {
    return null;
  }
  return /^\/[A-Za-z]:(\/|$)/.test(path) ? path.slice(1) : path;
}
