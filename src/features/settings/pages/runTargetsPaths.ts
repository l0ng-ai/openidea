/** Parent of a remote path (`~/a` → `~`, `/a` → `/`); null at the top. */
export function parentPath(path: string): string | null {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  if (p === "/" || p === "~" || p === "") return null;
  const i = p.lastIndexOf("/");
  if (i < 0) return null;
  return i === 0 ? "/" : p.slice(0, i);
}

/** Settings typed as lists of words (`8000:8000 5678:5678`, `a.yaml; b.yaml`). */
export const splitList = (text: string): string[] =>
  text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** The files `docker compose` reads in a folder without `-f`, in its order of preference. */
export const DEFAULT_COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

/**
 * Service names of a Compose file: the keys right under the top-level `services:` mapping. A
 * line scan, not a YAML parser: enough for the block style Compose files are written in.
 */
export function composeServices(text: string): string[] {
  const names: string[] = [];
  let inServices = false;
  let indent = -1;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) {
      inServices = /^services\s*:\s*(#.*)?$/.test(line);
      indent = -1;
      continue;
    }
    if (!inServices) continue;
    if (indent < 0) indent = lead;
    if (lead !== indent) continue;
    const key = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s:#"'][^:#]*?))\s*:(?:\s|$)/.exec(line);
    const name = key?.[1] ?? key?.[2] ?? key?.[3];
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** `path` relative to `root` when it is inside it (`/` separators), else unchanged. */
export function relativeToRoot(path: string, root: string | null | undefined): string {
  if (!root) return path;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const [p, r] = [norm(path), norm(root)];
  return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : path;
}
