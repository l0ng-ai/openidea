/**
 * The Android modules of the last Gradle sync and their build variants (`ide_build::android`),
 * shared by the Build Variant chooser, the project tree's project type and later Android run
 * and test configurations. Reloaded when the project or its roots change (a sync, a variant switch).
 */
import { create } from "zustand";
import { setContext } from "./context";
import { call, commands, isTauri, onIdeEvent, type AndroidModule } from "./ipc";
import { useProject } from "./project";

/** Device source of this computer's adb server (always enabled). */
export const LOCAL_ADB_SOURCE = "local";
/** Run-config environment variable carrying the chosen device's adb source. */
export const ADB_SOURCE_ENV = "OPENIDEA_ADB_SOURCE";

/**
 * Unique device key for the device chooser. Local devices keep their serial/`avd:` id;
 * remote-source devices are prefixed with `remote:<id>|` so identical serials on two adb
 * servers stay distinct.
 */
export function androidDeviceKey(source: string | null | undefined, serial: string): string {
  const s = (source ?? "").trim();
  return s && s !== LOCAL_ADB_SOURCE ? `${s}|${serial}` : serial;
}

/** The adb source and raw serial/AVD id behind a device key. */
export function splitAndroidDeviceKey(key: string): { source: string; id: string } {
  const i = key.indexOf("|");
  if (i > 0 && key.slice(0, i).startsWith("remote:")) {
    return { source: key.slice(0, i), id: key.slice(i + 1) };
  }
  return { source: LOCAL_ADB_SOURCE, id: key };
}

/** The adb source of a device key (`local` or `remote:<id>`). */
export const androidSourceOf = (key: string): string => splitAndroidDeviceKey(key).source;

interface AndroidState {
  modules: AndroidModule[];
}

const NONE: AndroidModule[] = [];
export const useAndroidModules = create<AndroidState>(() => ({ modules: NONE }));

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
      if (s.project?.root === prev.project?.root) return;
      // Another project's modules (and `androidProject`) must not show while this one's load.
      update(NONE);
      void loadAndroidModules();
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
