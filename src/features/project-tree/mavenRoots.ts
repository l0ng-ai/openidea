/** Project-view roots for Maven projects linked from outside the opened folder. */
import { ipcPath, isSameOrInside } from "@/platform/paths";

export interface MavenExternalRoot {
  id: string;
  label: string;
  path: string;
  detail: string;
}

const absolute = (path: string) => path.startsWith("/") || path.startsWith("//") || /^[A-Za-z]:\//.test(path);

/** `dir` against `projectRoot`, with `.` and `..` collapsed. Absolute paths stay absolute. */
export function resolveMavenDir(projectRoot: string, dir: string): string {
  const root = ipcPath(projectRoot).replace(/\/$/, "");
  const raw = ipcPath(dir);
  return lexical(absolute(raw) ? raw : `${root}/${raw}`);
}

function lexical(path: string): string {
  const unc = path.startsWith("//");
  const rooted = path.startsWith("/");
  const drive = /^[A-Za-z]:\//.test(path);
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      const top = parts[parts.length - 1];
      if (top && top !== ".." && !(drive && parts.length === 1)) parts.pop();
      else if (!rooted && !drive) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  if (unc) return `//${parts.join("/")}`;
  if (rooted) return `/${parts.join("/")}`;
  return parts.join("/");
}

/**
 * Maven projects and modules (`<module>../core</module>`) whose directory is outside
 * `projectRoot`. One nested in another such directory, or in a folder of `shown` that
 * already has a node of its own, is left to that directory's listing.
 */
export function mavenExternalRoots(
  projects: readonly { dir: string }[],
  projectRoot: string,
  shown: readonly string[] = [],
): MavenExternalRoot[] {
  const root = ipcPath(projectRoot).replace(/\/$/, "");
  const listed = [root, ...shown.map((path) => resolveMavenDir(root, path))];
  const outside = projects
    .map((project) => resolveMavenDir(root, project.dir))
    .filter((path) => path.length > 0 && !listed.some((folder) => isSameOrInside(path, folder)));
  const items = [...new Set(outside)];
  const top = items.filter((path) => !items.some((other) => other !== path && isSameOrInside(path, other)));
  top.sort((a, b) => a.localeCompare(b));
  return top.map((path) => ({
    id: `mavenExternal:${path}`,
    label: path.slice(path.lastIndexOf("/") + 1) || path,
    path,
    detail: path,
  }));
}
