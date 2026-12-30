/**
 * The project's Micronaut routes: its sources come from the Java / Kotlin scan shared with Spring,
 * then follow the changed files. Spring's index says when to start over (`onJavaRouteInvalidated`).
 */
import { onEditorEvent } from "@/editor/api";
import { onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import {
  foldersOf,
  isScannable,
  normal,
  projectOf,
  reread,
  snapshotConstants,
  sourceAt,
  type Change,
} from "../jaxrs/routeIndex";
import { indexKey } from "../indexKey";
import type { JaxrsSource } from "../jaxrs/routes";
import { constantPool, type ConstantPool } from "../spring/constants";
import type { Controller } from "../spring/endpoints";
import { isRouteSource, onJavaRouteInvalidated, scanJavaRouteSources } from "../spring/routeIndex";
import { parseSource } from "../spring/source";
import { mayHaveMicronautControllers, micronautControllersIn, micronautRoutes } from "./routes";

export { mayHaveMicronautControllers };

interface Snapshot {
  sources: Map<string, JaxrsSource>;
  /** The constants the routes were worked out with. */
  pool: ConstantPool;
  routes: EndpointEntry[];
}

interface Index {
  key: string;
  root: string;
  sources: Promise<Map<string, JaxrsSource>>;
  settled: Promise<Snapshot> | null;
  /** The last settled state, for the editor's synchronous lookups. */
  snapshot: Snapshot | null;
  /** Folders holding indexed sources; null until the first scan is done. */
  folders: Set<string> | null;
}

let cached: Index | null = null;
let pending = new Map<string, Change>();
let editorMemo: { snapshot: Snapshot | null; path: string; text: string; controllers: Controller[] } | null = null;

/** Forgets the open editor's controllers, once constants they use are loaded. */
export function invalidateMicronautEditorMemo(): void {
  editorMemo = null;
}

export function clearMicronautRouteIndex(): void {
  cached = null;
  pending = new Map();
  editorMemo = null;
}

const declaresMicronaut = (path: string, text: string) => mayHaveMicronautControllers(text) && isScannable(path, text);

export function registerMicronautEndpointProvider(): () => void {
  clearMicronautRouteIndex();
  const disposers = [
    registerEndpointProvider({ id: "http.micronaut", endpoints: micronautRouteIndex }),
    onJavaRouteInvalidated((change) => {
      if (change === "sources") clearMicronautRouteIndex();
      else if (cached) cached.settled = null;
      editorMemo = null;
    }),
    onIdeEvent("fsChanged", (e) => {
      const read = [...e.created, ...e.modified].map(normal);
      const present = new Set(read);
      const folders = cached?.folders;
      const changes: (readonly [string, Change])[] = read.filter(isRouteSource).map((p) => [p, "read"]);
      for (const p of e.removed.map(normal)) {
        if (present.has(p)) continue;
        if (isRouteSource(p)) changes.push([p, "gone"]);
        // A deleted folder may come without the files that were in it.
        else if (!folders || folders.has(p)) changes.push([p, "gone under"]);
      }
      sourcesChanged(changes);
    }),
    onEditorEvent((e) => {
      if ((e.type === "docSaved" || e.type === "docClosed") && e.path && isRouteSource(e.path))
        sourcesChanged([[normal(e.path), "read"]]);
    }),
  ];
  return () => {
    for (const dispose of disposers.reverse()) dispose();
    clearMicronautRouteIndex();
  };
}

function sourcesChanged(changes: (readonly [string, Change])[]): void {
  // Without an index the next query scans the project anyway.
  if (!changes.length || !cached) return;
  for (const [path, change] of changes) pending.set(path, change);
  cached.settled = null;
  endpointsChanged();
}

async function scan(root: string, project: ProjectInfo | null, key: string): Promise<Map<string, JaxrsSource>> {
  const sources = new Map<string, JaxrsSource>();
  for (const { path: raw, text } of await scanJavaRouteSources(key)) {
    const path = ipcPath(raw);
    const source = declaresMicronaut(path, text) ? sourceAt(root, project, path, text) : null;
    if (source) sources.set(path, source);
  }
  return sources;
}

function settle(root: string): Promise<Snapshot> {
  const project = projectOf(root);
  const key = indexKey(root, project);
  if (cached?.key !== key) {
    clearMicronautRouteIndex();
    cached = { key, root, sources: scan(root, project, key), settled: null, snapshot: null, folders: null };
  }
  const entry = cached!;
  if (entry.settled) return entry.settled;
  const changes = pending;
  pending = new Map();
  const step = entry.sources.then(async (previous) => {
    const sources = changes.size ? await reread(previous, changes, root, project, declaresMicronaut) : previous;
    entry.folders = foldersOf(sources.keys());
    const pool = constantPool();
    await pool.loadAll([...sources.values()].map((s) => s.file));
    const routes = micronautRoutes([...sources.values()], (file) => pool.resolverFor(file));
    entry.snapshot = { sources, pool, routes };
    return entry.snapshot;
  });
  entry.sources = step.then(({ sources }) => sources);
  // The failure reaches callers through `settled`.
  entry.sources.catch(() => undefined);
  entry.settled = step.catch((error: unknown) => {
    if (cached === entry) cached = null;
    throw error;
  });
  return entry.settled;
}

async function micronautRouteIndex(root: string | null): Promise<EndpointEntry[]> {
  return root ? (await settle(root)).routes : [];
}

/** Controllers of the open editor at `path`, its unsaved `text` in place of the indexed one. */
function controllersWith(snapshot: Snapshot | null, root: string | null, path: string, text: string): Controller[] {
  if (editorMemo?.snapshot === snapshot && editorMemo.path === path && editorMemo.text === text)
    return editorMemo.controllers;
  const at = ipcPath(path);
  const own = (root && sourceAt(root, projectOf(root), at, text)) || {
    path: at,
    rel: at,
    module: "",
    isTest: false,
    text,
    file: parseSource(text),
  };
  const sources = new Map(snapshot?.sources).set(at, own);
  const controllers = micronautControllersIn(
    at,
    [...sources.values()],
    snapshotConstants(snapshot?.pool ?? constantPool()),
  );
  editorMemo = { snapshot, path, text, controllers };
  return controllers;
}

/** What is known now: with the inherited mappings once the project was scanned. */
export function micronautControllersSync(root: string | null, path: string, text: string): Controller[] {
  if (!mayHaveMicronautControllers(text)) return [];
  return controllersWith(root && cached?.root === root ? cached.snapshot : null, root, path, text);
}

export async function micronautControllersForEditor(
  root: string | null,
  path: string,
  text: string,
): Promise<Controller[]> {
  if (!mayHaveMicronautControllers(text)) return [];
  return controllersWith(root ? await settle(root) : null, root, path, text);
}
