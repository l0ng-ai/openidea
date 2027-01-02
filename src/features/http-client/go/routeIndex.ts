/**
 * Go request-path index: the project's route sources scanned once, then kept up to date file
 * by file. The routes are put together from all of them, as a router's prefix often comes from
 * another file.
 */
import { invalidateNavigationProviders, onEditorEvent } from "@/editor/api";
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { insideAnyOf, ipcPath, isSameOrInside } from "@/platform/paths";
import { relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { fileChanges, type FileChange } from "../fileChanges";
import { mentionsGoRoutes, routesOf, type GoRoute } from "./routes";
import { parseGo, type GoFile } from "./source";
import { readRouteSources, routeFolder } from "../routeSources";

export const GO_ENDPOINTS = "http.go";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;

/** How long the scan parses before it lets the window respond. */
const SLICE_MS = 12;

interface Index {
  key: string;
  root: string;
  /** Null after clearing caches. Keep watching the root so a change refreshes open gutters. */
  files: Promise<Map<string, GoFile>> | null;
  routes: EndpointEntry[] | null;
  /** The files' paths, once scanned. */
  paths: (() => string[]) | null;
  /** The gutter's last answer, for the text it was asked with. */
  edited: { path: string; text: string; routes: EndpointEntry[] } | null;
  /** Changed files not looked at again yet, and the latest read in flight for each file. */
  pending: Map<string, FileChange>;
  reading: Map<string, Promise<void>>;
  /** Deleted or renamed folders, whose files the change may not name. */
  goneFolders: string[];
  /** New paths that may be folders, whose files the change may not name either. */
  newPaths: string[];
}

let cached: Index | null = null;
// A scan reads disk, whereas fsReadText includes changes committed to the document model.
const drafts = new Set<string>();

export function registerGoEndpointProvider(): () => void {
  reset();
  const unregister = registerEndpointProvider({ id: GO_ENDPOINTS, endpoints: goRouteIndex, releaseCaches });
  const offProject = useProject.subscribe((state, previous) => {
    const changed =
      state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted;
    if (changed || state.project?.workspace !== previous.project?.workspace) invalidateNavigationProviders();
    if (changed) {
      drafts.clear();
      reset();
    }
  });
  let refresh: ReturnType<typeof setTimeout> | undefined;
  const offEditor = onEditorEvent((e) => {
    if (e.type !== "docChanged" && e.type !== "docSaved" && e.type !== "docClosed") return;
    const path = ipcPath(e.path);
    const root = cached?.root ?? useProject.getState().project?.root;
    if (!root || sourcePath(root, path) === null) return;
    if (e.type === "docChanged") drafts.add(path);
    else if (!drafts.delete(path)) return;
    if (cached) invalidateNavigationProviders();
    if (cached?.files) {
      cached.pending.set(path, "read");
      cached.routes = null;
      cached.edited = null;
    }
    // Navigation sees the edit at once. Refresh open lists and gutters after a burst of typing.
    clearTimeout(refresh);
    refresh = setTimeout(() => endpointsChanged(), 300);
  });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const index = cached;
    if (!index) return;
    const changes = fileChanges(e, (path) => sourcePath(index.root, path) !== null);
    const created = new Set([...e.created, ...e.modified].map(ipcPath));
    const folders = e.removed.map(ipcPath).filter((path) => !/\.go$/i.test(path) && !created.has(path));
    const gone = folders.length && (!index.paths || index.paths().some(insideAnyOf(folders))) ? folders : [];
    const maybeFolders = e.created.map(ipcPath).filter((path) => mayBeFolder(index.root, path));
    // Looking at the topmost ones is enough.
    const inNewPath = insideAnyOf(maybeFolders);
    const added = maybeFolders.filter((path) => !inNewPath(path.slice(0, path.lastIndexOf("/"))));
    if (!changes.size && !gone.length && !added.length) return;
    invalidateNavigationProviders();
    for (const [path, change] of changes) if (change === "gone") drafts.delete(path);
    if (gone.length) {
      const removed = insideAnyOf(gone);
      for (const path of drafts) if (removed(path)) drafts.delete(path);
    }
    if (!index.files) {
      // There is no graph to update. A listener that still needs it can request a fresh scan.
      endpointsChanged();
      return;
    }
    // One by one: a call takes a limited number of arguments.
    for (const path of gone) index.goneFolders.push(path);
    for (const path of added) index.newPaths.push(path);
    for (const [path, change] of changes) index.pending.set(path, change);
    index.edited = null;
    if (index.pending.size > MAX_FILE_UPDATES) reset();
    else index.routes = null;
    endpointsChanged();
  });
  return () => {
    clearTimeout(refresh);
    drafts.clear();
    offEditor();
    offProject();
    unsubscribe();
    unregister();
    reset();
  };
}

function releaseCaches() {
  if (!cached) return;
  cached.files = null;
  cached.paths = null;
  cached.routes = null;
  cached.edited = null;
}

function reset() {
  cached = null;
}

export async function goRouteIndex(root: string): Promise<EndpointEntry[]> {
  const index = current(root);
  if (index.routes) return index.routes;
  const files = await settled(index);
  if (cached !== index) return projectOf(root)?.trusted ? goRouteIndex(root) : [];
  return projectRoutes(index, files);
}

function projectRoutes(index: Index, files: Map<string, GoFile>): EndpointEntry[] {
  // A clear during the scan must not pin the result again or restart the scan.
  const routes = index.routes ?? routesOf([...files.values()]).map(entry);
  if (index.files) index.routes = routes;
  return routes;
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export async function goEndpointsOf(root: string, path: string, text: string): Promise<EndpointEntry[]> {
  const source = ipcPath(path);
  const rel = mentionsGoRoutes(text) ? sourcePath(root, source) : null;
  if (rel === null) return [];
  const index = current(root);
  const indexed = await settled(index);
  if (cached !== index) return projectOf(root)?.trusted ? goEndpointsOf(root, path, text) : [];
  // Switching between unmodified tabs shouldn't parse each file and link the whole project again.
  if (indexed.get(source)?.source.text === text) {
    index.edited = null;
    return projectRoutes(index, indexed)
      .filter((r) => r.path === source)
      .map((r) => ({ ...r, path }));
  }
  const { edited } = index;
  if (edited?.path === path && edited.text === text) return edited.routes;
  const files = new Map(indexed);
  files.set(source, parseGo({ path: source, rel, text }));
  const routes = routesOf([...files.values()])
    .filter((r) => r.path === source)
    .map((r) => entry({ ...r, path }));
  if (index.files) index.edited = { path, text, routes };
  return routes;
}

/** The index's files, with the changed ones read again. */
async function settled(index: Index): Promise<Map<string, GoFile>> {
  // Called synchronously after current(), before a clear can release the scan.
  const files = await index.files!;
  if (index.files && !index.paths) index.paths = () => [...files.keys()];
  const { goneFolders, newPaths, pending, reading } = index;
  while (cached === index && (goneFolders.length || newPaths.length || pending.size || reading.size)) {
    const isGone = insideAnyOf(goneFolders.splice(0));
    for (const known of [files, reading]) for (const path of known.keys()) if (isGone(path)) known.delete(path);
    // oxlint-disable-next-line no-await-in-loop -- each round looks at the changes that arrived during the last one.
    const kinds = await Promise.all(
      newPaths.splice(0).map((path) => call(commands.fsEntryKind(path)).catch(() => null)),
    );
    if (cached !== index) break;
    if (kinds.includes("dir")) {
      reset();
      break;
    }
    for (const [path, change] of pending) readChangedSource(index, files, path, change);
    pending.clear();
    // Changes arriving during this read are picked up before publishing the routes.
    // oxlint-disable-next-line no-await-in-loop -- each round drains the latest reads before checking for more changes.
    await Promise.all(reading.values());
  }
  return files;
}

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key || !cached.files) {
    const index: Index = {
      key,
      root,
      files: null,
      paths: null,
      routes: null,
      edited: null,
      pending: new Map(),
      reading: new Map(),
      goneFolders: [],
      newPaths: [],
    };
    for (const path of drafts) if (sourcePath(root, path) !== null) index.pending.set(path, "read");
    index.files = scan(index).catch((error: unknown) => {
      if (cached === index && index.files) cached = null;
      throw error;
    });
    cached = index;
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** Reads the current version of one file; an earlier read must not overwrite it. */
function readChangedSource(index: Index, files: Map<string, GoFile>, path: string, change: FileChange) {
  const read = (change === "gone" ? Promise.resolve(null) : call(commands.fsReadText(path)))
    .catch(() => null)
    .then((text) => {
      if (index.reading.get(path) !== read) return;
      index.reading.delete(path);
      const rel = text !== null && mentionsGoRoutes(text) ? sourcePath(index.root, path) : null;
      if (text !== null && rel !== null) files.set(path, parseGo({ path, rel, text }));
      else files.delete(path);
    });
  index.reading.set(path, read);
}

/** The route source's path relative to the project folder that owns it. */
function sourcePath(root: string, path: string): string | null {
  if (!/\.go$|\/go\.mod$/i.test(path) || path.endsWith("_test.go")) return null;
  const project = projectOf(root);
  const folder = project ? routeFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const rel = relativePath(base, path);
  return /(?:^|\/)(?:vendor|node_modules|testdata)\//.test(rel) ? null : rel;
}

/** By its name: most new files have an extension. */
const mayBeFolder = (root: string, path: string) =>
  !/\/\.|\.[a-z]\w*$/i.test(path) && sourcePath(root, `${path}/x.go`) !== null;

async function scan(index: Index): Promise<Map<string, GoFile>> {
  const files = new Map<string, GoFile>();
  const sources = await readRouteSources("goRouteSources");
  if (cached !== index) return files;
  // A hidden WebKit window can delay each timer by seconds. Post a task instead so a
  // rescan after clearing caches still yields to input without waiting on those timers.
  const channel = typeof MessageChannel === "function" ? new MessageChannel() : null;
  try {
    let paused = performance.now();
    for (const source of sources) {
      const path = ipcPath(source.path);
      const rel = sourcePath(index.root, path);
      if (rel !== null) files.set(path, parseGo({ path, rel, text: source.text }));
      if (performance.now() - paused < SLICE_MS) continue;
      // oxlint-disable-next-line no-await-in-loop -- let the window respond between slices of a large project.
      await new Promise<void>((resolve) => {
        if (!channel) {
          setTimeout(resolve);
          return;
        }
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      });
      if (cached !== index) break;
      paused = performance.now();
    }
  } finally {
    channel?.port1.close();
    channel?.port2.close();
  }
  return files;
}

const entry = (r: GoRoute): EndpointEntry => ({
  method: r.method,
  url: r.url,
  matchUrl: r.matchUrl,
  declarationLength: r.declarationLength,
  framework: r.framework,
  controller: r.controller,
  methodName: r.handler,
  path: r.path,
  rel: r.rel,
  line: r.line,
  col: r.col,
});
