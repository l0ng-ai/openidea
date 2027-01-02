/** Visible-file JVM presentation: one bounded IPC batch, shared cache and watcher. */
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { fileIconName, fileIconsForCode, useFileIconRevision, type IconName } from "./icons";
import { call, commands, isTauri, onIdeEvent, type ClassKind, type JvmPresentation } from "@/platform/ipc";
import { insideAnyOf } from "@/platform/paths";
import { basename, relativePath, useProject } from "@/platform/project";
import { effectivePomOf } from "@/platform/virtualDocs";
import { rootFor, type RootFolder } from "@/platform/languageSettings";
import { useDetectedRoots, useEffectiveRoots, useProjectRoots, type AttachedProject } from "@/platform/projectRoots";
import { useProjectPresentation } from "@/platform/projectPresentation";
import { projectScopeForPath } from "./folderPresentation";

const JVM = /\.(java|kt|class)$/;
const MAX_CACHE = 4096;
const pending = new Map<string, number>();
const visible = new Map<string, number>();
const versions = new Map<string, number>();
const mtimes = new Map<string, number>();
type Entry = JvmPresentation & { bases?: string[] };
const cache = create<{ entries: ReadonlyMap<string, Entry | null> }>(() => ({ entries: new Map() }));
// The first request for a leaf doesn't know which changes can invalidate it until IPC returns.
const changedBases = new Set<string>();
let indexGeneration = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let epoch = 0;
let dispose: (() => void) | undefined;
let users = 0;

function enqueue(path: string) {
  if (!JVM.test(path) || cache.getState().entries.has(path) || !isTauri()) return;
  pending.set(path, versions.get(path) ?? 0);
  if (!running && !timer)
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, 0);
}
async function flush() {
  if (running) return;
  const batch = [...pending].filter(([p]) => visible.has(p)).slice(0, 64);
  pending.clear();
  if (!batch.length) return;
  running = true;
  const gen = epoch;
  const index = indexGeneration;
  changedBases.clear();
  try {
    const results = await call(commands.jvmFilePresentations(batch.map(([p]) => p)));
    if (gen !== epoch) return;
    const entries = new Map(cache.getState().entries);
    for (const [path, version] of batch) {
      if ((versions.get(path) ?? 0) !== version) continue;
      const result = results.find((r) => r.path === path);
      const bases = result?.bases;
      if (bases?.length && (index !== indexGeneration || bases.some((base) => changedBases.has(base)))) {
        enqueue(path);
        continue;
      }
      entries.delete(path);
      entries.set(path, result ? { ...result.presentation, bases } : null);
    }
    while (entries.size > MAX_CACHE) entries.delete(entries.keys().next().value!);
    cache.setState({ entries });
  } catch {
    if (gen === epoch) {
      const entries = new Map(cache.getState().entries);
      for (const [path, version] of batch) if ((versions.get(path) ?? 0) === version) entries.set(path, null);
      cache.setState({ entries });
    }
  } finally {
    running = false;
    for (const path of versions.keys()) if (!visible.has(path)) versions.delete(path);
    // Requests that arrived during IPC stay bounded to the mounted consumers.
    for (const p of visible.keys()) if (!batch.some(([b]) => b === p)) enqueue(p);
    if (pending.size && !timer)
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, 0);
  }
}

export function invalidateFilePresentations(paths: readonly string[], reindexed = false) {
  const names = new Set(paths.filter((path) => JVM.test(path)).map((path) => basename(path).replace(JVM, "")));
  if (running) for (const name of names) changedBases.add(name);
  if (reindexed) indexGeneration++;
  const entries = new Map(cache.getState().entries);
  const isChanged = insideAnyOf(paths);
  for (const key of new Set([...entries.keys(), ...visible.keys()])) {
    const bases = entries.get(key)?.bases;
    const changed = bases?.some((base) => reindexed || names.has(base));
    if (!changed && !isChanged(key)) continue;
    entries.delete(key);
    versions.set(key, (versions.get(key) ?? 0) + 1);
  }
  cache.setState({ entries });
  for (const p of visible.keys()) enqueue(p);
}
function mount(path: string) {
  if (!JVM.test(path)) return () => {};
  if (users++ === 0) {
    cache.setState({ entries: new Map() });
    mtimes.clear();
    // A lookup can race the initial scan or the indexing of a newly created base.
    let scanning = true;
    const created = new Set<string>();
    const fs = onIdeEvent("fsChanged", (e) => {
      for (const path of e.created) {
        if (scanning) break;
        if (JVM.test(path)) created.add(path);
        if (created.size >= MAX_CACHE) scanning = true;
      }
      invalidateFilePresentations([...e.created, ...e.modified, ...e.removed]);
    });
    const index = onIdeEvent("indexState", (e) => {
      if (!e.indexing && (scanning || created.size)) {
        invalidateFilePresentations(scanning ? [] : [...created], scanning);
        created.clear();
      }
      scanning = e.indexing;
    });
    const project = useProject.subscribe((s, prev) => {
      if (s.project === prev.project) return;
      epoch++;
      scanning = true;
      created.clear();
      versions.clear();
      pending.clear();
      cache.setState({ entries: new Map() });
    });
    dispose = () => {
      fs();
      index();
      project();
    };
  }
  visible.set(path, (visible.get(path) ?? 0) + 1);
  enqueue(path);
  return () => {
    const count = (visible.get(path) ?? 1) - 1;
    if (count) visible.set(path, count);
    else {
      visible.delete(path);
      pending.delete(path);
    }
    if (--users === 0) {
      epoch++;
      pending.clear();
      dispose?.();
    }
  };
}

const JAVA_KINDS: Record<NonNullable<JvmPresentation["kind"]>, IconName> = {
  class: "class",
  abstractClass: "class-abstract",
  interface: "interface",
  enum: "enum",
  record: "record",
  annotation: "annotation",
  exception: "exception",
  object: "kotlin-object",
};

/** Icon of a class file's declared type, read from its access flags (External Libraries). */
export function classKindIcon(kind: ClassKind | null): IconName | null {
  return kind ? JAVA_KINDS[kind] : null;
}

/** Kotlin has no record or exception icon: IDEA draws those declarations as plain classes. */
const KOTLIN_KINDS: Record<NonNullable<JvmPresentation["kind"]>, IconName> = {
  class: "kotlin-class",
  abstractClass: "kotlin-class-abstract",
  interface: "kotlin-interface",
  enum: "kotlin-enum",
  record: "kotlin-class",
  annotation: "kotlin-annotation",
  exception: "kotlin-class",
  object: "kotlin-object",
};

/** The code element icon of a Java/Kotlin file, or null when it has none (no declaration, not loaded yet). */
function codeIcon(
  path: string,
  info: JvmPresentation | null | undefined,
  roots: readonly RootFolder[],
  root: string | null,
): IconName | null {
  if (!info?.kind) return null;
  const name = basename(path);
  const role = root ? rootFor(roots, relativePath(root, path))?.kind : null;
  if (info.springBoot) return "spring-boot";
  if (info.kind === "exception" && name.endsWith(".java")) return "exception";
  if (/(Tests?|[a-z\d]IT)\.(java|kt)$/.test(name) || role === "test") return "jvm-test";
  const kind: Record<NonNullable<JvmPresentation["kind"]>, IconName> = /\.kt$/.test(name) ? KOTLIN_KINDS : JAVA_KINDS;
  return kind[info.kind];
}

export function presentationIcon(
  path: string,
  info: JvmPresentation | null | undefined,
  roots: readonly RootFolder[],
  root: string | null,
  spring: boolean,
): IconName {
  if (effectivePomOf(path)) return "file-maven";
  const name = basename(path);
  const role = root ? rootFor(roots, relativePath(root, path))?.kind : null;
  const config = /^(application|bootstrap).*\.(yml|yaml|properties)$/.exec(name);
  if (config && (spring || role === "resources" || role === "testResources"))
    return config[2] === "properties" ? "spring-config-properties" : "spring-config-yaml";
  const code = codeIcon(path, info, roots, root);
  return code && !fileIconsForCode() ? code : fileIconName(name, path);
}

/** The code element icon, as a corner badge, while the file icon theme's icon stands in for it. */
export function presentationBadge(
  path: string,
  info: JvmPresentation | null | undefined,
  roots: readonly RootFolder[],
  root: string | null,
): IconName | null {
  return fileIconsForCode() ? codeIcon(path, info, roots, root) : null;
}

export function useJvmPresentation(path: string, mtime?: number | null) {
  useEffect(() => (path ? mount(path) : undefined), [path]);
  // Directory refresh metadata also invalidates results if a watcher event was missed.
  useEffect(() => {
    if (mtime != null && JVM.test(path)) {
      const previous = mtimes.get(path);
      mtimes.set(path, mtime);
      if (previous !== undefined && previous !== mtime) invalidateFilePresentations([path]);
      if (mtimes.size > MAX_CACHE) mtimes.delete(mtimes.keys().next().value!);
    }
  }, [path, mtime]);
  return cache((s) => s.entries.get(path));
}

const EMPTY_ATTACHED: AttachedProject[] = [];

export function useFilePresentation(path: string, mtime?: number | null) {
  useFileIconRevision();
  const info = useJvmPresentation(path, mtime);
  const roots = useEffectiveRoots();
  const detected = useDetectedRoots();
  const root = useProject((s) => s.project?.root ?? null);
  const attached = useProjectRoots((s) => (s.root === root ? s.attached : EMPTY_ATTACHED));
  const build = useProjectPresentation();
  const scope = useMemo(
    () => projectScopeForPath(path, root, roots, detected, attached),
    [path, root, roots, detected, attached],
  );
  const icon = presentationIcon(path, info, scope.ownerRoots, scope.ownerRoot, build.spring);
  return {
    icon,
    runnable: !!info?.runnable && icon !== "spring-boot" && icon !== "jvm-test",
    deprecated: !!info?.deprecated,
  };
}

/** Tab strips resolve their mounted file tabs through the same batch as tree rows. */
export function useFilePresentations(paths: readonly string[]) {
  const key = JSON.stringify(paths);
  useEffect(() => {
    const disposers = (JSON.parse(key) as string[]).map(mount);
    return () => disposers.forEach((dispose) => dispose());
  }, [key]);
  const entries = cache((s) => s.entries);
  const iconRevision = useFileIconRevision();
  const roots = useEffectiveRoots();
  const detected = useDetectedRoots();
  const root = useProject((s) => s.project?.root ?? null);
  const attached = useProjectRoots((s) => (s.root === root ? s.attached : EMPTY_ATTACHED));
  const build = useProjectPresentation();
  return useMemo(
    () =>
      new Map(
        (JSON.parse(key) as string[]).map((path) => {
          const scope = projectScopeForPath(path, root, roots, detected, attached);
          return [
            path,
            {
              icon: presentationIcon(path, entries.get(path), scope.ownerRoots, scope.ownerRoot, build.spring),
              deprecated: !!entries.get(path)?.deprecated,
            },
          ];
        }),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- iconRevision: the file icon theme changed
    [key, entries, roots, detected, attached, root, build.spring, iconRevision],
  );
}
