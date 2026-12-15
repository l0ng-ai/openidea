/** Bounded, read-only detection for project roots, including collapsed workspace members. */
import { initAndroidModules, useAndroidModules } from "@/platform/android";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { detectProjectType, hasDotnetMarker, isProjectMarker, type ProjectType } from "@/ui/projectType";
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
  return { type: refine(root, detectProjectType(files)), dotnet: hasDotnetMarker(files) };
}

export function initProjectTypes(): () => void {
  let reset: (() => void) | undefined;
  const load = () => {
    reset?.();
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
          .catch(() => ({ type: null, dotnet: false }))
          .then(({ type, dotnet }) => {
            if (disposed || (versions.get(path) ?? 0) !== version) return;
            dotnetRoots.set(path, dotnet);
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
