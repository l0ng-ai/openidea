/**
 * Spring request-path index: the project's mapping sources scanned and parsed once, then kept up
 * to date file by file as Java / Kotlin files change.
 */
import { call, commands, onIdeEvent, type ProjectInfo, type RouteSource } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import {
  endpointsChanged,
  onBuildSynced,
  registerEndpointProvider,
  type EndpointEntry,
} from "@/workbench/contributions";
import { constantPool, resetConstantPool } from "./constants";
import { controllersOf, mappedInterfaces } from "./endpoints";
import {
  controllerMethods,
  feignMethods,
  inheritedMethods,
  interfacesIn,
  MAX_NAVIGATION_SOURCE,
  type HttpShape,
  type InterfacesNamed,
  type MappingInterface,
} from "./feign";
import { parseSource, type SourceFile } from "./source";
import { readRouteSources } from "../routeSources";

interface ControllerTarget extends HttpShape {
  path: string;
}
interface ClientSource extends ControllerTarget {
  service: string | null;
}
/** Controllers whose mappings are declared on the interfaces they implement. */
export interface InheritedIndex {
  controllers: ControllerTarget[];
  named: InterfacesNamed;
  sources: ReadonlyMap<string, { text: string; file: SourceFile | null }>;
}
interface RouteIndex {
  routes: EndpointEntry[];
  controllers: ControllerTarget[];
  clients: ClientSource[];
  inherited: InheritedIndex;
}

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;
/** The backend's filter for a changed file read again (`ops/routes.rs`). */
const MAPPINGS = ["RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping"];
const OWNERS = ["Controller", "FeignClient", "interface"];
const MAX_FILE_BYTES = 4 << 20;

interface Source {
  path: string;
  base: string;
  text: string;
  clients: ClientSource[];
  /** Controllers and the interfaces whose mappings they implement; null for other sources. */
  file: SourceFile | null;
  /** Offsets where its lines start, once a route needs one. */
  lines?: number[];
}

interface Index {
  key: string;
  /**
   * Each update reads its files and works the routes out before the next one starts, so a later
   * read never lands first and no result is taken while constants are still loading.
   */
  sources: Promise<Map<string, Source>>;
  result: Promise<RouteIndex> | null;
  /**
   * The folders holding indexed files, as of the last update; null until the first scan is done,
   * when any deleted path may be one.
   */
  folders: { plain: Set<string>; dotted: Set<string> } | null;
}

let cached: Index | null = null;
/**
 * Changes not looked at again yet: a file to read, one deleted (an editor may still hold its
 * text), or a deleted folder whose indexed files are gone.
 */
type Change = "read" | "gone" | "gone under";
let pending = new Map<string, Change>();
/** A generated source was added or deleted: the next change rescans, as every change did before. */
let generatedMoved = false;

export function registerSpringEndpointProvider(): () => void {
  clearRouteIndex();
  const unregister = registerEndpointProvider({ id: "http.spring", endpoints: routeIndex });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    // Files may stop or start counting as the project's.
    if (e.ignoreRules?.length) {
      clearRouteIndex(e);
      endpointsChanged();
      return;
    }
    const created = [...e.created, ...e.modified];
    const read = created.filter(isRouteSource).map(normal);
    const kept = new Set(read);
    const gone: string[] = [];
    // A deleted or renamed folder may come without the files that were in it.
    const dirs: string[] = [];
    for (const p of e.removed) {
      const kind = pathKind(p);
      if (kind === "source") {
        if (!kept.has(normal(p))) gone.push(normal(p));
      } else if (mayBeIndexedFolder(p, kind === "dotted")) dirs.push(normal(p));
    }
    const recreated = dirs.length ? new Set(created.map(normal)) : null;
    sourcesChanged(
      [
        ...read.map((p) => [p, "read"] as const),
        ...gone.map((p) => [p, "gone"] as const),
        ...dirs.filter((p) => !recreated?.has(p)).map((p) => [p, "gone under"] as const),
      ],
      e,
    );
  });
  // Generated sources (an OpenAPI `…Api` under `target/`) are added and deleted outside `fsChanged`.
  const excluded = onIdeEvent("excludedDirsChanged", (e) => {
    if (e.dirs.some((p) => isGenerated(`${ipcPath(p)}/`))) generatedMoved = true;
  });
  // One import can report roots, sync completion and a classpath change. Invalidate
  // immediately for direct lookups, but let the window refresh once for a burst.
  let refresh: ReturnType<typeof setTimeout> | undefined;
  function dependenciesChanged(rootsChanged = false) {
    if (rootsChanged) clearRouteIndex();
    else {
      if (cached) cached.result = null;
      resetConstantPool();
      for (const listener of invalidators) listener("dependencies");
    }
    clearTimeout(refresh);
    refresh = setTimeout(endpointsChanged, 100);
  }
  const synced = onBuildSynced((_, ok) => {
    if (ok) dependenciesChanged();
  });
  const classpath = onIdeEvent("lspRefresh", (e) => {
    if (e.kind === "javaClasspath") dependenciesChanged();
  });
  const roots = onIdeEvent("projectRootsChanged", (e) => {
    const project = useProject.getState().project;
    if (!project || project.root === e.root) dependenciesChanged(true);
  });
  return () => {
    clearTimeout(refresh);
    roots();
    classpath();
    synced();
    unsubscribe();
    excluded();
    unregister();
    clearRouteIndex();
  };
}

/** Whether `path` is a source a mapping can live in (a Java or Kotlin file). */
export function isRouteSource(path: string): boolean {
  return /\.(java|kt|kts)$/i.test(path);
}

/** Inside the generated-source folders the scan reads (`SPRING.generated` in `ops/routes.rs`). */
function isGenerated(path: string): boolean {
  const parts = path.split("/");
  return parts.some(
    (p, i) =>
      (p === "target" && parts[i + 1] === "generated-sources") || (p === "build" && parts[i + 1] === "generated"),
  );
}

/** `ipcPath`, which leaves a POSIX path (`/` then not another `/`) as it is. */
const normal = (p: string) => (p.charCodeAt(0) === 47 && p.charCodeAt(1) !== 47 ? p : ipcPath(p));

function foldersOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths)
    for (let i = path.lastIndexOf("/"); i > 0 && !out.has(path.slice(0, i)); i = path.lastIndexOf("/", i - 1))
      out.add(path.slice(0, i));
  return out;
}

/**
 * What the last segment of `path` says: a Java / Kotlin source (as `isRouteSource`), another name
 * with a dot, or one without. One backward scan, since a large batch is checked path by path.
 */
function pathKind(path: string): "source" | "dotted" | "plain" {
  for (let i = path.length - 1; i >= 0; i--) {
    const c = path.charCodeAt(i);
    if (c === 47 /* / */ || c === 92 /* \ */) return "plain";
    if (c !== 46 /* . */) continue;
    const ext = path.length - i - 1;
    const at = (k: number) => path.charCodeAt(i + 1 + k) | 32; // ASCII lower case
    const java = ext === 4 && at(0) === 106 && at(1) === 97 && at(2) === 118 && at(3) === 97;
    const kotlin = (ext === 2 || ext === 3) && at(0) === 107 && at(1) === 116 && (ext === 2 || at(2) === 115);
    return java || kotlin ? "source" : "dotted";
  }
  return "plain";
}

/**
 * Whether deleted `path` may be a folder holding indexed files: any path during the first scan.
 * Folder names with a dot are kept apart, so the files of a large batch are not looked up.
 */
function mayBeIndexedFolder(path: string, dotted: boolean): boolean {
  if (!cached) return false;
  const folders = cached.folders;
  if (!folders) return true;
  const set = dotted ? folders.dotted : folders.plain;
  return set.size > 0 && set.has(normal(path));
}

/** An editor saved or closed a source: its text there and on disk agree again. */
export function routeSourceTouched(path: string) {
  if (isRouteSource(path)) sourcesChanged([[ipcPath(path), "read"]]);
}

/** Marks changes to be looked at again on the next search, which works every route out again. */
function sourcesChanged(changes: (readonly [string, Change])[], event?: object) {
  if (!changes.length) return;
  for (const [path, change] of changes) pending.set(path, change);
  if (pending.size > MAX_FILE_UPDATES || generatedMoved) clearRouteIndex(event);
  else if (cached) cached.result = null;
  // Constants may come from any changed class, or from one that was missing.
  resetConstantPool();
  endpointsChanged();
}

type JavaRouteInvalidator = (change: "sources" | "dependencies", event?: object) => void;
const invalidators = new Set<JavaRouteInvalidator>();

/** Registers a peer Java route cache (JAX-RS) to clear alongside Spring before `endpointsChanged` fires. */
export function onJavaRouteInvalidated(listener: JavaRouteInvalidator): () => void {
  invalidators.add(listener);
  return () => {
    invalidators.delete(listener);
  };
}

/** Forgets the index, so the next search rescans the project. */
export function clearRouteIndex(event?: object) {
  cached = null;
  pending = new Map();
  generatedMoved = false;
  invalidateJavaRouteScan();
  resetConstantPool();
  for (const listener of invalidators) listener("sources", event);
}

/** The project's routes, scanned once per project and kept in memory. */
export function routeIndex(root: string | null): Promise<EndpointEntry[]> {
  return index(root).then((result) => result.routes);
}

export function controllerIndex(root: string | null): Promise<ControllerTarget[]> {
  return index(root).then((result) => result.controllers);
}

export function inheritedIndex(root: string): Promise<InheritedIndex> {
  return index(root).then((result) => result.inherited);
}

export function feignClientIndex(root: string): Promise<ClientSource[]> {
  return index(root).then((result) => result.clients);
}

function index(root: string | null): Promise<RouteIndex> {
  if (!root) return Promise.resolve({ routes: [], controllers: [], clients: [], inherited: inheritedFrom(new Map()) });
  const current = useProject.getState().project;
  const project = current?.root === root ? current : null;
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    pending = new Map();
    cached = { key, sources: scan(root, project, key), result: null, folders: null };
  }
  const entry = cached;
  if (entry.result && !pending.size) return entry.result;
  const changes = pending;
  pending = new Map();
  const step = entry.sources.then(async (previous) => {
    const sources = changes.size ? await reread(previous, changes, root, project) : previous;
    const folders = foldersOf(sources.keys());
    const dotted = new Set([...folders].filter((dir) => dir.lastIndexOf(".") > dir.lastIndexOf("/")));
    entry.folders = { plain: new Set([...folders].filter((dir) => !dotted.has(dir))), dotted };
    return { sources, result: await collect(sources) };
  });
  entry.sources = step.then(({ sources }) => sources);
  // The failure reaches callers through `result`; the index is dropped below.
  entry.sources.catch(() => undefined);
  entry.result = step.then(
    ({ result }) => result,
    (error: unknown) => {
      if (cached === entry) cached = null;
      throw error;
    },
  );
  return entry.result;
}

/** `text` as a source of the project folder `path` belongs to; null outside the project. */
function sourceAt(root: string, project: ProjectInfo | null, path: string, text: string): Source | null {
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const clients = feignMethods(text).map(({ paths, methods, service }) => ({ path, paths, methods, service }));
  const file = text.includes("Controller") || text.includes("interface") ? parseSource(text) : null;
  return { path, base, text, clients, file };
}

let scanEpoch = 0;
let inflightJavaScan: { key: string; epoch: number; promise: Promise<RouteSource[]> } | null = null;

/** Prevents any in-flight Java scan started before an invalidation from being reused. */
export function invalidateJavaRouteScan(): void {
  scanEpoch++;
  inflightJavaScan = null;
}

/** Coalesces concurrent Spring + JAX-RS project scans for the same project key and epoch into one backend walk. */
export function scanJavaRouteSources(key: string): Promise<RouteSource[]> {
  const epoch = scanEpoch;
  if (inflightJavaScan && inflightJavaScan.key === key && inflightJavaScan.epoch === epoch) {
    return inflightJavaScan.promise;
  }
  const promise = readRouteSources("springRouteSources").finally(() => {
    if (inflightJavaScan?.promise === promise) inflightJavaScan = null;
  });
  inflightJavaScan = { key, epoch, promise };
  return promise;
}

/** Whether `text` may declare a mapping, or be a controller that takes its mappings from an interface. */
export function isSpringCandidate(text: string): boolean {
  if (MAPPINGS.some((w) => text.includes(w)) && OWNERS.some((w) => text.includes(w))) return true;
  return /@(?:[\w.]+\.)?(?:Rest)?Controller\b/.test(text);
}

async function scan(root: string, project: ProjectInfo | null, key: string): Promise<Map<string, Source>> {
  const sources = new Map<string, Source>();
  for (const { path: raw, text } of await scanJavaRouteSources(key)) {
    const path = ipcPath(raw);
    if (!isSpringCandidate(text)) continue;
    const source = sourceAt(root, project, path, text);
    if (source) sources.set(path, source);
  }
  return sources;
}

/** The backend's filter (`ops/routes.rs`) for a file read again. */
function declaresRoutes(path: string, text: string): boolean {
  const tooLarge =
    text.length > MAX_FILE_BYTES || (text.length * 3 > MAX_FILE_BYTES && utf8.encode(text).length > MAX_FILE_BYTES);
  return !tooLarge && !path.split("/").includes("site-packages") && isSpringCandidate(text);
}
const utf8 = new TextEncoder();

/**
 * Whether the scan would walk into each of `paths`, new to the index: not in an ignored or
 * excluded folder (the IDE's own moves report those), unless it is a build's generated source.
 */
async function scanned(paths: string[]): Promise<Set<string>> {
  const dirs = [...new Set(paths.map((p) => p.slice(0, p.lastIndexOf("/"))))];
  const listed = await Promise.all(dirs.map((dir) => call(commands.fsReadDir(dir)).catch(() => [])));
  const hidden = new Set(listed.flat().flatMap((e) => (e.ignored || e.excluded ? [ipcPath(e.path)] : [])));
  return new Set(paths.filter((p) => !hidden.has(p) || isGenerated(p)));
}

/** The index with the changed files read again (or dropped), in the full scan's path order. */
async function reread(
  sources: Map<string, Source>,
  pendingChanges: Map<string, Change>,
  root: string,
  project: ProjectInfo | null,
): Promise<Map<string, Source>> {
  const changes = new Map<string, "read" | "gone">();
  const gone = [...pendingChanges].filter(([, change]) => change === "gone under").map(([path]) => path);
  const indexedFolders = gone.length ? foldersOf(sources.keys()) : null;
  const goneFolders = gone.filter((path) => indexedFolders?.has(path));
  if (goneFolders.length)
    for (const indexed of sources.keys())
      if (goneFolders.some((dir) => isSameOrInside(indexed, dir))) changes.set(indexed, "gone");
  // A file's own change says more than its folder's.
  for (const [path, change] of pendingChanges) if (change !== "gone under") changes.set(path, change);
  // A generated source rewritten in place sends no event at all; a rescan read it again.
  for (const path of sources.keys()) if (isGenerated(path) && !changes.has(path)) changes.set(path, "read");
  const paths = [...changes].filter(([, change]) => change === "read").map(([path]) => path);
  const texts = paths.length ? await call(commands.fsReadTexts(paths)) : [];
  const read = new Map(paths.map((path, i) => [path, texts[i]]));
  const found = new Map<string, Source>();
  for (const [path, text] of read) {
    // Unchanged text keeps its parse.
    if (text == null || text === sources.get(path)?.text || !declaresRoutes(path, text)) continue;
    const source = sourceAt(root, project, path, text);
    if (source) found.set(path, source);
  }
  const fresh = [...found.keys()].filter((path) => !sources.has(path));
  const allowed = fresh.length ? await scanned(fresh) : new Set<string>();
  for (const path of changes.keys()) {
    const source = found.get(path);
    if (source) {
      if (sources.has(path) || allowed.has(path)) sources.set(path, source);
    } else if (read.get(path) == null || read.get(path) !== sources.get(path)?.text) sources.delete(path);
  }
  // Interfaces are known by simple name, the last one scanned winning: keep the scan's order.
  return fresh.some((path) => allowed.has(path))
    ? new Map([...sources].sort(([a], [b]) => comparePaths(a, b)))
    : sources;
}

/** The backend's order (Rust `Path`'s): component by component. */
function comparePaths(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length;
}

/** The controllers of `sources` that implement mapped interfaces, `named` finding those. */
export function inheritedControllers(sources: InheritedIndex["sources"], named: InterfacesNamed): ControllerTarget[] {
  return [...sources].flatMap(([path, { text, file }]) =>
    file ? inheritedMethods(path, text, named, file).map((method) => ({ ...method, path })) : [],
  );
}

function inheritedFrom(sources: InheritedIndex["sources"]): InheritedIndex {
  const interfaces = new Map<string, MappingInterface[]>();
  for (const [path, { text, file }] of sources) {
    if (!file || text.length > MAX_NAVIGATION_SOURCE) continue;
    for (const found of interfacesIn(path, file)) {
      const same = interfaces.get(found.cls.name);
      if (same) same.push(found);
      else interfaces.set(found.cls.name, [found]);
    }
  }
  const named: InterfacesNamed = (name) => interfaces.get(name) ?? [];
  return { controllers: inheritedControllers(sources, named), named, sources };
}

/** Every route worked out from the parsed sources, as a full scan does. */
async function collect(sources: Map<string, Source>): Promise<RouteIndex> {
  const files = [...sources.values()].flatMap((s) => (s.file ? [s.file] : []));
  // Mapping paths built from other classes' constants need those classes first.
  const pool = constantPool();
  await pool.loadAll(files);
  const interfaces = mappedInterfaces(files, (file) => pool.resolverFor(file), pool.metaResolver());
  const meta = pool.metaResolver();
  const routes: EndpointEntry[] = [];
  const controllers: ControllerTarget[] = [];
  const clients: ClientSource[] = [];
  for (const source of sources.values()) {
    const { text, file, path, base } = source;
    clients.push(...source.clients);
    if (!file || !text.includes("Controller")) continue;
    controllers.push(...controllerMethods(text, file).map((method) => ({ ...method, path })));
    for (const controller of controllersOf(file, pool.resolverFor(file), interfaces, meta)) {
      for (const endpoint of controller.endpoints) {
        const at = lineCol((source.lines ??= lineStarts(text)), endpoint.offset);
        // A mapping without a path answers nothing to look up by URL; the method
        // itself is still reachable through the symbol index.
        for (const url of endpoint.paths) {
          routes.push({
            method: endpoint.httpMethod,
            url,
            controller: controller.name,
            methodName: endpoint.methodName,
            path,
            rel: relativePath(base, path),
            line: at.line,
            col: at.col,
          });
        }
      }
    }
  }
  return { routes, controllers, clients, inherited: inheritedFrom(sources) };
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineCol(starts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, col: offset - starts[lo]! };
}
