/**
 * "Add as Library…" (Project view context menu): adds a `.jar` file, multiple
 * `.jar` files, or a directory holding `.jar` / `.class` files (such as a
 * legacy Java web app's `WEB-INF/lib`) to `projectStructure.libraries`.
 */
import { create } from "zustand";
import { call, commands, isTauri } from "@/platform/ipc";
import {
  normalizeFolder,
  validateProjectStructure,
  type DependencyScopeValid,
  type ProjectLibraryValid,
} from "@/platform/languageSettings";
import { loadSettings, relativePath, useProject } from "@/platform/project";
import { isDirEntry, type ProjectNode } from "./model";
import { isSameOrInside, nameOf, parentOf } from "./paths";
import { useProjectTree } from "./store";

const JAR_EXT = /\.jar$/i;
const CLASS_EXT = /\.class$/i;
/** Conventional Java web library folder (`WEB-INF/lib` / `WEB-INF/libs`), offered even while empty. */
const WEB_INF_LIB = /(^|\/)WEB-INF\/libs?$/i;
const SKIP_SUBDIRS = new Set([".git", ".hg", ".svn", ".idea", ".openidea", "node_modules", "target", "build", "out"]);
const MAX_SUBDIRS_TO_PROBE = 16;
const PREPARE_TIMEOUT_MS = 200;

export interface AddLibraryRequest {
  /** Absolute paths selected in the Project view. */
  paths: string[];
  seq: number;
}

const useAddLibraryDialog = create<{ request: AddLibraryRequest | null }>(() => ({ request: null }));
let requestSeq = 0;

export function openAddAsLibraryDialog(nodes: readonly ProjectNode[]) {
  const paths = nodes.map((n) => n.path);
  if (!paths.length) return;
  useAddLibraryDialog.setState({ request: { paths, seq: ++requestSeq } });
}

export function closeAddAsLibraryDialog() {
  useAddLibraryDialog.setState({ request: null });
}

export function useAddLibraryRequest(): AddLibraryRequest | null {
  return useAddLibraryDialog((s) => s.request);
}

/** Test hook: the currently open Create Library dialog request. */
export function pendingAddLibraryDialog(): AddLibraryRequest | null {
  return useAddLibraryDialog.getState().request;
}

// ---------------------------------------------------------------------------
// Directory probing (cached for collapsed folders inspected before context menu)

const dirProbeCache = new Map<string, boolean>();

export function clearLibraryProbeCache(paths?: readonly string[]) {
  if (!paths) {
    dirProbeCache.clear();
    return;
  }
  for (const dir of [...dirProbeCache.keys()]) {
    if (paths.some((p) => p === dir || isSameOrInside(p, dir) || isSameOrInside(dir, p))) {
      dirProbeCache.delete(dir);
    }
  }
}

export function isJarPath(path: string): boolean {
  return JAR_EXT.test(path);
}

export function isWebInfLibPath(rel: string): boolean {
  return WEB_INF_LIB.test(normalizeFolder(rel));
}

function stripJarGlob(entry: string): { base: string; recursive: boolean } | null {
  for (const suffix of ["/**/*.jar", "\\**\\*.jar"]) {
    if (entry.endsWith(suffix)) return { base: entry.slice(0, -suffix.length), recursive: true };
  }
  for (const suffix of ["/*.jar", "\\*.jar"]) {
    if (entry.endsWith(suffix)) return { base: entry.slice(0, -suffix.length), recursive: false };
  }
  return null;
}

/** Normalizes a `ProjectLibrary.classes` entry to a project-relative `/` path when inside `root`. */
function normalizeEntry(entry: string, root: string): { path: string; glob: "none" | "shallow" | "recursive" } | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const glob = stripJarGlob(trimmed);
  const raw = glob ? glob.base : trimmed;
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = raw.replace(/\\/g, "/");
  let rel: string;
  if (slash === normRoot) {
    rel = "";
  } else if (slash.startsWith(`${normRoot}/`)) {
    rel = normalizeFolder(slash.slice(normRoot.length + 1));
  } else {
    rel = normalizeFolder(slash);
  }
  return { path: rel, glob: glob ? (glob.recursive ? "recursive" : "shallow") : "none" };
}

/**
 * Whether `absPath` is already covered by an entry in `libraries`.
 * A JAR directory entry covers itself and any `.jar` file inside it.
 */
export function isAlreadyInLibraries(
  absPath: string,
  isDir: boolean,
  root: string,
  libraries: readonly ProjectLibraryValid[],
): boolean {
  const target = normalizeFolder(relativePath(root, absPath));
  if (!target) return false;
  for (const lib of libraries) {
    for (const raw of lib.classes) {
      const entry = normalizeEntry(raw, root);
      if (!entry || !entry.path) continue;
      if (entry.path === target) return true;
      if (entry.glob === "recursive" && target.startsWith(`${entry.path}/`)) return true;
      if (entry.glob === "shallow" && !isDir && isJarPath(target) && parentOf(target) === entry.path) return true;
      if (entry.glob === "none" && !isDir && isJarPath(target) && !isJarPath(entry.path)) {
        if (target.startsWith(`${entry.path}/`)) return true;
      }
    }
  }
  return false;
}

/**
 * Whether `absPath` is directly registered as a directory entry in `projectStructure.libraries`
 * (for the `folder-library` icon in the Project tree and "Open Library Settings").
 */
export function isConfiguredLibraryDirectory(
  absPath: string,
  root: string,
  libraries: readonly ProjectLibraryValid[],
): boolean {
  const target = normalizeFolder(relativePath(root, absPath));
  if (!target) return false;
  for (const lib of libraries) {
    for (const raw of lib.classes) {
      const entry = normalizeEntry(raw, root);
      if (entry && entry.path === target) return true;
    }
  }
  return false;
}

function listingHasLibraryFiles(
  entries: readonly { name: string; kind: string; targetKind?: string | null }[],
): boolean {
  return entries.some((e) => {
    const kind = e.kind === "symlink" ? (e.targetKind ?? "file") : e.kind;
    return kind !== "dir" && (JAR_EXT.test(e.name) || CLASS_EXT.test(e.name));
  });
}

function isDirCandidateSync(node: ProjectNode, root: string): boolean {
  const rel = normalizeFolder(relativePath(root, node.path));
  if (isWebInfLibPath(rel)) return true;
  const cached = dirProbeCache.get(node.path);
  if (cached !== undefined) return cached;
  const listing = useProjectTree.getState().listings.get(node.path);
  if (listing && listingHasLibraryFiles(listing)) return true;
  return false;
}

async function probeDirectory(dir: string): Promise<boolean> {
  const cached = dirProbeCache.get(dir);
  if (cached !== undefined) return cached;
  const loaded = useProjectTree.getState().listings.get(dir);
  const entries = loaded
    ? loaded.map((e) => ({
        name: e.name,
        path: e.path,
        kind: isDirEntry(e) ? "dir" : "file",
        targetKind: null as string | null,
      }))
    : await call(commands.fsReadDir(dir)).catch(() => null);
  if (!entries) return false;
  if (listingHasLibraryFiles(entries)) {
    dirProbeCache.set(dir, true);
    return true;
  }
  // Only look one level deeper when the directory holds subdirectories and no regular files of
  // its own (e.g. `lib/spring/*.jar`), so parents like `WEB-INF/` (which holds `web.xml`) stay out.
  let hasRegularFile = false;
  const subdirs: string[] = [];
  for (const e of entries) {
    const kind = e.kind === "symlink" ? (e.targetKind ?? "file") : e.kind;
    if (kind === "dir") {
      if (!SKIP_SUBDIRS.has(e.name) && !e.name.startsWith(".")) subdirs.push(e.path);
    } else if (!e.name.startsWith(".")) {
      hasRegularFile = true;
    }
  }
  if (!hasRegularFile && subdirs.length > 0) {
    for (const sub of subdirs.slice(0, MAX_SUBDIRS_TO_PROBE)) {
      const subLoaded = useProjectTree.getState().listings.get(sub);
      const subEntries = subLoaded
        ? subLoaded.map((e) => ({
            name: e.name,
            kind: isDirEntry(e) ? "dir" : "file",
            targetKind: null as string | null,
          }))
        : // oxlint-disable-next-line no-await-in-loop -- bounded small directory probe before menu open
          await call(commands.fsReadDir(sub)).catch(() => null);
      if (
        subEntries &&
        subEntries.some((e) => {
          const kind = e.kind === "symlink" ? (e.targetKind ?? "file") : e.kind;
          return kind !== "dir" && JAR_EXT.test(e.name);
        })
      ) {
        dirProbeCache.set(dir, true);
        return true;
      }
    }
  }
  dirProbeCache.set(dir, false);
  return false;
}

/**
 * Inspects collapsed directory nodes in `nodes` before the Project view context menu opens so
 * "Add as Library…" appears on the first right-click of a folder holding `.jar` / `.class` files.
 */
export async function prepareLibraryTargets(nodes: readonly ProjectNode[]): Promise<void> {
  if (!isTauri() || !nodes.length) return;
  const root = useProject.getState().project?.root;
  if (!root) return;
  const eligible = nodes.every(
    (n) => !n.root && !n.placeholder && !n.group && !n.readOnly && isSameOrInside(n.path, root),
  );
  if (!eligible) return;
  const dirsToProbe = nodes
    .filter((n) => n.dir && !isWebInfLibPath(relativePath(root, n.path)) && !dirProbeCache.has(n.path))
    .filter((n) => {
      const listing = useProjectTree.getState().listings.get(n.path);
      return !(listing && listingHasLibraryFiles(listing));
    });
  if (!dirsToProbe.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(dirsToProbe.map((n) => probeDirectory(n.path))),
    new Promise<void>((r) => {
      timer = setTimeout(r, PREPARE_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Whether the Project view context menu should offer "Add as Library…" for `nodes`.
 * True when every node is an in-project `.jar` file or a library directory (e.g. `WEB-INF/lib`,
 * or a folder containing `.jar` / `.class` files) and at least one is not already a library.
 */
export function canAddAsLibrary(nodes: readonly ProjectNode[]): boolean {
  if (!nodes.length) return false;
  const { project, settings } = useProject.getState();
  if (!project) return false;
  const root = project.root;
  for (const n of nodes) {
    if (n.root || n.placeholder || n.group || n.readOnly) return false;
    if (!isSameOrInside(n.path, root)) return false;
    if (n.dir) {
      if (!isDirCandidateSync(n, root)) return false;
    } else if (!isJarPath(n.path)) {
      return false;
    }
  }
  const libraries = validateProjectStructure(settings?.projectStructure).libraries;
  return nodes.some((n) => !isAlreadyInLibraries(n.path, n.dir, root, libraries));
}

/** Whether a single node is already registered in `projectStructure.libraries`. */
export function isLibraryNode(node: ProjectNode): boolean {
  if (node.root || node.placeholder || node.group || node.readOnly) return false;
  const { project, settings } = useProject.getState();
  if (!project || !isSameOrInside(node.path, project.root)) return false;
  const libraries = validateProjectStructure(settings?.projectStructure).libraries;
  return isAlreadyInLibraries(node.path, node.dir, project.root, libraries);
}

/** Project-relative normalized class paths for `paths`, omitting entries already in `libraries`. */
export function libraryClassPaths(
  paths: readonly string[],
  root: string,
  libraries: readonly ProjectLibraryValid[] = [],
): string[] {
  const out: string[] = [];
  for (const p of paths) {
    const rel = normalizeFolder(relativePath(root, p));
    if (!rel || out.includes(rel)) continue;
    if (isAlreadyInLibraries(p, !isJarPath(p), root, libraries)) continue;
    out.push(rel);
  }
  return out;
}

/** Suggests a unique default library name for `paths`. */
export function suggestLibraryName(
  paths: readonly string[],
  root: string,
  existing: readonly ProjectLibraryValid[],
): string {
  const stem = (p: string) => nameOf(p).replace(JAR_EXT, "").trim();
  let base = "";
  if (paths.length === 1) {
    base = stem(paths[0]!);
  } else if (paths.length > 1) {
    const parents = new Set(paths.map((p) => parentOf(p)));
    const sharedParent = parents.size === 1 ? [...parents][0]! : null;
    if (sharedParent && sharedParent !== root && isSameOrInside(sharedParent, root)) {
      base = nameOf(sharedParent).trim();
    } else {
      base = stem(paths[0]!);
    }
  }
  if (!base) base = "Library";
  const taken = new Set(existing.map((l) => l.name.trim()));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

/** Appends a new library to `projectStructure.libraries` and reloads project settings. */
export async function addProjectLibrary(input: {
  name: string;
  paths: readonly string[];
  scope: DependencyScopeValid;
}): Promise<boolean> {
  const { project, settings } = useProject.getState();
  if (!project || !isTauri()) return false;
  const name = input.name.trim();
  if (!name) return false;
  const ps = validateProjectStructure(settings?.projectStructure);
  const classes = libraryClassPaths(input.paths, project.root, ps.libraries);
  const fallbackClasses =
    classes.length > 0
      ? classes
      : [...new Set(input.paths.map((p) => normalizeFolder(relativePath(project.root, p))).filter(Boolean))];
  if (!fallbackClasses.length) return false;
  const created: ProjectLibraryValid = {
    name,
    classes: fallbackClasses,
    sources: [],
    javadocs: [],
    scope: input.scope,
  };
  const next = [...ps.libraries, created];
  await call(commands.settingsSet("project", "projectStructure.libraries", JSON.stringify(next)));
  await loadSettings();
  return true;
}
