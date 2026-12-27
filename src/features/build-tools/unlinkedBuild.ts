import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { canHoldJvmBuild, isSkippedProject } from "@/platform/projectFiles";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { gradleBuildOfScript } from "./reloadBanner";
import { linkGradleBuildFiles, linkSbtBuildFiles, setBuildSkipped, useBuild, type BuildState } from "./store";

const BUILD_FILE = /^(.*)\/(?:settings|build)\.gradle(?:\.kts)?$/;
const SETTINGS_FILES = ["settings.gradle", "settings.gradle.kts"];

/** The project-relative folder of the Gradle build script at `path` when no linked build has it. */
export function unlinkedGradleDir(s: BuildState, path: string): string | null {
  const project = useProject.getState().project;
  if (!s.model || s.loading || !s.root || project?.root !== s.root || project.workspace) return null;
  const folder = BUILD_FILE.exec(path)?.[1];
  if (folder === undefined || !`${folder}/`.startsWith(`${s.root}/`)) return null;
  const dir = folder.slice(s.root.length + 1);
  const builds = s.model.gradle ?? [];
  // Before its first sync a build may not know all its modules yet.
  const pending = builds.some((b) => b.syncedAt === null && (b.dir === "" || `${dir}/`.startsWith(`${b.dir}/`)));
  if (pending || !canHoldJvmBuild(dir) || dir.split("/").includes("buildSrc")) return null;
  return gradleBuildOfScript(builds, s.root, path) ? null : dir;
}

/** Links the build the script in `dir` belongs to: the nearest folder above with a settings script, else `dir`. */
async function load(path: string, dir: string) {
  const { root, model } = useBuild.getState();
  if (!root) return;
  const linked = new Set(model?.gradle?.map((b) => b.dir));
  const parts = dir ? dir.split("/") : [];
  // Nearest first, up to a linked build.
  const dirs = parts.map((_, i) => parts.slice(0, parts.length - i).join("/")).concat("");
  const end = dirs.findIndex((d) => linked.has(d));
  const candidates = (end < 0 ? dirs : dirs.slice(0, end)).flatMap((d) =>
    SETTINGS_FILES.map((f) => (d ? `${root}/${d}/${f}` : `${root}/${f}`)),
  );
  // A file that isn't there is an error.
  const kinds = await Promise.all(candidates.map((file) => call(commands.fsEntryKind(file)).catch(() => null)));
  const settings = candidates.find((_, i) => kinds[i] === "file");
  if (settings) return linkGradleBuildFiles(root, [settings]);
  return linkGradleBuildFiles(root, [path]);
}

function useUnlinkedGradleBanner(path: string): EditorBanner | null {
  const dir = useBuild((s) => unlinkedGradleDir(s, path));
  const skipped = useBuild((s) => s.settings.skippedBuilds);
  if (dir === null || isSkippedProject(dir, skipped)) return null;
  return {
    text: "This Gradle project is not loaded",
    actions: [
      { label: "Load Gradle Project", run: () => void load(path, dir) },
      { label: "Skip", run: () => setBuildSkipped(dir) },
    ],
  };
}

/** The project-relative folder of the `build.sbt` at `path` when no linked build has it or is above it. */
function unlinkedSbtDir(s: BuildState, path: string): string | null {
  const project = useProject.getState().project;
  if (!s.model || s.loading || !s.root || project?.root !== s.root || project.workspace) return null;
  if (!path.endsWith("/build.sbt") || !path.startsWith(`${s.root}/`)) return null;
  const dir = path.slice(s.root.length + 1, -"/build.sbt".length);
  // A project's own `build.sbt` belongs to the build above it.
  if ((s.model.sbt ?? []).some((b) => b.dir === "" || `${dir}/`.startsWith(`${b.dir}/`))) return null;
  return canHoldJvmBuild(dir) ? dir : null;
}

function useUnlinkedSbtBanner(path: string): EditorBanner | null {
  const root = useBuild((s) => s.root);
  const dir = useBuild((s) => unlinkedSbtDir(s, path));
  const skipped = useBuild((s) => s.settings.skippedBuilds);
  if (dir === null || !root || isSkippedProject(dir, skipped)) return null;
  return {
    text: "This sbt project is not loaded",
    actions: [
      { label: "Load sbt Project", run: () => void linkSbtBuildFiles(root, [path]) },
      { label: "Skip", run: () => setBuildSkipped(dir) },
    ],
  };
}

/** The banners above a Gradle or sbt build script no linked build has. */
export function registerUnlinkedBuilds(): () => void {
  const disposers = [
    registerEditorBanner({ id: "gradle.unlinkedBuild", order: 20, useBanner: useUnlinkedGradleBanner }),
    registerEditorBanner({ id: "sbt.unlinkedBuild", order: 20, useBanner: useUnlinkedSbtBanner }),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
