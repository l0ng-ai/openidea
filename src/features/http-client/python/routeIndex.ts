/**
 * Flask / FastAPI / Django request-path index: the project's sources scanned once, then kept up to date
 * file by file as `.py` files change.
 */
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { deletedDrafts, fileChanges, type FileChange } from "../fileChanges";
import { mayOwnDjangoRoute } from "./django";
import { MAX_HOPS, missingModules, parsePython, routesOf, type PythonFile, type PythonRoute } from "./routes";
import { readRouteSources } from "../routeSources";

export const PYTHON_ENDPOINTS = "http.python";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;

interface Index {
  key: string;
  files: Promise<Map<string, PythonFile>>;
  /** Includes the extra modules that supply route prefixes, even during the first read. */
  updated?: Promise<Map<string, PythonFile>>;
  routes: EndpointEntry[] | null;
  /** The parsed routes (with Flask endpoints and handler positions), derived from `files`. */
  parsed: PythonRoute[] | null;
  /** Paths tried for a module that a prefix names a value from or a router is imported through, found or not. */
  tried: Set<string>;
}

let cached: Index | null = null;
/** Changed `.py` files not looked at again yet. */
let pending = new Map<string, FileChange>();

export function registerPythonEndpointProvider(): () => void {
  reset();
  const unregister = registerEndpointProvider({ id: PYTHON_ENDPOINTS, endpoints: pythonRouteIndex });
  const offProject = useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted) reset();
  });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const changes = fileChanges(e, (p) => p.endsWith(".py"));
    if (!changes.size) return;
    for (const [path, change] of changes) pending.set(path, change);
    if (pending.size > MAX_FILE_UPDATES) reset();
    else if (cached) {
      cached.routes = null;
      cached.parsed = null;
    }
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
  pending = new Map();
}

export async function pythonRouteIndex(root: string): Promise<EndpointEntry[]> {
  const routes = await parsedRoutes(root);
  const index = cached;
  if (!index || index.parsed !== routes) return routes.map(entry);
  return (index.routes ??= routes.map(entry));
}

/** The project's parsed Flask, FastAPI and Django routes (Flask routes carry their endpoint and handler position). */
export async function pythonProjectRoutes(root: string): Promise<PythonRoute[]> {
  return parsedRoutes(root);
}

async function parsedRoutes(root: string): Promise<PythonRoute[]> {
  const index = current(root);
  if (index.parsed && !pending.size) return index.parsed;
  const read = updated(index, root);
  const files = await read;
  if (cached !== index) return projectOf(root)?.trusted ? parsedRoutes(root) : [];
  if (pending.size || read !== index.updated) return parsedRoutes(root);
  return (index.parsed ??= routesOf([...files.values()]));
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export async function pythonEndpointsOf(root: string, path: string, text: string): Promise<EndpointEntry[]> {
  // Most files can't declare one: reading the project's sources for them would cost far more than the answer.
  if (!mayDeclareRoutes(text)) return [];
  const source = sourceAt(root, ipcPath(path), text);
  if (!source) return [];
  const draft = parsePython(source);
  if (!ownsRoutes(draft)) return [];
  const files = new Map(await updated(current(root), root));
  files.set(source.path, draft);
  return routesOf([...files.values()], source.path).map((r) => entry({ ...r, path }));
}

/** Whether the parsed draft can have routes attributed to it (Flask/FastAPI decorators, Django/DRF). */
const ownsRoutes = (draft: PythonFile) =>
  draft.decorators.length > 0 || draft.registrations.length > 0 || mayOwnDjangoRoute(draft);

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    pending = new Map();
    const files = scan(root).catch((error: unknown) => {
      if (cached?.files === files) cached = null;
      throw error;
    });
    cached = { key, files, routes: null, parsed: null, tried: new Set() };
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** The index's files, with the changed ones read again and the modules `missingModules` names added. */
function updated(index: Index, root: string): Promise<Map<string, PythonFile>> {
  if (index.updated && !pending.size) return index.updated;
  const changes = pending;
  pending = new Map();
  return (index.updated = update(index, root, changes));
}

async function update(index: Index, root: string, changes: Map<string, FileChange>): Promise<Map<string, PythonFile>> {
  const files = await (index.updated ?? index.files);
  if (cached !== index) return files;
  if (changes.size) {
    index.routes = null;
    index.parsed = null;
    for (const path of changes.keys()) index.tried.delete(path);
    const texts = await Promise.all([...changes].map(([path, change]) => (change === "gone" ? null : readText(path))));
    [...changes.keys()].forEach((path, i) => {
      const text = texts[i];
      const source = text !== null && text !== undefined && mentionsFramework(text) ? sourceAt(root, path, text) : null;
      if (source) files.set(path, parsePython(source));
      else files.delete(path);
    });
  }
  await addNamedModules(index, files, root);
  return files;
}

const readText = (path: string) => call(commands.fsReadText(path)).catch(() => null);

/**
 * Reads the modules a prefix names a value from (a settings module) or a router is imported through
 * (a package's `__init__.py`), from the folders above the file that imports them: `app.core.config`
 * next to `app/main.py` is `app/core/config.py` there.
 */
async function addNamedModules(
  index: Index,
  files: Map<string, PythonFile>,
  root: string,
  hops = MAX_HOPS,
): Promise<void> {
  const wanted = missingModules([...files.values()]).flatMap(({ file, module }) => {
    const tail = module.replace(/\./g, "/");
    // The file's folder and each one above it, up to its project folder.
    const base = file.source.path.slice(0, file.source.path.length - file.source.rel.length).replace(/\/$/, "");
    const parts = file.source.rel.split("/").slice(0, -1);
    const dirs = parts.map((_, i) => [base, ...parts.slice(0, parts.length - i)].join("/")).concat(base);
    return dirs.flatMap((dir) => [`${dir}/${tail}.py`, `${dir}/${tail}/__init__.py`]);
  });
  const paths = [...new Set(wanted)].filter((path) => !index.tried.has(path) && !files.has(path));
  if (!paths.length) return;
  for (const path of paths) index.tried.add(path);
  const [texts, deleted] = await Promise.all([Promise.all(paths.map(readText)), deletedDrafts(paths)]);
  paths.forEach((path, i) => {
    const source = texts[i] && !deleted.has(path) ? sourceAt(root, path, texts[i]!) : null;
    if (source) files.set(path, parsePython(source));
  });
  // A module read now may name a value from one more (a settings module importing its defaults),
  // or import the router from one more.
  if (hops > 1) await addNamedModules(index, files, root, hops - 1);
}

/** The backend's filter: any other source declares no route. */
const FRAMEWORK = /flask|fastapi|rest_framework|ViewSet|\.register|urlpatterns|django\.(?:conf\.)?urls|ROOT_URLCONF/;
const mentionsFramework = (text: string) => FRAMEWORK.test(text);

/**
 * How a file that names no framework still declares a route: on an app or router it imports from
 * another module, or as an action of a view set whose base class it imports.
 */
const ROUTE_ON_IMPORTED =
  /@[ \t]*[\w.]+\.(?:route|api_route|get|post|put|patch|delete|head|options|trace)[ \t]*\(|\.add_url_rule[ \t]*\(|@(?:\w+\.)?action\b|\bdef[ \t]+(?:list|create|retrieve|update|partial_update|destroy)[ \t]*\(/;
const mayDeclareRoutes = (text: string) => mentionsFramework(text) || ROUTE_ON_IMPORTED.test(text);

/** `path` as a source of the project folder it belongs to; null outside the project or in installed packages. */
function sourceAt(root: string, path: string, text: string) {
  if (path.includes("/site-packages/")) return null;
  const project = projectOf(root);
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  return isSameOrInside(path, base) ? { path, rel: relativePath(base, path), text } : null;
}

async function scan(root: string): Promise<Map<string, PythonFile>> {
  const files = new Map<string, PythonFile>();
  for (const source of await readRouteSources("pythonRouteSources")) {
    const path = ipcPath(source.path);
    const found = sourceAt(root, path, source.text);
    if (found) files.set(path, parsePython(found));
  }
  return files;
}

const entry = (r: PythonRoute): EndpointEntry => ({
  method: r.method,
  url: r.url,
  framework: r.framework,
  controller: r.module,
  methodName: r.handler,
  path: r.path,
  rel: r.rel,
  line: r.line,
  col: r.col,
});
