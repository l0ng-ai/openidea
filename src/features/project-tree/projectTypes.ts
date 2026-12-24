/** Bounded, read-only detection for project roots, including collapsed workspace members. */
import { initAndroidModules, useAndroidModules } from "@/platform/android";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { hasDotnetProjectReference } from "@/platform/dotnet";
import { detectProjectTypes, hasDotnetMarker, isProjectMarker, type ProjectType } from "@/ui/projectType";
import { useProjectTree } from "./store";

/** A Gradle root holding an Android module of the last sync is an Android project. */
function refine(root: string, type: ProjectType | null): ProjectType | null {
  if (type !== "gradle") return type;
  return useAndroidModules.getState().modules.some((m) => isSameOrInside(m.dir, root)) ? "android" : type;
}

async function detect(root: string) {
  const entries = await call(commands.fsReadDir(root));
  const files = new Set(
    entries.flatMap((e) => {
      const kind = e.kind === "symlink" ? e.targetKind : e.kind;
      return kind === "file" ? [e.name] : kind === "dir" ? [`${e.name}/`] : [];
    }),
  );
  const types = detectProjectTypes(files);
  let dotnet = hasDotnetMarker(files);
  // A `.sln` is only a .NET workspace marker when it lists a .NET language project: CMake's
  // Visual Studio generator writes native solutions of `.vcxproj` projects (#13292). A root
  // that already holds a `.cs`/`.fs`/`.vb` project is .NET regardless of any solution.
  const languageProject = [...files].some((name) => /\.(?:cs|fs|vb)proj$/i.test(name));
  const solutions = dotnet && !languageProject ? [...files].filter((name) => /\.slnx?$/i.test(name)) : [];
  if (dotnet && solutions.length) {
    dotnet = false;
    for (const name of solutions) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- stop at the first .NET solution found
        if (hasDotnetProjectReference(await call(commands.fsReadText(`${root}/${name}`)))) {
          dotnet = true;
          break;
        }
      } catch {
        dotnet = true; // An unreadable solution keeps the previous behaviour.
        break;
      }
    }
  }
  const known = dotnet ? types : types.filter((type) => type !== "dotnet");
  return { type: refine(root, known[0] ?? null), types: known, dotnet };
}

/**
 * Entry-name types of the directories the New menu asked about, member roots included.
 * An empty array says the directory carries no project markers; a missing entry is unknown.
 */
const menuTypes = new Map<string, ProjectType[]>();
/** Walk-up cap so a path outside every root cannot loop. */
const MENU_WALK_LIMIT = 32;

const parentDir = (path: string): string | null => {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : null;
};

/** A root's types: the menu cache's plural answer, else the store's first hit. */
function rootTypes(path: string): ProjectType[] | undefined {
  const cached = menuTypes.get(path);
  if (cached?.length) return cached;
  const single = useProjectTree.getState().projectTypes.get(path);
  return single ? [single] : cached;
}

/**
 * The types of the nearest directory at or above `path` that carries project markers: what the
 * New menu filters its templates with (`frontend/` by its own `package.json`, not the Go root
 * above it). Answers from warmed caches only; `undefined` when nothing is known here.
 */
export function menuProjectTypes(path: string | null | undefined): ProjectType[] | undefined {
  if (!path) return undefined;
  const { root, members } = useProjectTree.getState();
  if (!root) return undefined;
  const roots = members ?? [root];
  let p: string | null = path.replace(/\/+$/, "");
  for (let i = 0; p && i < MENU_WALK_LIMIT; i++) {
    if (roots.includes(p)) return rootTypes(p);
    const cached = menuTypes.get(p);
    if (!cached) return undefined;
    if (cached.length) return cached;
    p = parentDir(p);
  }
  return undefined;
}

/**
 * Detects what [`menuProjectTypes`] answers for `path`: each level up to the nearest
 * marker-bearing ancestor (member roots included), so the next menu opens without reads.
 */
export async function ensureMenuProjectType(path: string): Promise<void> {
  const { root, members } = useProjectTree.getState();
  if (!root) return;
  const roots = members ?? [root];
  let p: string | null = path.replace(/\/+$/, "");
  for (let i = 0; p && i < MENU_WALK_LIMIT; i++) {
    if (roots.includes(p)) {
      // The store keeps a first hit; the menu needs every marker the root carries.
      if (!menuTypes.has(p)) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- each level is read only when the level below carried no markers
          menuTypes.set(p, (await detect(p)).types);
        } catch {
          // An unreadable root stays unknown; the menu falls back to the store's first hit.
        }
      }
      return;
    }
    let cached = menuTypes.get(p);
    if (!cached) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- each level is read only when the level below carried no markers
        cached = (await detect(p)).types;
      } catch {
        cached = [];
      }
      menuTypes.set(p, cached);
    }
    if (cached.length) return;
    p = parentDir(p);
  }
}

export function initProjectTypes(): () => void {
  let reset: (() => void) | undefined;
  const load = () => {
    reset?.();
    menuTypes.clear();
    const { root, members } = useProjectTree.getState();
    if (!root || !isTauri()) return;
    const roots = members ?? [root];
    const pending = new Set(roots);
    const versions = new Map<string, number>();
    /** Per root: holds a .NET solution or project. Known for every root once each was read. */
    const dotnetRoots = new Map<string, boolean>();
    let active = 0;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pump = () => {
      while (!disposed && active < 4 && pending.size) {
        const path = pending.values().next().value!;
        pending.delete(path);
        const version = versions.get(path) ?? 0;
        active++;
        void detect(path)
          .catch(() => ({ type: null, types: [] as ProjectType[], dotnet: false }))
          .then(({ type, types, dotnet }) => {
            if (disposed || (versions.get(path) ?? 0) !== version) return;
            dotnetRoots.set(path, dotnet);
            menuTypes.set(path, types);
            const anyDotnet = dotnetRoots.size === roots.length ? [...dotnetRoots.values()].some(Boolean) : null;
            useProjectTree.setState((s) => {
              const patch: Partial<typeof s> = {};
              if (s.projectTypes.get(path) !== (type ?? undefined)) {
                const projectTypes = new Map(s.projectTypes);
                if (type) projectTypes.set(path, type);
                else projectTypes.delete(path);
                patch.projectTypes = projectTypes;
              }
              if (anyDotnet !== null && anyDotnet !== s.dotnet) patch.dotnet = anyDotnet;
              return Object.keys(patch).length ? patch : s;
            });
          })
          .finally(() => {
            active--;
            pump();
          });
      }
    };
    const events = onIdeEvent("fsChanged", (e) => {
      const paths = [...e.created, ...e.modified, ...e.removed];
      // A marker appearing in (or leaving) a directory changes what its own entries mark.
      for (const changed of paths) {
        const dir = parentDir(changed);
        if (dir) menuTypes.delete(dir);
      }
      for (const path of roots) {
        if (!paths.some((p) => p === path || (p.startsWith(`${path}/`) && isProjectMarker(p.slice(path.length + 1)))))
          continue;
        versions.set(path, (versions.get(path) ?? 0) + 1);
        pending.add(path);
      }
      if (!pending.size) return;
      clearTimeout(timer);
      timer = setTimeout(pump, 100);
    });
    reset = () => {
      disposed = true;
      clearTimeout(timer);
      events();
    };
    pump();
  };
  const project = useProjectTree.subscribe((s, prev) => {
    if (s.root !== prev.root || s.members !== prev.members) load();
  });
  const android = initAndroidModules();
  const synced = useAndroidModules.subscribe((s, prev) => {
    if (s.modules !== prev.modules) load();
  });
  load();
  return () => {
    project();
    synced();
    android();
    reset?.();
  };
}
