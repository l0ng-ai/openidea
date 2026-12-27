/**
 * Run with Profiler (IDEA's "Profile" executor): samples a run with an external
 * profiler and shows the snapshot as a flame graph, call tree and method list.
 */
import { lazyComponent } from "@/ui";
import { executeAction, registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import {
  registerEditorBanner,
  registerExternalFileOpenHandler,
  registerMenuGroup,
  registerRunExecutor,
  registerToolWindow,
  type EditorBanner,
} from "@/workbench/contributions";
import { isJfrPath, isSnapshotPath, openSnapshotFiles, showCpuProfiles } from "./cpuProfiles";
import { profilerExecutor } from "./executor";
import { resetProfiler } from "./store";

const ProfilerHeaderActions = lazyComponent(() => import("./ProfilerView").then((m) => m.ProfilerHeaderActions));
const ProfilerTabs = lazyComponent(() => import("./ProfilerView").then((m) => m.ProfilerTabs));
const ProfilerView = lazyComponent(() => import("./ProfilerView").then((m) => m.ProfilerView));

// cProfile snapshots are binary: they open in the hex viewer, which shows no banners.
function useCpuProfileBanner(path: string): EditorBanner | null {
  if (!path.toLowerCase().endsWith(".cpuprofile")) return null;
  return {
    text: "This file is a V8 CPU profile",
    icon: "profile",
    actions: [{ label: "Open in Profiler", run: () => void openSnapshotFiles(path) }],
  };
}

export function activate(): () => void {
  const disposers: Array<() => void> = [
    registerRunExecutor(profilerExecutor("cpu")),
    registerRunExecutor(profilerExecutor("allocations")),
    registerRunExecutor(profilerExecutor("liveObjects")),
    registerToolWindow({
      id: "profiler",
      title: "Profiler",
      icon: "toolwindow-profiler",
      anchor: "bottom",
      stripe: "onUse",
      order: 25,
      component: ProfilerView,
      headerContent: ProfilerTabs,
      headerActions: ProfilerHeaderActions,
    }),
    registerEditorBanner({ id: "profiler.cpuProfile", order: 30, useBanner: useCpuProfileBanner }),
    // A recording is binary: opening one (Project view, Go to File, File › Open, a drop) shows it
    // in the Profiler rather than the hex viewer. An application associated with `.jfr` (JDK Mission
    // Control) in Settings › Editor › File Types still wins.
    registerExternalFileOpenHandler({
      id: "profiler.jfr",
      order: 40,
      matches: isJfrPath,
      open: async (path) => {
        await openSnapshotFiles(path);
        return true;
      },
    }),
    registerMenuGroup({
      id: "profiler.openInProfiler",
      menus: ["projectView", "editor", "editorTab"],
      order: 45,
      items: (_menu, { paths, dirs }) =>
        paths.length && paths.every((p, i) => !dirs?.[i] && isSnapshotPath(p))
          ? [{ kind: "action", action: "profiler.openInProfiler", arg: paths }]
          : [],
    }),
    registerActions([
      {
        id: "run.profile",
        title: "Profile",
        description: "Run the selected configuration under a sampling profiler",
        category: "Run",
        icon: "profile",
        when: "projectOpen",
        keywords: ["profiler", "flame graph", "cpu", "jfr", "flight recorder"],
        run: () => executeAction("run.withExecutor", { executor: "profiler" }).then(() => undefined),
      },
      {
        id: "profiler.showCpuProfiles",
        title: "Show CPU Profile",
        description:
          "Opens the V8 .cpuprofile files of a directory as a snapshot (arg: { name, dir, root, profiler? }).",
        category: "Run",
        icon: "profile",
        hidden: true,
        run: ({ arg }) => showCpuProfiles(arg),
      },
      {
        id: "profiler.openSnapshot",
        title: "Open Snapshot…",
        description:
          "Open V8 .cpuprofile files (node --cpu-prof, Chrome DevTools), cProfile .pstats / .prof files or Java Flight Recorder .jfr recordings in the Profiler",
        category: "Profiler",
        icon: "profile",
        when: "projectOpen",
        keywords: ["cpuprofile", "pstats", "cprofile", "jfr", "flight recorder", "profiler", "snapshot", "flame graph"],
        run: () => openSnapshotFiles(undefined),
      },
      {
        id: "profiler.openInProfiler",
        title: "Open in Profiler",
        description: "Open the selected .cpuprofile, .pstats, .prof or .jfr files as Profiler snapshots",
        category: "Profiler",
        icon: "profile",
        hidden: true,
        when: "projectOpen",
        run: ({ arg }) => (arg === undefined ? undefined : openSnapshotFiles(arg)),
      },
      {
        id: "run.profileAllocations",
        title: "Profile Allocations",
        description: "Run the selected configuration and record where it allocates memory",
        category: "Run",
        icon: "profile",
        when: "projectOpen",
        keywords: ["allocation", "memory", "async-profiler", "jfr"],
        run: () => executeAction("run.withExecutor", { executor: "profilerAllocations" }).then(() => undefined),
      },
      {
        id: "run.profileLiveObjects",
        title: "Profile Live Objects",
        description:
          "Run the selected configuration and record where the objects still alive when it stops were allocated",
        category: "Run",
        icon: "profile",
        when: "projectOpen",
        keywords: ["allocation", "live objects", "memory leak"],
        run: () => executeAction("run.withExecutor", { executor: "profilerLiveObjects" }).then(() => undefined),
      },
      {
        id: "run.profileContext",
        title: "Profile Context Configuration",
        description: "Profile the program or test in the active file",
        category: "Run",
        icon: "profile",
        when: "projectOpen",
        keywords: ["profiler", "flame graph"],
        run: ({ arg }) =>
          executeAction("run.withExecutor", { executor: "profiler", context: arg ?? true }).then(() => undefined),
      },
    ]),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) resetProfiler();
    }),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    resetProfiler();
  };
}
