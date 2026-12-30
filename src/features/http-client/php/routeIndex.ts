/**
 * Laravel / Symfony request-path index: the project's route sources scanned once, then kept
 * up to date file by file as PHP and YAML files change.
 */
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { fileChanges, type FileChange } from "../fileChanges";
import { mentionsRoutes, parsePhpRoutes, type PhpRoute } from "./routes";
import { readRouteSources } from "../routeSources";

export const PHP_ENDPOINTS = "http.php";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;

interface Index {
  key: string;
  root: string;
  /** The routes of each source, by its path. */
  files: Promise<Map<string, PhpRoute[]>>;
  routes: EndpointEntry[] | null;
  /** Changed files not looked at again yet, and the latest read in flight for each file. */
  pending: Map<string, FileChange>;
  reading: Map<string, Promise<void>>;
}

let cached: Index | null = null;
export function registerPhpEndpointProvider(): () => void {
  reset();
  const unregister = registerEndpointProvider({ id: PHP_ENDPOINTS, endpoints: phpRouteIndex });
  const offProject = useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted) reset();
  });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const index = cached;
    if (!index) return;
    const changes = fileChanges(e, (path) => sourcePath(index.root, path) !== null);
    if (!changes.size) return;
    for (const [path, change] of changes) index.pending.set(path, change);
    if (index.pending.size > MAX_FILE_UPDATES) reset();
    else index.routes = null;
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
}

export async function phpRouteIndex(root: string): Promise<EndpointEntry[]> {
  const index = current(root);
  if (index.routes) return index.routes;
  const files = await index.files;
  while (cached === index && (index.pending.size || index.reading.size)) {
    for (const [path, change] of index.pending) readChangedSource(index, files, path, change);
    index.pending.clear();
    // Changes arriving during this read are picked up before publishing the routes.
    // oxlint-disable-next-line no-await-in-loop -- each round drains the latest reads before checking for more changes.
    await Promise.all(index.reading.values());
  }
  if (cached !== index) return projectOf(root)?.trusted ? phpRouteIndex(root) : [];
  return (index.routes ??= [...files.values()].flat().map(entry));
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export function phpEndpointsOf(root: string, path: string, text: string): EndpointEntry[] {
  const rel = mentionsRoutes(text) ? sourcePath(root, ipcPath(path)) : null;
  return rel === null ? [] : parsePhpRoutes({ path, rel, text }).map(entry);
}

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    const files = scan(root).catch((error: unknown) => {
      if (cached?.files === files) cached = null;
      throw error;
    });
    cached = { key, root, files, routes: null, pending: new Map(), reading: new Map() };
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** Reads the current version of one file; an earlier read must not overwrite it. */
function readChangedSource(index: Index, files: Map<string, PhpRoute[]>, path: string, change: FileChange) {
  const read = (change === "gone" ? Promise.resolve(null) : call(commands.fsReadText(path)))
    .catch(() => null)
    .then((text) => {
      if (index.reading.get(path) !== read) return;
      index.reading.delete(path);
      const rel = text !== null && mentionsRoutes(text) ? sourcePath(index.root, path) : null;
      const routes = text !== null && rel !== null ? parsePhpRoutes({ path, rel, text }) : [];
      if (routes.length) files.set(path, routes);
      else files.delete(path);
    });
  index.reading.set(path, read);
}

/** The route source's path relative to the project folder that owns it. */
function sourcePath(root: string, path: string): string | null {
  if (!/\.(php|ya?ml)$/i.test(path)) return null;
  const project = projectOf(root);
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const rel = relativePath(base, path);
  return /(?:^|\/)(vendor|node_modules|var|storage)\//.test(rel) ? null : rel;
}

async function scan(root: string): Promise<Map<string, PhpRoute[]>> {
  const files = new Map<string, PhpRoute[]>();
  for (const source of await readRouteSources("phpRouteSources")) {
    const path = ipcPath(source.path);
    const rel = sourcePath(root, path);
    const routes = rel === null ? [] : parsePhpRoutes({ path, rel, text: source.text });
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
