/**
 * Cached `java-analyzer/sourceOrigin` metadata for materialized Java library files.
 *
 * Unlike jdtls (`jdt://…`) and archive URIs (`jar:…`), java-analyzer extracts library
 * sources and generated stubs to regular `.java` files in its cache directory. This store
 * resolves those paths to their archive origin so the banner, tab presentation, External
 * Libraries, Search Everywhere, Recent Files, and breakpoint guards treat them like other
 * library classes.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { LibrarySourceOrigin } from "@/bindings";
import { call, commands, isTauri, onIdeEvent } from "./ipc";
import { ipcPath, isSameOrInside } from "./paths";
import { useProject } from "./project";

const VIRTUAL_URI_RE = /^([a-zA-Z][a-zA-Z0-9+.-]+):/;
const JAVA_ANALYZER_CACHE_RE = /(?:^|[\\/])java-analyzer[\\/]sources[\\/](src|stubs)[\\/][0-9a-f]{16}[\\/](.+)$/i;

function isVirtualScheme(path: string): boolean {
  const m = VIRTUAL_URI_RE.exec(path);
  return !!m && m[1]!.toLowerCase() !== "file";
}

/** Whether `path` sits inside java-analyzer's default materialized library cache. */
export function isJavaAnalyzerCachePath(path: string): boolean {
  return JAVA_ANALYZER_CACHE_RE.test(path);
}

/** Whether `path` sits inside java-analyzer's generated-stub cache folder. */
export function isJavaAnalyzerStubCachePath(path: string): boolean {
  const m = JAVA_ANALYZER_CACHE_RE.exec(path);
  return !!m && m[1]!.toLowerCase() === "stubs";
}

/** Package name guessed from a java-analyzer cache path before `sourceOrigin` arrives. */
export function javaAnalyzerCacheFallbackPackage(path: string): string | null {
  const m = JAVA_ANALYZER_CACHE_RE.exec(path);
  if (!m) return null;
  const rel = m[2]!.replace(/\\/g, "/");
  const segs = rel.split("/").filter(Boolean);
  segs.pop();
  return segs.length ? segs.join(".") : null;
}

const isJdkImage = (binary: string | null | undefined) => !!binary && /\/(?:modules|ct\.sym)$/i.test(ipcPath(binary));

/** Short archive or JDK module label, e.g. `spring-boot-4.1.1.jar` or `java.base`. */
export function sourceOriginArchiveName(
  origin: Pick<LibrarySourceOrigin, "archive" | "entry" | "binaryArchive">,
): string {
  const archive = ipcPath(origin.archive).replace(/\/+$/, "");
  const binary = origin.binaryArchive ? ipcPath(origin.binaryArchive).replace(/\/+$/, "") : null;
  if (isJdkImage(binary) && /\/src\.zip$/i.test(archive)) {
    const first = origin.entry.replace(/^\/+/, "").split("/")[0];
    if (first) return first;
  }
  const primary = binary && /\.jar$/i.test(binary) ? binary : archive;
  const slash = primary.lastIndexOf("/");
  return slash >= 0 ? primary.slice(slash + 1) : primary;
}

/** Dotted Java package of a `LibrarySourceOrigin`, e.g. `java.util` or `org.springframework.boot`. */
export function sourceOriginPackage(origin: Pick<LibrarySourceOrigin, "archive" | "entry" | "binaryArchive">): string {
  const segs = origin.entry.replace(/^\/+/, "").split("/").filter(Boolean);
  segs.pop();
  if (isJdkImage(origin.binaryArchive) && segs.length > 0) segs.shift();
  return segs.join(".");
}

/** Human-readable container matching `virtualContainer`, e.g. `spring-boot-4.1.1.jar › org.springframework.boot`. */
export function sourceOriginContainer(
  origin: Pick<LibrarySourceOrigin, "archive" | "entry" | "binaryArchive">,
): string {
  const archive = sourceOriginArchiveName(origin);
  const pkg = sourceOriginPackage(origin);
  return pkg ? `${archive} › ${pkg}` : archive;
}

/** External Libraries archive root (`<jar>!` or `<src.zip>!`) for `origin`, when archive-backed. */
export function sourceOriginArchiveRoot(origin: Pick<LibrarySourceOrigin, "archive" | "binaryArchive">): string | null {
  const binary = origin.binaryArchive ? ipcPath(origin.binaryArchive).replace(/\/+$/, "") : null;
  if (binary && /\.jar$/i.test(binary)) return `${binary}!`;
  const archive = ipcPath(origin.archive).replace(/\/+$/, "");
  return /\.(jar|zip)$/i.test(archive) ? `${archive}!` : null;
}

/** Binary `.jar` path behind `origin`, when it comes from a jar (not a JDK image or class directory). */
export function sourceOriginBinaryJar(origin: Pick<LibrarySourceOrigin, "archive" | "binaryArchive">): string | null {
  const binary = origin.binaryArchive ? ipcPath(origin.binaryArchive).replace(/\/+$/, "") : null;
  if (binary) return /\.jar$/i.test(binary) ? binary : null;
  const archive = ipcPath(origin.archive).replace(/\/+$/, "");
  return /\.jar$/i.test(archive) ? archive : null;
}

interface LibraryOriginsState {
  byPath: Record<string, LibrarySourceOrigin | null | undefined>;
  version: number;
  mappedBreakpoints: Record<string, boolean>;
}

export const useLibrarySourceOrigins = create<LibraryOriginsState>(() => ({
  byPath: {},
  version: 0,
  mappedBreakpoints: {},
}));

const inFlight = new Map<string, Promise<LibrarySourceOrigin | null>>();
let listenersInstalled = false;
let currentProjectRoot: string | null = null;

function ensureListeners() {
  if (listenersInstalled) return;
  listenersInstalled = true;
  currentProjectRoot = useProject.getState().project?.root ?? null;
  useProject.subscribe((state) => {
    const nextRoot = state.project?.root ?? null;
    if (nextRoot === currentProjectRoot) return;
    currentProjectRoot = nextRoot;
    inFlight.clear();
    useLibrarySourceOrigins.setState((s) => ({ byPath: {}, version: s.version + 1, mappedBreakpoints: {} }));
  });
  // Restored tabs may be queried before java-analyzer finishes starting, or cached as decompiled
  // before a restart replays custom source attachments: drop those entries once a server is ready.
  onIdeEvent("languageServer", (e) => {
    if (e.status !== "ready") return;
    const prev = useLibrarySourceOrigins.getState().byPath;
    let dropped = false;
    const next: Record<string, LibrarySourceOrigin | null | undefined> = {};
    for (const [k, v] of Object.entries(prev)) {
      if (v === null || v?.decompiled) dropped = true;
      else if (v !== undefined) next[k] = v;
    }
    if (dropped) {
      useLibrarySourceOrigins.setState((s) => ({
        byPath: next,
        version: s.version + 1,
        mappedBreakpoints: {},
      }));
    }
  });
}

function insideOpenProject(path: string): boolean {
  const project = useProject.getState().project;
  if (!project) return false;
  const roots = project.workspace ? project.workspace.projects : [project.root];
  return roots.some((root) => isSameOrInside(path, root));
}

/** Whether `path` can be a materialized Java library file worth querying `sourceOrigin` for. */
export function isMaterializedJavaCandidate(path: string | null | undefined): path is string {
  if (!path || isVirtualScheme(path) || !path.endsWith(".java")) return false;
  if (isJavaAnalyzerCachePath(path)) return true;
  return !insideOpenProject(path);
}

/** Synchronous cache read (`undefined` = not yet queried, `null` = not a cached library file). */
export function getLibrarySourceOrigin(path: string): LibrarySourceOrigin | null | undefined {
  return useLibrarySourceOrigins.getState().byPath[path];
}

/** Queries `lsp_library_source_origin` for `path`, deduplicating concurrent calls. */
export function requestLibrarySourceOrigin(path: string, force = false): Promise<LibrarySourceOrigin | null> {
  ensureListeners();
  if (!isMaterializedJavaCandidate(path) || !isTauri()) return Promise.resolve(null);
  const existing = useLibrarySourceOrigins.getState().byPath[path];
  if (!force && existing !== undefined) return Promise.resolve(existing);
  const pending = !force ? inFlight.get(path) : undefined;
  if (pending) return pending;
  const projectRoot = useProject.getState().project?.root ?? null;
  const promise: Promise<LibrarySourceOrigin | null> = call(commands.lspLibrarySourceOrigin(path))
    .then(async (origin) => {
      const mapped =
        !!origin?.decompiled &&
        (await call(commands.fsEntryKind(`${path}.breakpoints.json`)).catch(() => null)) === "file";
      if ((useProject.getState().project?.root ?? null) !== projectRoot || inFlight.get(path) !== promise) return null;
      const value = origin ?? null;
      useLibrarySourceOrigins.setState((s) => {
        const prev = s.byPath[path];
        if (JSON.stringify(prev) === JSON.stringify(value) && !!s.mappedBreakpoints[path] === mapped) return s;
        return {
          byPath: { ...s.byPath, [path]: value },
          mappedBreakpoints: { ...s.mappedBreakpoints, [path]: mapped },
          version: s.version + 1,
        };
      });
      return value;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight.get(path) === promise) inFlight.delete(path);
    });
  inFlight.set(path, promise);
  return promise;
}

/**
 * Drops cached origins for `path` and every other cached path belonging to `jar` (whose stubs
 * java-analyzer rewrote in place). Returns the other affected paths so open editors can reload them.
 */
export function invalidateLibrarySourceOriginsForJar(jar: string | null, primaryPath?: string): string[] {
  const normJar = jar ? ipcPath(jar).replace(/\/+$/, "") : null;
  const { byPath: prev, mappedBreakpoints } = useLibrarySourceOrigins.getState();
  const nextMappings = { ...mappedBreakpoints };
  const affected: string[] = [];
  const next: Record<string, LibrarySourceOrigin | null | undefined> = {};
  let changed = false;
  for (const [k, v] of Object.entries(prev)) {
    const matchesPrimary = k === primaryPath;
    const matchesJar =
      !!normJar &&
      !!v &&
      (ipcPath(v.archive).replace(/\/+$/, "") === normJar ||
        (!!v.binaryArchive && ipcPath(v.binaryArchive).replace(/\/+$/, "") === normJar));
    if (matchesPrimary || matchesJar) {
      changed = true;
      inFlight.delete(k);
      delete nextMappings[k];
      if (!matchesPrimary) affected.push(k);
    } else if (v !== undefined) {
      next[k] = v;
    }
  }
  if (changed)
    useLibrarySourceOrigins.setState((s) => ({
      byPath: next,
      version: s.version + 1,
      mappedBreakpoints: nextMappings,
    }));
  return affected;
}

export function hasMappedJavaBreakpoints(path: string): boolean {
  return useLibrarySourceOrigins.getState().mappedBreakpoints[path] === true;
}

/** Whether `path` is a java-analyzer decompiled stub. */
export function isDecompiledLibraryStub(path: string): boolean {
  const cached = useLibrarySourceOrigins.getState().byPath[path];
  if (cached !== undefined) return !!cached?.decompiled;
  return isJavaAnalyzerStubCachePath(path);
}

/**
 * Container label for a materialized java-analyzer library file (`jar › pkg` or `module › pkg`),
 * or `null` for ordinary files. Kicks off a background origin lookup on a cache-path miss.
 */
export function materializedLibraryContainer(path: string): string | null {
  const cached = useLibrarySourceOrigins.getState().byPath[path];
  if (cached) return sourceOriginContainer(cached);
  if (cached === undefined && isJavaAnalyzerCachePath(path)) {
    void requestLibrarySourceOrigin(path);
    return javaAnalyzerCacheFallbackPackage(path);
  }
  return null;
}

/** React hook returning the cached `LibrarySourceOrigin` for a materialized Java library file. */
export function useLibrarySourceOrigin(path: string | null | undefined, enabled = true): LibrarySourceOrigin | null {
  const candidate = enabled && isMaterializedJavaCandidate(path);
  const entry = useLibrarySourceOrigins((s) => (candidate ? s.byPath[path] : null));
  const version = useLibrarySourceOrigins((s) => (candidate ? s.version : 0));
  useEffect(() => {
    if (candidate && entry === undefined) void requestLibrarySourceOrigin(path);
  }, [candidate, path, entry, version]);
  return entry ?? null;
}

/** Resets cached origins (for tests). */
export function resetLibrarySourceOrigins(): void {
  inFlight.clear();
  useLibrarySourceOrigins.setState({ byPath: {}, version: 0, mappedBreakpoints: {} });
}
