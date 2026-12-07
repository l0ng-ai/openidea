/**
 * IDEA's "Load Maven Changes" / "Load Gradle Changes": a build file of a loaded project whose
 * change left the imported model stale offers the reload above the editor. The action runs the
 * same reload as the build tool window's banner.
 */
import type { GradleModel } from "@/platform/ipc";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { mavenPomAtPath } from "./model";
import { syncSbt, syncTool, useBuild } from "./store";

const GRADLE_SETTINGS = ["settings.gradle", "settings.gradle.kts"];

/** The Gradle build `path` (absolute) is a build or settings script of, or null. */
export function gradleBuildOfScript(
  builds: readonly GradleModel[],
  root: string | null,
  path: string,
): GradleModel | null {
  if (!root) return null;
  const rel = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
  if (rel === null) return null;
  return (
    builds.find(
      (b) =>
        GRADLE_SETTINGS.some((name) => rel === (b.dir ? `${b.dir}/${name}` : name)) ||
        b.projects.some((p) => p.buildFile === rel),
    ) ?? null
  );
}

/** The reload notice for `path`, or null when it is not a build file of a loaded, stale project. */
export function useBuildReloadBanner(path: string): EditorBanner | null {
  // `stale` is set once the model was imported (`syncedAt`) and a build file changed since.
  const maven = useBuild((s) => {
    const m = s.model?.maven;
    return (
      !!m && m.syncedAt !== null && m.stale && !s.syncing.maven && mavenPomAtPath(m.projects, s.root, path) !== null
    );
  });
  const gradleDir = useBuild((s) => {
    const build = gradleBuildOfScript(s.model?.gradle ?? [], s.root, path);
    return build && build.syncedAt !== null && build.stale && !s.syncing.gradle ? build.dir : null;
  });
  const sbtStale = useBuild(
    (s) =>
      !s.sbtSyncing &&
      (s.model?.sbt ?? []).some((b) => b.syncedAt !== null && b.stale && isSbtBuildFile(b.dir, s.root, path)),
  );
  if (maven)
    return {
      text: "Build files changed since the last reload",
      icon: "maven-load-changes",
      actions: [{ label: "Load Maven Changes", run: () => void syncTool("maven") }],
    };
  if (gradleDir !== null)
    return {
      text: "Build files changed since the last reload",
      icon: "gradle-load-changes",
      actions: [{ label: "Load Gradle Changes", run: () => void syncTool("gradle", gradleDir) }],
    };
  if (sbtStale)
    return {
      text: "Build files changed since the last reload",
      icon: "sbt-load-changes",
      actions: [{ label: "Load sbt Changes", run: () => void syncSbt() }],
    };
  return null;
}

/** Whether `path` (absolute) is a file sbt reads for the build in `dir`: `*.sbt`, `project/*.scala`. */
export function isSbtBuildFile(dir: string, root: string | null, path: string): boolean {
  if (!root) return false;
  const base = dir ? `${root}/${dir}/` : `${root}/`;
  if (!path.startsWith(base)) return false;
  const rel = path.slice(base.length);
  if (!rel.includes("/")) return rel.endsWith(".sbt");
  const name = rel.startsWith("project/") ? rel.slice("project/".length) : null;
  return !!name && !name.includes("/") && name !== "metals.sbt" && /\.(?:sbt|scala)$|^build\.properties$/.test(name);
}

/** Adds the reload banner above the build files of a stale Maven or Gradle project. */
export function registerBuildReloadBanner(): () => void {
  return registerEditorBanner({ id: "buildTools.loadChanges", order: 25, useBanner: useBuildReloadBanner });
}
