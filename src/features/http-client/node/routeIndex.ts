/**
 * Node.js (Express, Fastify, NestJS, Koa, Hono) request-path index: the project's route sources
 * scanned once, then kept up to date file by file as JS/TS files change. Mounted routers,
 * Fastify plugins, barrel re-exports and path constants can live in files that don't name a
 * framework themselves, so missing relative imports are read on demand.
 */
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { deletedDrafts, fileChanges, type FileChange } from "../fileChanges";
import {
  isRelativeImportTarget,
  mentionsNodeRoutes,
  missingRelativeModules,
  parseNode,
  resolveRelativeCandidates,
  routesOf,
  type NodeFile,
  type NodeRoute,
} from "./routes";
import { readRouteSources } from "../routeSources";

export const NODE_ENDPOINTS = "http.node";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;
const NODE_SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
/** How a file that names no framework declares a route: a call on a router it is given or imports. */
const ROUTE_CALL = /\.\s*(?:get|post|put|patch|delete|del|head|options|all|trace|on|route)\s*(?:<[^()]*>\s*)?\(/;
const SKIPPED_DIRS = /(?:^|\/)(?:node_modules|dist|build)\//;

interface Index {
  key: string;
  root: string;
  files: Promise<Map<string, NodeFile>>;
  routes: EndpointEntry[] | null;
  routesVersion: number;
  /** Changed files not looked at again yet, and the latest read in flight for each file. */
  pending: Map<string, FileChange>;
  reading: Map<string, Promise<void>>;
  /** Candidate relative-import paths already tried (found or not). */
  tried: Set<string>;
  /** Auxiliary files loaded via relative imports (e.g. constants, barrel re-exports, plain-JS Fastify plugins). */
  auxiliary: Set<string>;
  /** Per-path generation bumped on `fsChanged` so an older in-flight `fsReadTexts` batch never writes stale text. */
  pathGen: Map<string, number>;
  /** The `version` whose relative imports were all looked for; -1 once a file changed. */
  checked: number;
  /** Bumped only when `files` actually changes: keeps `routes` and `gutterMemo` warm across unrelated saves. */
  version: number;
}

let cached: Index | null = null;
/** The gutter's last answer: recomputed only when the text or an indexed route file changes. */
let gutterMemo: { index: Index; version: number; path: string; text: string; routes: EndpointEntry[] } | null = null;

export function registerNodeEndpointProvider(): () => void {
  reset();
  const unregister = registerEndpointProvider({ id: NODE_ENDPOINTS, endpoints: nodeRouteIndex });
  const offProject = useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted) reset();
  });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const index = cached;
    if (!index) return;
    const changes = fileChanges(e, (path) => sourcePath(index.root, path) !== null);
    if (!changes.size) return;
    for (const [path, change] of changes) {
      index.pending.set(path, change);
      index.tried.delete(path);
      index.pathGen.set(path, (index.pathGen.get(path) ?? 0) + 1);
    }
    index.checked = -1;
    if (index.pending.size > MAX_FILE_UPDATES) reset();
    endpointsChanged();
  });
  return () => {
    offProject();
    unsubscribe();
    unregister();
    reset();
  };
}

function reset() {
  cached = null;
  gutterMemo = null;
}

export async function nodeRouteIndex(root: string): Promise<EndpointEntry[]> {
  const project = projectOf(root);
  if (project && !project.trusted) return [];
  const index = current(root);
  if (index.routes && index.routesVersion === index.version && !index.pending.size && !index.reading.size) {
    return index.routes;
  }
  const files = await settled(index);
  if (cached !== index) return projectOf(root)?.trusted ? nodeRouteIndex(root) : [];
  if (index.pending.size || index.reading.size) return nodeRouteIndex(root);
  if (index.routes && index.routesVersion === index.version) return index.routes;
  index.routesVersion = index.version;
  return (index.routes = routesOf([...files.values()]).map(entry));
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export async function nodeEndpointsOf(root: string, path: string, text: string): Promise<EndpointEntry[]> {
  const project = projectOf(root);
  if (project && !project.trusted) return [];
  const normPath = ipcPath(path);
  const rel = sourcePath(root, normPath);
  // Most files can't declare one: reading the project's sources for them would cost far more than the answer.
  if (rel === null || !(mentionsNodeRoutes(text) || ROUTE_CALL.test(text))) return [];
  const index = current(root);
  const baseFiles = await settled(index);
  if (cached !== index) return projectOf(root)?.trusted ? nodeEndpointsOf(root, path, text) : [];
  if (index.pending.size || index.reading.size) return nodeEndpointsOf(root, path, text);
  if (!mentionsNodeRoutes(text) && !baseFiles.has(normPath) && !isRelativeImportTarget(baseFiles.values(), normPath)) {
    return [];
  }
  const memo = gutterMemo;
  if (memo && memo.index === index && memo.version === index.version && memo.path === path && memo.text === text)
    return memo.routes;
  const files = new Map(baseFiles);
  files.set(normPath, parseNode({ path: normPath, rel, text }));
  const routes = routesOf([...files.values()])
    .filter((r) => r.path === normPath)
    .map((r) => entry({ ...r, path }));
  gutterMemo = { index, version: index.version, path, text, routes };
  return routes;
}

/** The index's files, with changed files re-read and missing relative imports resolved in batches. */
async function settled(index: Index): Promise<Map<string, NodeFile>> {
  const files = await index.files;
  for (let pass = 0; cached === index && pass < 3; pass++) {
    while (cached === index && (index.pending.size || index.reading.size)) {
      for (const [path, change] of index.pending) readChangedSource(index, files, path, change);
      index.pending.clear();
      // oxlint-disable-next-line no-await-in-loop -- drains concurrent reads before checking for newly arrived edits.
      await Promise.all(index.reading.values());
    }
    if (cached !== index || index.checked === index.version) break;
    const queued = queueMissingModules(index, files);
    if (!queued) {
      index.checked = index.version;
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- waits for batched reads of referenced relative imports.
    await Promise.all(index.reading.values());
  }
  return files;
}

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    const files = scan(root).catch((error: unknown) => {
      if (cached?.files === files) cached = null;
      throw error;
    });
    cached = {
      key,
      root,
      files,
      routes: null,
      routesVersion: -1,
      pending: new Map(),
      reading: new Map(),
      tried: new Set(),
      auxiliary: new Set(),
      pathGen: new Map(),
      checked: -1,
      version: 0,
    };
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** Reads the current version of one changed file; an earlier read must not overwrite a newer one. */
function readChangedSource(index: Index, files: Map<string, NodeFile>, path: string, change: FileChange) {
  const gen = index.pathGen.get(path) ?? 0;
  const read = (change === "gone" ? Promise.resolve(null) : call(commands.fsReadText(path)))
    .catch(() => null)
    .then((text) => {
      if (index.reading.get(path) !== read) return;
      index.reading.delete(path);
      if ((index.pathGen.get(path) ?? 0) !== gen) return;
      const wasPresent = files.has(path);
      const isAux = index.auxiliary.has(path) || isRelativeImportTarget(files.values(), path);
      const keep = text !== null && (mentionsNodeRoutes(text) || isAux);
      const rel = keep ? sourcePath(index.root, path) : null;
      if (text !== null && rel !== null) {
        files.set(path, parseNode({ path, rel, text }));
        if (mentionsNodeRoutes(text)) index.auxiliary.delete(path);
        else index.auxiliary.add(path);
        index.version++;
      } else if (wasPresent) {
        files.delete(path);
        index.auxiliary.delete(path);
        index.version++;
      }
    });
  index.reading.set(path, read);
}

/**
 * Batches reads for relative modules referenced by indexed route files (constants, barrel
 * re-exports, plain-JS Fastify plugins) in a single `fsReadTexts` IPC call per pass.
 */
function queueMissingModules(index: Index, files: Map<string, NodeFile>): boolean {
  const wanted: string[] = [];
  const wantedSet = new Set<string>();
  for (const { file, specifier } of missingRelativeModules([...files.values()])) {
    const normPath = file.source.path.replaceAll("\\", "/");
    const normRel = file.source.rel.replaceAll("\\", "/");
    const base = normPath.slice(0, Math.max(0, normPath.length - normRel.length)).replace(/\/$/, "");
    for (const rel of resolveRelativeCandidates(file.source.rel, specifier)) {
      const candidate = ipcPath(`${base}/${rel}`);
      if (
        index.tried.has(candidate) ||
        files.has(candidate) ||
        index.reading.has(candidate) ||
        wantedSet.has(candidate)
      ) {
        continue;
      }
      if (sourcePath(index.root, candidate) === null) continue;
      index.tried.add(candidate);
      wantedSet.add(candidate);
      wanted.push(candidate);
    }
  }
  if (!wanted.length) return false;
  const genAtStart = new Map(wanted.map((p) => [p, index.pathGen.get(p) ?? 0]));
  const batchKey = `$batch:${wanted[0]}:${wanted.length}`;
  const read = Promise.all([call(commands.fsReadTexts(wanted)), deletedDrafts(wanted)])
    .catch((): [(string | null)[], Set<string>] => [[], new Set()])
    .then(([texts, deleted]) => {
      if (index.reading.get(batchKey) !== read) return;
      index.reading.delete(batchKey);
      let added = false;
      for (let i = 0; i < wanted.length; i++) {
        const path = wanted[i]!;
        // Discard stale batch results when `fsChanged` invalidated `path` while the batch was in flight.
        if ((index.pathGen.get(path) ?? 0) !== genAtStart.get(path) || !index.tried.has(path)) continue;
        const text = texts[i];
        if (text === null || text === undefined || deleted.has(path)) continue;
        if (files.has(path)) continue;
        const rel = sourcePath(index.root, path);
        if (rel === null) continue;
        index.auxiliary.add(path);
        files.set(path, parseNode({ path, rel, text }));
        added = true;
      }
      if (added) index.version++;
    });
  index.reading.set(batchKey, read);
  return true;
}

/** The source's path relative to the project folder that owns it; null outside the project or in packages/build outputs. */
function sourcePath(root: string, path: string): string | null {
  if (!NODE_SOURCE_EXT.test(path)) return null;
  const project = projectOf(root);
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const rel = relativePath(base, path);
  return SKIPPED_DIRS.test(rel) ? null : rel;
}

async function scan(root: string): Promise<Map<string, NodeFile>> {
  const files = new Map<string, NodeFile>();
  for (const source of await readRouteSources("nodeRouteSources")) {
    const path = ipcPath(source.path);
    const rel = sourcePath(root, path);
    if (rel !== null) files.set(path, parseNode({ path, rel, text: source.text }));
  }
  return files;
}

const entry = (r: NodeRoute): EndpointEntry => ({
  method: r.method,
  url: r.url,
  framework: r.framework,
  controller: r.controller,
  methodName: r.handler,
  path: r.path,
  rel: r.rel,
  line: r.line,
  col: r.col,
});
