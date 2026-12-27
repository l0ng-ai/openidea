/**
 * JAX-RS request-path index: the project's `jakarta.ws.rs` / `javax.ws.rs` sources scanned once
 * (sharing the Java/Kotlin scan with Spring), then kept up to date file by file as Java / Kotlin
 * sources and `application.{properties,yml,yaml}` files change.
 */
import { onEditorEvent } from "@/editor/api";
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { constantPool, resetConstantPool, type ConstantPool } from "../spring/constants";
import type { Controller, ExternalConstant } from "../spring/endpoints";
import { parseProperties, parseYaml } from "../spring/request";
import {
  invalidateJavaRouteScan,
  isRouteSource,
  onJavaRouteInvalidated,
  scanJavaRouteSources,
} from "../spring/routeIndex";
import { parseSource, type SourceFile } from "../spring/source";
import {
  customHttpMethodNames,
  jaxrsControllers,
  jaxrsControllersInSources,
  jaxrsRoutes,
  quarkusPathFromConfig,
  unresolvedLocatorTypes,
  type JaxrsRoute,
  type JaxrsSource,
} from "./routes";

export const JAXRS_ENDPOINTS = "http.jaxrs";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;
const MAX_FILE_BYTES = 4 << 20;
/** Upper bound on on-demand lookups for sub-resource classes without a `ws.rs` import. */
const MAX_EXTRA_SUBRESOURCES = 32;

const JAXRS_WORDS = ["jakarta.ws.rs", "javax.ws.rs"];
const JAXRS_OWNERS = ["Path", "Application", "HttpMethod", "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
const CONFIG_NAMES = ["application.properties", "application.yml", "application.yaml"] as const;
const utf8 = new TextEncoder();

export type Change = "read" | "gone" | "gone under";

interface Snapshot {
  sources: Map<string, JaxrsSource>;
  extras: Map<string, JaxrsSource>;
  quarkusPaths: Map<string, string>;
  /** ConstantPool populated when this snapshot was settled (survives unrelated global resets). */
  pool: ConstantPool;
  /** Simple names of custom `@HttpMethod` meta-annotations declared in the project. */
  customMethods: Set<string>;
  routes: EndpointEntry[];
}

interface Index {
  key: string;
  root: string;
  sources: Promise<Map<string, JaxrsSource>>;
  settled: Promise<Snapshot> | null;
  /** Settled state from the last completed build, for synchronous editor lookups. */
  snapshot: Snapshot | null;
  /** Cached Quarkus path prefixes per module (`null` = checked, none found); cleared when any `application.*` changes. */
  quarkusPaths: Map<string, string | null>;
  /** Folders holding indexed sources, for fast deleted-folder detection. */
  folders: { plain: Set<string>; dotted: Set<string> } | null;
  version: number;
}

let cached: Index | null = null;
let pending = new Map<string, Change>();
let generatedMoved = false;
let memoGeneration = 0;
let editorMemo: {
  index: Index;
  version: number;
  generation: number;
  path: string;
  text: string;
  controllers: Controller[];
} | null = null;

/** Invalidates the editor controller memo after external constants finish loading. */
export function invalidateJaxrsEditorMemo(): void {
  memoGeneration++;
  editorMemo = null;
}

/** Clears JAX-RS local state without re-invalidating an in-flight shared Java scan. */
function dropLocalCache(): void {
  cached = null;
  pending = new Map();
  generatedMoved = false;
  invalidateJaxrsEditorMemo();
}

/** Whether a removed path could be a parent folder of any cached module's `src/main/resources`. */
function removesCachedConfigDir(removed: readonly string[]): boolean {
  if (!cached || !cached.quarkusPaths.size) return false;
  for (const raw of removed) {
    if (isRouteSource(raw)) continue;
    const norm = normal(raw).replace(/\/$/, "");
    for (const mod of cached.quarkusPaths.keys()) {
      const resDir = `${mod}/src/main/resources`;
      if (isSameOrInside(resDir, norm) || isSameOrInside(mod, norm)) return true;
    }
  }
  return false;
}

export function registerJaxrsEndpointProvider(): () => void {
  clearJaxrsRouteIndex();
  let clearedBySpring: object | null = null;
  const unregister = registerEndpointProvider({ id: JAXRS_ENDPOINTS, endpoints: jaxrsRouteIndex });
  const unsubscribeInvalidated = onJavaRouteInvalidated((change, event) => {
    if (change === "dependencies") {
      // Keep parsed sources, but discard the snapshot and its old constant pool.
      if (cached) cached = { ...cached, settled: null, snapshot: null };
      invalidateJaxrsEditorMemo();
      return;
    }
    dropLocalCache();
    if (event) clearedBySpring = event;
  });
  const unsubscribeFs = onIdeEvent("fsChanged", (e) => {
    if (clearedBySpring === e) {
      clearedBySpring = null;
      return;
    }
    if (e.ignoreRules?.length) {
      clearJaxrsRouteIndex();
      endpointsChanged();
      return;
    }
    const created = [...e.created, ...e.modified];
    const allChanged = [...created, ...e.removed];
    const read = created.filter(isRouteSource).map(normal);
    const kept = new Set(read);
    const gone: string[] = [];
    const dirs: string[] = [];
    for (const p of e.removed) {
      const kind = pathKind(p);
      if (kind === "source") {
        if (!kept.has(normal(p))) gone.push(normal(p));
      } else if (mayBeIndexedFolder(p, kind === "dotted")) dirs.push(normal(p));
    }
    const configTouched = allChanged.some(isQuarkusConfig) || dirs.length > 0 || removesCachedConfigDir(e.removed);
    const recreated = dirs.length ? new Set(created.map(normal)) : null;
    const changes: (readonly [string, Change])[] = [
      ...read.map((p) => [p, "read"] as const),
      ...gone.map((p) => [p, "gone"] as const),
      ...dirs.filter((p) => !recreated?.has(p)).map((p) => [p, "gone under"] as const),
    ];
    if (configTouched && cached) {
      cached.quarkusPaths = new Map();
      cached.settled = null;
    }
    if (changes.length) sourcesChanged(changes);
    else if (configTouched) endpointsChanged();
  });
  const unsubscribeExcluded = onIdeEvent("excludedDirsChanged", (e) => {
    if (e.dirs.some((p) => isGenerated(`${ipcPath(p)}/`))) generatedMoved = true;
  });
  const unsubscribeEditors = onEditorEvent((e) => {
    if ((e.type !== "docSaved" && e.type !== "docClosed") || !e.path) return;
    if (isQuarkusConfig(e.path)) {
      if (cached) {
        cached.quarkusPaths = new Map();
        cached.settled = null;
      }
      endpointsChanged();
    } else if (isRouteSource(e.path)) {
      sourcesChanged([[normal(e.path), "read"]]);
    }
  });
  return () => {
    unsubscribeEditors();
    unsubscribeExcluded();
    unsubscribeFs();
    unsubscribeInvalidated();
    unregister();
    clearJaxrsRouteIndex();
  };
}

/** Forgets the JAX-RS index, so the next query rescans the project. */
export function clearJaxrsRouteIndex(): void {
  dropLocalCache();
  invalidateJavaRouteScan();
}

/** Whether `path` is an `application.properties` / `.yml` / `.yaml` file that may hold `quarkus.rest*.path`. */
function isQuarkusConfig(path: string): boolean {
  return /(?:^|[/\\])application\.(?:properties|ya?ml)$/i.test(path);
}

function isGenerated(path: string): boolean {
  const parts = path.split("/");
  return parts.some(
    (p, i) =>
      (p === "target" && parts[i + 1] === "generated-sources") || (p === "build" && parts[i + 1] === "generated"),
  );
}

export const normal = (p: string) => (p.charCodeAt(0) === 47 && p.charCodeAt(1) !== 47 ? p : ipcPath(p));

export function foldersOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths)
    for (let i = path.lastIndexOf("/"); i > 0 && !out.has(path.slice(0, i)); i = path.lastIndexOf("/", i - 1))
      out.add(path.slice(0, i));
  return out;
}

function pathKind(path: string): "source" | "dotted" | "plain" {
  for (let i = path.length - 1; i >= 0; i--) {
    const c = path.charCodeAt(i);
    if (c === 47 || c === 92) return "plain";
    if (c !== 46) continue;
    const ext = path.length - i - 1;
    const at = (k: number) => path.charCodeAt(i + 1 + k) | 32;
    const java = ext === 4 && at(0) === 106 && at(1) === 97 && at(2) === 118 && at(3) === 97;
    const kotlin = (ext === 2 || ext === 3) && at(0) === 107 && at(1) === 116 && (ext === 2 || at(2) === 115);
    return java || kotlin ? "source" : "dotted";
  }
  return "plain";
}

function mayBeIndexedFolder(path: string, dotted: boolean): boolean {
  if (!cached) return false;
  const folders = cached.folders;
  if (!folders) return true;
  const set = dotted ? folders.dotted : folders.plain;
  return set.size > 0 && set.has(normal(path));
}

function sourcesChanged(changes: (readonly [string, Change])[]): void {
  if (!changes.length) return;
  for (const [path, change] of changes) pending.set(path, change);
  if (pending.size > MAX_FILE_UPDATES || generatedMoved) clearJaxrsRouteIndex();
  else if (cached) cached.settled = null;
  resetConstantPool();
  endpointsChanged();
}

/** The backend's limits for any Java / Kotlin source: its size, and not an installed package's. */
export function isScannable(path: string, text: string): boolean {
  const tooLarge =
    text.length > MAX_FILE_BYTES || (text.length * 3 > MAX_FILE_BYTES && utf8.encode(text).length > MAX_FILE_BYTES);
  return !tooLarge && !path.split("/").includes("site-packages");
}

/** Whether `text` matches the backend's JAX-RS filter (`routes.rs`). */
export function declaresJaxrs(path: string, text: string): boolean {
  return (
    isScannable(path, text) && JAXRS_WORDS.some((w) => text.includes(w)) && JAXRS_OWNERS.some((w) => text.includes(w))
  );
}

function moduleOf(path: string, base: string): { module: string; isTest: boolean } {
  const genAt = path.search(/\/(?:target\/generated-sources|build\/generated)\//);
  if (genAt >= 0) return { module: path.slice(0, genAt), isTest: false };
  const mainAt = path.lastIndexOf("/src/main/");
  if (mainAt >= 0) return { module: path.slice(0, mainAt), isTest: false };
  const testAt = path.lastIndexOf("/src/test/");
  if (testAt >= 0) return { module: path.slice(0, testAt), isTest: true };
  return { module: base, isTest: false };
}

export function sourceAt(root: string, project: ProjectInfo | null, path: string, text: string): JaxrsSource | null {
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const { module, isTest } = moduleOf(path, base);
  return { path, rel: relativePath(base, path), module, isTest, text, file: parseSource(text) };
}

export function projectOf(root: string): ProjectInfo | null {
  const current = useProject.getState().project;
  return current?.root === root ? current : null;
}

export function indexKey(root: string, project: ProjectInfo | null): string {
  return JSON.stringify([root, project?.workspace?.projects ?? null]);
}

function ensureIndex(root: string): Index {
  const project = projectOf(root);
  const key = indexKey(root, project);
  if (cached?.key !== key) {
    pending = new Map();
    editorMemo = null;
    cached = {
      key,
      root,
      sources: scan(root, project, key),
      settled: null,
      snapshot: null,
      quarkusPaths: new Map(),
      folders: null,
      version: 0,
    };
  }
  return cached;
}

async function scan(root: string, project: ProjectInfo | null, key: string): Promise<Map<string, JaxrsSource>> {
  const sources = new Map<string, JaxrsSource>();
  for (const { path: raw, text } of await scanJavaRouteSources(key)) {
    const path = ipcPath(raw);
    if (!declaresJaxrs(path, text)) continue;
    const source = sourceAt(root, project, path, text);
    if (source) sources.set(path, source);
  }
  return sources;
}

async function scanned(paths: string[]): Promise<Set<string>> {
  const dirs = [...new Set(paths.map((p) => p.slice(0, p.lastIndexOf("/"))))];
  const listed = await Promise.all(dirs.map((dir) => call(commands.fsReadDir(dir)).catch(() => [])));
  const hidden = new Set(listed.flat().flatMap((e) => (e.ignored || e.excluded ? [ipcPath(e.path)] : [])));
  return new Set(paths.filter((p) => !hidden.has(p) || isGenerated(p)));
}

function comparePaths(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length - y.length;
}

/** `sources` with the changed files read again (or dropped); `declares` is the backend's filter for them. */
export async function reread(
  sources: Map<string, JaxrsSource>,
  pendingChanges: Map<string, Change>,
  root: string,
  project: ProjectInfo | null,
  declares: (path: string, text: string) => boolean = declaresJaxrs,
): Promise<Map<string, JaxrsSource>> {
  const changes = new Map<string, "read" | "gone">();
  const gone = [...pendingChanges].filter(([, change]) => change === "gone under").map(([path]) => path);
  const indexedFolders = gone.length ? foldersOf(sources.keys()) : null;
  const goneFolders = gone.filter((path) => indexedFolders?.has(path));
  if (goneFolders.length)
    for (const indexed of sources.keys())
      if (goneFolders.some((dir) => isSameOrInside(indexed, dir))) changes.set(indexed, "gone");
  for (const [path, change] of pendingChanges) if (change !== "gone under") changes.set(path, change);
  for (const path of sources.keys()) if (isGenerated(path) && !changes.has(path)) changes.set(path, "read");
  const paths = [...changes].filter(([, change]) => change === "read").map(([path]) => path);
  const texts = paths.length ? await call(commands.fsReadTexts(paths)) : [];
  const read = new Map(paths.map((path, i) => [path, texts[i]]));
  const found = new Map<string, JaxrsSource>();
  for (const [path, text] of read) {
    if (text == null || text === sources.get(path)?.text || !declares(path, text)) continue;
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
  return fresh.some((path) => allowed.has(path))
    ? new Map([...sources].sort(([a], [b]) => comparePaths(a, b)))
    : sources;
}

/** Reads `application.{properties,yml,yaml}` once per unseen module to extract `quarkus.rest*.path`. */
async function ensureQuarkusPaths(
  sources: Iterable<JaxrsSource>,
  cache: Map<string, string | null>,
): Promise<Map<string, string>> {
  const missing = new Map<string, boolean>();
  for (const s of sources) {
    if (s.isTest || cache.has(s.module)) continue;
    const hasSrcMain = s.path.includes("/src/main/");
    missing.set(s.module, (missing.get(s.module) ?? false) || hasSrcMain);
  }
  if (missing.size) {
    const perModule: { module: string; paths: string[] }[] = [];
    const allPaths: string[] = [];
    for (const [mod, hasSrcMain] of missing) {
      const candidates = [
        ...CONFIG_NAMES.map((n) => `${mod}/src/main/resources/${n}`),
        ...(hasSrcMain ? [] : CONFIG_NAMES.map((n) => `${mod}/${n}`)),
      ];
      perModule.push({ module: mod, paths: candidates });
      allPaths.push(...candidates);
    }
    const texts = await call(commands.fsReadTexts(allPaths)).catch(() => [] as (string | null)[]);
    const byPath = new Map(allPaths.map((p, i) => [p, texts[i] ?? null]));
    for (const { module: mod, paths } of perModule) {
      const configs: Map<string, string>[] = [];
      for (const p of paths) {
        const text = byPath.get(p);
        if (text == null) continue;
        configs.push(p.endsWith(".properties") ? parseProperties(text) : parseYaml(text));
      }
      cache.set(mod, quarkusPathFromConfig(configs));
    }
  }
  const out = new Map<string, string>();
  for (const [mod, prefix] of cache) if (prefix !== null) out.set(mod, prefix);
  return out;
}

/** Loads sub-resource classes referenced by a locator when they lack a `ws.rs` import (e.g. custom `@HttpMethod`). */
async function loadMissingSubresources(
  baseSources: Map<string, JaxrsSource>,
  root: string,
  project: ProjectInfo | null,
  quarkusPaths: Map<string, string>,
): Promise<Map<string, JaxrsSource>> {
  const extras = new Map<string, JaxrsSource>();
  const tried = new Set<string>();
  const pool = constantPool();
  for (let round = 0; round < 2 && tried.size < MAX_EXTRA_SUBRESOURCES; round++) {
    const combined = [...baseSources.values(), ...extras.values()];
    const missing = unresolvedLocatorTypes(combined, {
      external: (f) => pool.resolverFor(f),
      quarkusPaths,
    });
    if (!missing.length) break;
    let added = false;
    for (const req of missing) {
      if (tried.size >= MAX_EXTRA_SUBRESOURCES) break;
      const simple = req.typeName.slice(req.typeName.lastIndexOf(".") + 1);
      const reqKey = `${req.module}\0${req.typeName}`;
      if (tried.has(reqKey)) continue;
      tried.add(reqKey);
      // oxlint-disable-next-line no-await-in-loop -- bounded fallback lookup for sub-resources without ws.rs imports
      const loaded = await findSubresourceSource(req.from, req.typeName, simple, root, project, baseSources, extras);
      if (loaded) {
        extras.set(loaded.path, loaded);
        added = true;
      }
    }
    if (!added) break;
  }
  return extras;
}

async function findSubresourceSource(
  from: SourceFile,
  typeName: string,
  simple: string,
  root: string,
  project: ProjectInfo | null,
  baseSources: Map<string, JaxrsSource>,
  extras: Map<string, JaxrsSource>,
): Promise<JaxrsSource | null> {
  const imported = typeName.includes(".")
    ? typeName
    : from.imports.find((i) => i.endsWith(`.${simple}`) || i.includes(`.${simple}.`));
  const pkg = imported ? imported.slice(0, imported.lastIndexOf(".")) : from.packageName;
  for (const ext of [".java", ".kt"]) {
    // oxlint-disable-next-line no-await-in-loop -- .java is tried before .kt; stop on first hit
    const rawPaths = await call(commands.findFilesNamed(`${simple}${ext}`)).catch(() => [] as string[]);
    const paths = rawPaths.map((p) => ipcPath(String(p)));
    if (!paths.length) continue;
    const suffix = pkg ? `/${pkg.replace(/\./g, "/")}/${simple}${ext}` : `/${simple}${ext}`;
    const candidate = paths.find((p) => p.endsWith(suffix)) ?? paths[0]!;
    if (baseSources.has(candidate) || extras.has(candidate)) return null;
    // oxlint-disable-next-line no-await-in-loop -- read only the winning candidate
    const text = await call(commands.fsReadText(candidate)).catch(() => null);
    if (text == null) continue;
    return sourceAt(root, project, candidate, text);
  }
  return null;
}

async function settle(root: string): Promise<{ entry: Index; snapshot: Snapshot }> {
  const entry = ensureIndex(root);
  if (entry.settled && !pending.size) {
    const snapshot = await entry.settled;
    return { entry, snapshot };
  }
  const project = projectOf(root);
  const changes = pending;
  pending = new Map();
  const step = entry.sources.then(async (previous) => {
    const sources = changes.size ? await reread(previous, changes, root, project) : previous;
    const configCache = entry.quarkusPaths;
    const quarkusPaths = await ensureQuarkusPaths(sources.values(), configCache);
    const pool = constantPool();
    await pool.loadAll([...sources.values()].map((s) => s.file));
    const extras = await loadMissingSubresources(sources, root, project, quarkusPaths);
    if (extras.size) await pool.loadAll([...extras.values()].map((s) => s.file));
    const folders = foldersOf([...sources.keys(), ...extras.keys()]);
    const dotted = new Set([...folders].filter((dir) => dir.lastIndexOf(".") > dir.lastIndexOf("/")));
    entry.folders = { plain: new Set([...folders].filter((dir) => !dotted.has(dir))), dotted };
    const allSources = [...sources.values(), ...extras.values()];
    const customMethods = customHttpMethodNames(allSources);
    const routes = jaxrsRoutes(allSources, {
      external: (f) => pool.resolverFor(f),
      quarkusPaths,
    }).map(toEndpointEntry);
    const snapshot: Snapshot = { sources, extras, quarkusPaths, pool, customMethods, routes };
    entry.snapshot = snapshot;
    entry.version++;
    return { sources, snapshot };
  });
  entry.sources = step.then(({ sources }) => sources);
  entry.sources.catch(() => undefined);
  entry.settled = step.then(
    ({ snapshot }) => snapshot,
    (error: unknown) => {
      if (cached === entry) cached = null;
      throw error;
    },
  );
  const snapshot = await entry.settled;
  return { entry, snapshot };
}

/** The project's JAX-RS routes, scanned once per project and kept up to date incrementally. */
export async function jaxrsRouteIndex(root: string | null): Promise<EndpointEntry[]> {
  if (!root) return [];
  const { snapshot } = await settle(root);
  return snapshot.routes;
}

/** Constants as of a snapshot's `pool`, then those loaded since. */
export function snapshotConstants(pool: ConstantPool): (file: SourceFile) => ExternalConstant {
  const live = constantPool();
  return (file) => {
    const settled = pool.resolverFor(file);
    if (live === pool) return settled;
    const current = live.resolverFor(file);
    return (qualifier, name) => settled(qualifier, name) ?? current(qualifier, name);
  };
}

function controllersWithOverlay(root: string, snapshot: Snapshot, path: string, text: string): Controller[] {
  const norm = ipcPath(path);
  const project = projectOf(root);
  const combined = new Map<string, JaxrsSource>([...snapshot.sources, ...snapshot.extras]);
  const overlay = sourceAt(root, project, norm, text);
  if (overlay) combined.set(norm, overlay);
  else return jaxrsControllers(text, (f) => constantPool().resolverFor(f));
  return jaxrsControllersInSources(norm, [...combined.values()], {
    external: snapshotConstants(snapshot.pool),
    quarkusPaths: snapshot.quarkusPaths,
  });
}

/**
 * Whether `path` / `text` can declare or participate in JAX-RS endpoints: fast O(1) guard so
 * Spring-only and plain Java/Kotlin editors do zero parsing or world-building for JAX-RS.
 */
export function mayHaveJaxrsControllers(root: string | null, path: string, text: string): boolean {
  if (text.includes("jakarta.ws.rs") || text.includes("javax.ws.rs")) return true;
  if (!root || !cached || cached.root !== root || !cached.snapshot) return false;
  const { sources, extras, customMethods } = cached.snapshot;
  if (!sources.size && !extras.size) return false;
  const norm = ipcPath(path);
  if (sources.has(norm) || extras.has(norm)) return true;
  for (const name of customMethods) if (text.includes(`@${name}`)) return true;
  return false;
}

/**
 * Synchronous JAX-RS controllers for an open editor: uses the warm project snapshot (so
 * `@ApplicationPath`, Quarkus prefixes and parent sub-resource locators apply immediately),
 * falling back to single-file parsing before the first scan finishes or without a project.
 */
export function jaxrsControllersSync(root: string | null, path: string, text: string): Controller[] {
  if (!mayHaveJaxrsControllers(root, path, text)) return [];
  const entry = cached;
  const snapshot = entry?.snapshot;
  if (root && entry && entry.root === root && snapshot) {
    if (
      editorMemo &&
      editorMemo.index === entry &&
      editorMemo.version === entry.version &&
      editorMemo.generation === memoGeneration &&
      editorMemo.path === path &&
      editorMemo.text === text
    )
      return editorMemo.controllers;
    const controllers = controllersWithOverlay(root, snapshot, path, text);
    editorMemo = { index: entry, version: entry.version, generation: memoGeneration, path, text, controllers };
    return controllers;
  }
  return jaxrsControllers(text, (f) => constantPool().resolverFor(f));
}

/** Project-aware JAX-RS controllers for `path` with live unsaved `text` overlaid on the index. */
export async function jaxrsControllersForEditor(
  root: string | null,
  path: string,
  text: string,
): Promise<Controller[]> {
  if (!root) return jaxrsControllers(text, (f) => constantPool().resolverFor(f));
  const { entry, snapshot } = await settle(root);
  if (
    editorMemo &&
    editorMemo.index === entry &&
    editorMemo.version === entry.version &&
    editorMemo.generation === memoGeneration &&
    editorMemo.path === path &&
    editorMemo.text === text
  )
    return editorMemo.controllers;
  const controllers = controllersWithOverlay(root, snapshot, path, text);
  editorMemo = { index: entry, version: entry.version, generation: memoGeneration, path, text, controllers };
  return controllers;
}

const toEndpointEntry = (r: JaxrsRoute): EndpointEntry => ({
  method: r.method,
  url: r.url,
  framework: r.framework,
  controller: r.controller,
  methodName: r.methodName,
  path: r.path,
  rel: r.rel,
  line: r.line,
  col: r.col,
});
