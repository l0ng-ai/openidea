/** Share Project on GitHub (IntelliJ's `GHShareProjectUtil`): names, validation and remote matching. */
import { tx } from "@/platform/i18n";

/** GitHub turns every run of other characters into `-`; the default name does the same with the folder name. */
export function defaultRepositoryName(folder: string): string {
  return folder.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

/** Why `name` can't be a new repository name, or null. */
export function repositoryNameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return tx("Enter a repository name");
  if (!/^[A-Za-z0-9._-]+$/.test(n)) return tx("Use letters, digits, '.', '-' and '_' only");
  if (n === "." || n === "..") return tx("This name is reserved");
  if (n.length > 100) return tx("The name is too long");
  return null;
}

/** Why `name` can't be the new remote's name, or null. */
export function remoteNameProblem(name: string, existing: readonly string[]): string | null {
  const n = name.trim();
  if (!n) return tx("Enter a remote name");
  if (/[\s~^:?*[\\]/.test(n) || n.startsWith("-")) return tx("Not a valid remote name");
  if (existing.includes(n)) return tx`Remote ${n} already exists`;
  return null;
}

/** The repository holding `dir`: the root among `roots` that is `dir` or the closest folder above it. */
export function containingRoot(dir: string, roots: readonly string[]): string | null {
  const trim = (p: string) => p.replace(/[\\/]+$/, "");
  const d = trim(dir);
  const holds = (r: string) => d === r || d.startsWith(`${r}/`) || d.startsWith(`${r}\\`);
  return roots.filter((r) => holds(trim(r))).sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Host of a Git remote URL (`https://h/o/r`, `ssh://git@h:22/o/r`, `git@h:o/r`), lower-cased; null for local paths. */
export function remoteHost(url: string): string | null {
  const u = url.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(u);
  if (scheme) return u.toLowerCase().startsWith("file:") ? null : scheme[1]!.toLowerCase();
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)/.exec(u);
  return scp ? scp[1]!.toLowerCase() : null;
}

/** `owner/name` of a GitHub remote URL. */
export function remotePath(url: string): string | null {
  const m = /[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1]! : null;
}

/** The first remote on `host` (the GitHub server gh is signed in to). */
export function githubRemote<R extends { name: string; url: string }>(remotes: readonly R[], host: string): R | null {
  const h = host.toLowerCase();
  // github.com remotes may use the ssh.github.com alias.
  return remotes.find((r) => [h, `ssh.${h}`].includes(remoteHost(r.url) ?? "")) ?? null;
}
