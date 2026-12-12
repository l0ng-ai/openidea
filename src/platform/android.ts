/**
 * The Android modules of the last Gradle sync and their build variants (`ide_build::android`),
 * shared by the Build Variant chooser, the project tree's project type and later Android run
 * and test configurations. Reloaded when the project or its roots change (a sync, a variant switch).
 */
import { create } from "zustand";
import { setContext } from "./context";
import { call, commands, isTauri, onIdeEvent, type AndroidModule, type AndroidProcess } from "./ipc";
import { useProject } from "./project";

interface AndroidState {
  modules: AndroidModule[];
}

const NONE: AndroidModule[] = [];
export const useAndroidModules = create<AndroidState>(() => ({ modules: NONE }));

/** What Attach Debugger to Android Process lists and does: the run feature's answers to the debugger's dialog. */
export interface AndroidAttachSource {
  /** The online devices of the device chooser, the chosen one first. */
  devices: () => Promise<{ serial: string; name: string }[]>;
  /** Whether the process is one of this project's apps (the others are behind "Show all processes"). */
  ofProject: (process: AndroidProcess) => boolean;
  attach: (serial: string, process: AndroidProcess) => Promise<unknown>;
}

let generation = 0;

/** Keeps the old array when nothing changed, so subscribers only hear of real changes. */
function update(modules: AndroidModule[]) {
  // `androidProject`: the project has a module with build variants (the Build Variant actions' `when`).
  setContext(
    "androidProject",
    modules.some((m) => m.variants.length > 0),
  );
  const old = useAndroidModules.getState().modules;
  if (modules === old || JSON.stringify(modules) === JSON.stringify(old)) return;
  useAndroidModules.setState({ modules: modules.length ? modules : NONE });
}

export async function loadAndroidModules(): Promise<void> {
  const gen = ++generation;
  if (!useProject.getState().project || !isTauri()) {
    update(NONE);
    return;
  }
  try {
    const modules = await call(commands.androidModules());
    if (gen === generation) update(modules);
  } catch {
    if (gen === generation) update(NONE);
  }
}

let users = 0;
let dispose: (() => void) | null = null;

/** Keeps the modules in sync with the open project (reference-counted; returns a disposer). */
export function initAndroidModules(): () => void {
  if (users++ === 0) {
    void loadAndroidModules();
    const project = useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) void loadAndroidModules();
    });
    const roots = onIdeEvent("projectRootsChanged", () => void loadAndroidModules());
    dispose = () => {
      project();
      roots();
      generation++;
    };
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--users === 0) {
      dispose?.();
      dispose = null;
    }
  };
}

/** The module the title bar names: the first application, else the first module with build variants. */
export function mainAndroidModule(modules: readonly AndroidModule[]): AndroidModule | undefined {
  const withVariants = modules.filter((m) => m.variants.length > 0);
  return withVariants.find((m) => m.kind === "application") ?? withVariants[0];
}

/**
 * The `languages.android.buildVariants` map after choosing `variant` for `modules` (all modules
 * having it, for the "All modules" entry); modules lacking it keep their choice.
 */
export function chooseVariant(
  current: Readonly<Record<string, string>>,
  modules: readonly AndroidModule[],
  variant: string,
): Record<string, string> {
  const next = { ...current };
  for (const m of modules) if (m.variants.some((v) => v.name === variant)) next[m.path] = variant;
  return next;
}

/** Saves the variants for the project: its roots and tasks follow (`projectRootsChanged`). */
export async function saveBuildVariants(variants: Record<string, string>): Promise<void> {
  const project = useProject.getState().project;
  if (!project) return;
  const settings = await call(
    commands.settingsSet("project", "languages.android.buildVariants", JSON.stringify(variants)),
  );
  if (useProject.getState().project === project) useProject.setState({ settings });
}
