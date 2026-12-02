/**
 * Laravel / Symfony request-path index: the project's route sources scanned once, then kept
 * up to date file by file as PHP and YAML files change.
 */
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { mentionsRoutes, parsePhpRoutes, type PhpRoute, type PhpSource } from "./routes";

export const PHP_ENDPOINTS = "http.php";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;

interface Index {
  key: string;
  /** The routes of each source, by its path. */
  files: Promise<Map<string, PhpRoute[]>>;
  routes: EndpointEntry[] | null;
  /** Counts the rounds of reading changed files again. */
  generation: number;
  /** The round that last started reading each file still being read: an older round's text is dropped. */
  reading: Map<string, number>;
}

let cached: Index | null = null;
/** Changed route sources not read again yet. */
let pending = new Set<string>();

/** Where a route can be declared; installed packages and generated files declare none of the project's. */
const isRouteSource = (path: string) =>
  /\.(php|ya?ml)$/i.test(path) && !/\/(vendor|node_modules|var|storage)\//.test(path);

export function registerPhpEndpointProvider(): () => void {
  reset();
  const unregister = registerEndpointProvider({ id: PHP_ENDPOINTS, endpoints: phpRouteIndex });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const changed = [...e.created, ...e.modified, ...e.removed].map((p) => ipcPath(String(p))).filter(isRouteSource);
    if (!changed.length) return;
    for (const path of changed) pending.add(path);
    if (pending.size > MAX_FILE_UPDATES) reset();
    else if (cached) cached.routes = null;
    endpointsChanged();
  });
  return () => {
    unsubscribe();
    unregister();
    reset();
  };
}

function reset() {
  cached = null;
  pending = new Set();
}

export async function phpRouteIndex(root: string): Promise<EndpointEntry[]> {
  const index = current(root);
  if (index.routes && !pending.size) return index.routes;
  const files = await updated(index, root);
  if (cached !== index) return phpRouteIndex(root);
  const routes = [...files.values()].flat().map(entry);
  // While a later round is still reading, its own answer is the one to keep.
  if (!index.reading.size) index.routes = routes;
  return routes;
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export function phpEndpointsOf(root: string, path: string, text: string): EndpointEntry[] {
  const source = mentionsRoutes(text) ? sourceAt(root, ipcPath(path), text) : null;
  return source ? parsePhpRoutes({ ...source, path }).map(entry) : [];
}

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    pending = new Set();
    const files = scan(root).catch((error: unknown) => {
      if (cached?.files === files) cached = null;
      throw error;
    });
    cached = { key, files, routes: null, generation: 0, reading: new Map() };
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** The index's files, with the changed ones read again. */
async function updated(index: Index, root: string): Promise<Map<string, PhpRoute[]>> {
  const files = await index.files;
  if (cached !== index || !pending.size) return files;
  const paths = [...pending];
  pending = new Set();
  // A file can change again while it is being read, and the reads can finish out of order.
  const generation = ++index.generation;
  for (const path of paths) index.reading.set(path, generation);
  const texts = await Promise.all(paths.map((path) => call(commands.fsReadText(path)).catch(() => null)));
  paths.forEach((path, i) => {
    if (index.reading.get(path) !== generation) return;
    index.reading.delete(path);
    const text = texts[i];
    const source = text !== null && text !== undefined && mentionsRoutes(text) ? sourceAt(root, path, text) : null;
    const routes = source ? parsePhpRoutes(source) : [];
    if (routes.length) files.set(path, routes);
    else files.delete(path);
  });
  return files;
}

/** `path` as a source of the project folder it belongs to; null outside the project. */
function sourceAt(root: string, path: string, text: string): PhpSource | null {
  if (!isRouteSource(path)) return null;
  const project = projectOf(root);
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  return isSameOrInside(path, base) ? { path, rel: relativePath(base, path), text } : null;
}

async function scan(root: string): Promise<Map<string, PhpRoute[]>> {
  const files = new Map<string, PhpRoute[]>();
  for (const source of await call(commands.phpRouteSources())) {
    const path = ipcPath(source.path);
    const found = sourceAt(root, path, source.text);
    const routes = found ? parsePhpRoutes(found) : [];
    if (routes.length) files.set(path, routes);
  }
  return files;
}

const entry = (r: PhpRoute): EndpointEntry => ({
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
