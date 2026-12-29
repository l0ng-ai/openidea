/**
 * The Python version lower bound governing a Python file: each workspace member
 * has its own `pyproject.toml`, so annotations and t-strings follow the file's
 * member, not the workspace root. Reads `requires-python` and, when absent,
 * Poetry's `python` constraint in `[tool.poetry.dependencies]`. Reads are
 * cached per member root for 30 s and forgotten when the project changes.
 */
import { projectFolder, useProject } from "@/platform/project";
import { readFileLines } from "../../files";

const CACHE_MS = 30_000;
const VERSION = /(?:>=|~=|==|\^|~)\s*3\.(\d+)/;
const cache = new Map<string, { at: number; value: Promise<number> }>();

/** Forgets cached pyproject.toml reads (project change, tests). */
export function clearRequiresPythonCache(): void {
  cache.clear();
}

useProject.subscribe(() => clearRequiresPythonCache());

/** The lowest Python 3 minor version `requires-python` (or Poetry's `python`) allows, or 0 when unknown. */
export function requiredMinor(pyproject: readonly string[]): number {
  let requiresPython: string | undefined;
  let poetryPython: string | undefined;
  let table = "";
  for (const line of pyproject) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("[")) {
      table = trimmed.startsWith("[[") ? "" : (/^\[([^\]]+)\]/.exec(trimmed)?.[1] ?? "");
      continue;
    }
    if (requiresPython === undefined) {
      requiresPython = /^\s*requires-python\s*=\s*["']([^"']*)["']/.exec(line)?.[1];
    }
    if (table === "tool.poetry.dependencies" && poetryPython === undefined) {
      poetryPython = /^\s*python\s*=\s*["']([^"']*)["']/.exec(line)?.[1];
    }
  }
  const spec = requiresPython ?? poetryPython;
  const m = spec !== undefined ? VERSION.exec(spec) : null;
  return m ? Number(m[1]) : 0;
}

/** The workspace member root whose pyproject.toml governs `path`, or null when none does. */
function memberRoot(path: string | undefined): string | null {
  const project = useProject.getState().project;
  if (!project) return null;
  if (!path) return project.workspace ? null : project.root;
  return projectFolder(project, path)?.root ?? null;
}

/** The lowest Python 3 minor version the pyproject.toml of `path`'s workspace member allows, or 0 when unknown. */
export function requiresPythonMinor(path: string | undefined): Promise<number> {
  const root = memberRoot(path);
  if (!root) return Promise.resolve(0);
  const now = Date.now();
  const hit = cache.get(root);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  if (hit) cache.delete(root);
  if (cache.size > 512) {
    for (const [key, entry] of cache) if (now - entry.at >= CACHE_MS) cache.delete(key);
  }
  const value = readFileLines(`${root}/pyproject.toml`)
    .catch(() => null)
    .then((lines) => (lines ? requiredMinor(lines) : 0));
  cache.set(root, { at: now, value });
  return value;
}
