import { choosePaths } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands, type Profile } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { treeNotice } from "./model";
import { addSnapshot } from "./store";

/** A directory of V8 `.cpuprofile` files recorded by another feature (the debugger, for a page). */
interface CpuProfiles {
  /** What was profiled: the snapshot's name. */
  name: string;
  dir: string;
  /** The project root, which tells the project's frames from library ones. */
  root: string;
  /** What recorded the profile, shown in the snapshot's header (default: `node --cpu-prof`). */
  profiler?: string;
}

function isCpuProfiles(arg: unknown): arg is CpuProfiles {
  const a = arg as Partial<CpuProfiles> | null | undefined;
  return (
    typeof a?.name === "string" &&
    typeof a.dir === "string" &&
    typeof a.root === "string" &&
    (a.profiler === undefined || typeof a.profiler === "string")
  );
}

/** Opens the recording as a snapshot in the Profiler tool window (`profiler.showCpuProfiles`). */
export async function showCpuProfiles(arg: unknown): Promise<void> {
  if (!isCpuProfiles(arg)) return;
  try {
    const profile = await call(commands.profilerCollect({ kind: "cpuProfiles", dir: arg.dir, root: arg.root }));
    addSnapshot(arg.name, arg.profiler ? { ...profile, profiler: arg.profiler } : profile);
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "No CPU profile to show",
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  showProfiler();
}

function showProfiler() {
  try {
    toolWindowService().show("profiler", true);
  } catch {
    // No workbench (tests).
  }
}

// `.pstat` is what PyCharm saves; other names (`profile.out`) open through "All files".
const SNAPSHOT_EXTENSIONS = ["cpuprofile", "pstats", "pstat", "prof", "jfr"];

/** A Java Flight Recorder recording, which opens in the Profiler instead of an editor tab. */
export const isJfrPath = (path: string) => path.toLowerCase().endsWith(".jfr");

/**
 * A file the Profiler offers to open: a V8 `.cpuprofile`, a cProfile `.pstats` / `.pstat` / `.prof`,
 * or a Java Flight Recorder `.jfr` recording.
 */
export const isSnapshotPath = (path: string) =>
  SNAPSHOT_EXTENSIONS.includes(path.split(".").pop()?.toLowerCase() ?? "");

/** The paths to open: the action's arg (a path or paths), else the ones picked in a file dialog. */
async function snapshotPaths(arg: unknown): Promise<string[]> {
  if (typeof arg === "string") return [arg];
  if (Array.isArray(arg)) return arg.filter((p): p is string => typeof p === "string");
  return choosePaths({
    directory: false,
    title: tx("Open Snapshot"),
    filters: [
      { name: tx("Profiler snapshots"), extensions: SNAPSHOT_EXTENSIONS },
      { name: tx("All files"), extensions: ["*"] },
    ],
  });
}

/**
 * Opens snapshot files (`node --cpu-prof`, Chrome DevTools, cProfile, JFR), each as its own snapshot.
 * A JFR recording with CPU and allocation samples opens as two snapshots, CPU first.
 */
export async function openSnapshotFiles(arg: unknown): Promise<void> {
  const root = useProject.getState().project?.root ?? null;
  let opened = false;
  for (const path of await snapshotPaths(arg)) {
    const name = path.split(/[/\\]/).pop() ?? path;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one snapshot per file, in the order picked
      const profile = await call(commands.profilerCollect({ kind: "snapshotFile", path, root, mode: null }));
      // oxlint-disable-next-line no-await-in-loop -- the second view of the same file
      const allocations = await allocationsOf(profile, path, root);
      if (allocations) addSnapshot(name, allocations, null, `${path}#allocations`);
      addSnapshot(name, profile, treeNotice(profile), path);
      opened = true;
    } catch (e) {
      notifications().notify({
        group: "run",
        level: "error",
        title: "Cannot open the profiler snapshot",
        body: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (opened) showProfiler();
}

/** The allocation samples of a JFR recording that opened with its CPU samples; null when it has none. */
async function allocationsOf(profile: Profile, path: string, root: string | null): Promise<Profile | null> {
  if (profile.profiler !== "JFR" || profile.mode !== "cpu") return null;
  return call(commands.profilerCollect({ kind: "snapshotFile", path, root, mode: "allocations" })).catch(() => null);
}
