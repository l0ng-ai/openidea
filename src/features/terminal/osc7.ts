/**
 * OSC 7 (`file://host/path`): the directory a shell reports at each prompt. A Windows
 * shell (Git Bash, PowerShell) reports `file://host/C:/dir`, whose URL path `/C:/dir` is
 * no Windows directory: the drive path is `C:/dir`.
 */
export function osc7Directory(data: string): string | null {
  let url: URL;
  try {
    url = new URL(data);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  return /^\/[A-Za-z]:(\/|$)/.test(path) ? path.slice(1) : path;
}
