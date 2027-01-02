/**
 * IDEA's "Load Maven Changes" / "Load Gradle Changes": a build file of a loaded project whose
 * change left the imported model stale (or has unsaved edits in the editor) offers the reload
 * above the editor. The action runs the same reload as the build tool window's banner.
 */
import { useDocMeta, type DocMeta } from "@/editor/core/model/docMeta";
import type { GradleModel, MavenProject } from "@/platform/ipc";
import { isAbsolutePath } from "@/platform/paths";
import { hostOs } from "@/platform/remote";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { syncSbt, syncTool, useBuild, type BuildState } from "./store";

const GRADLE_SETTINGS = ["settings.gradle", "settings.gradle.kts"];
const GRADLE_STATIC_INPUTS = ["gradle.properties", "gradle/wrapper/gradle-wrapper.properties"];

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

function foldPath(path: string): string {
  const normalized = normalizePath(path);
  return hostOs() === "windows" ? normalized.toLowerCase() : normalized;
}

function resolveUnder(root: string | null, dirOrRel: string): string | null {
  if (dirOrRel && isAbsolutePath(dirOrRel)) return normalizePath(dirOrRel);
  if (!root) return null;
  const base = normalizePath(root);
  const rel = dirOrRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!rel) return base;
  return base === "/" ? `/${rel}` : `${base}/${rel}`;
}

function relativeTo(base: string, path: string): string | null {
  const fBase = foldPath(base);
  const fPath = foldPath(path);
  const prefix = fBase === "/" ? "/" : `${fBase}/`;
  if (!fPath.startsWith(prefix)) return null;
  return fPath.slice(prefix.length);
}

function isMavenOptionPath(projects: readonly MavenProject[], root: string | null, path: string): boolean {
  const fPath = foldPath(path);
  if (!/\/\.mvn\/(?:maven\.config|jvm\.config|extensions\.xml)$/.test(fPath)) return false;
  const idx = fPath.lastIndexOf("/.mvn/");
  const dir = fPath.slice(0, idx) || "/";
  return projects.some((p) => {
    const base = p.projectRoot ?? root;
    if (base && dir === foldPath(base)) return true;
    const full = resolveUnder(base, p.pom);
    if (!full) return false;
    const slash = full.lastIndexOf("/");
    return slash >= 0 && dir === foldPath(full.slice(0, slash) || "/");
  });
}

function isMavenBuildPath(projects: readonly MavenProject[], root: string | null, path: string): boolean {
  const fPath = foldPath(path);
  const matchesPom = projects.some((p) => {
    const full = resolveUnder(p.projectRoot ?? root, p.pom);
    return full !== null && foldPath(full) === fPath;
  });
  return matchesPom || isMavenOptionPath(projects, root, path);
}

function hasPendingPath(saves: ReadonlyMap<string, number>, match: (p: string) => boolean): boolean {
  if (!saves.size) return false;
  for (const p of saves.keys()) if (match(p)) return true;
  return false;
}

function hasDirtyPath(docs: Record<string, DocMeta>, match: (p: string) => boolean): boolean {
  for (const p in docs) if (docs[p]?.dirty && match(p)) return true;
  return false;
}

function isIncludedGradleInput(dir: string, path: string): boolean {
  const rel = relativeTo(dir, path);
  return rel !== null && (GRADLE_SETTINGS.includes(rel) || rel === "gradle.properties");
}

/** The Gradle build `path` (absolute) is a build script, settings file, or build input of, or null. */
export function gradleBuildOfScript(
  builds: readonly GradleModel[],
  root: string | null,
  path: string,
): GradleModel | null {
  const fPath = foldPath(path);
  let best: GradleModel | null = null;
  let bestLen = -1;
  for (const b of builds) {
    const base = resolveUnder(root, b.dir);
    if (!base) continue;
    const matchesProject = b.projects.some((p) => {
      if (p.buildFile) {
        const full = resolveUnder(root, p.buildFile);
        if (full !== null && foldPath(full) === fPath) return true;
      }
      if (p.build && p.build === p.path) {
        const incRoot = resolveUnder(root, p.dir);
        if (incRoot !== null && isIncludedGradleInput(incRoot, path)) return true;
      }
      return false;
    });
    const rel = relativeTo(base, path);
    const matchesInput =
      rel !== null &&
      (GRADLE_SETTINGS.includes(rel) ||
        GRADLE_STATIC_INPUTS.includes(rel) ||
        /^gradle\/[^/]+\.versions\.toml$/.test(rel));
    if ((matchesProject || matchesInput) && base.length > bestLen) {
      best = b;
      bestLen = base.length;
    }
  }
  return best;
}

type BannerTarget = "maven" | `gradle:${string}` | "sbt" | "clean" | null;

function bannerTarget(s: BuildState, docs: Record<string, DocMeta>, path: string): BannerTarget {
  const m = s.model?.maven;
  if (m && m.syncedAt !== null && !s.syncing.maven && isMavenBuildPath(m.projects, s.root, path)) {
    const match = (p: string) => isMavenBuildPath(m.projects, s.root, p);
    return m.stale || hasPendingPath(s.pendingBuildSaves, match) || hasDirtyPath(docs, match) ? "maven" : "clean";
  }
  if (!s.syncing.gradle) {
    const builds = s.model?.gradle ?? [];
    const build = gradleBuildOfScript(builds, s.root, path);
    if (build && build.syncedAt !== null) {
      const match = (p: string) => gradleBuildOfScript(builds, s.root, p)?.dir === build.dir;
      return build.stale || hasPendingPath(s.pendingBuildSaves, match) || hasDirtyPath(docs, match)
        ? `gradle:${build.dir}`
        : "clean";
    }
  }
  if (!s.sbtSyncing) {
    const build = (s.model?.sbt ?? []).find((b) => b.syncedAt !== null && isSbtBuildFile(b.dir, s.root, path));
    if (build) {
      const match = (p: string) => isSbtBuildFile(build.dir, s.root, p);
      return build.stale || hasPendingPath(s.pendingBuildSaves, match) || hasDirtyPath(docs, match) ? "sbt" : "clean";
    }
  }
  return null;
}

/** The reload notice for `path`, or null when it is not a build file of a loaded, changed project. */
export function useBuildReloadBanner(path: string): EditorBanner | null {
  const fromBuild = useBuild((s) => bannerTarget(s, useDocMeta.getState(), path));
  const target = useDocMeta((docs) => (fromBuild === null ? null : bannerTarget(useBuild.getState(), docs, path)));
  if (!target || target === "clean") return null;
  if (target === "maven")
    return {
      text: "Build files changed since the last reload",
      icon: "maven-load-changes",
      actions: [{ label: "Load Maven Changes", run: () => void syncTool("maven") }],
    };
  if (target.startsWith("gradle:"))
    return {
      text: "Build files changed since the last reload",
      icon: "gradle-load-changes",
      actions: [{ label: "Load Gradle Changes", run: () => void syncTool("gradle", target.slice("gradle:".length)) }],
    };
  return {
    text: "Build files changed since the last reload",
    icon: "sbt-load-changes",
    actions: [{ label: "Load sbt Changes", run: () => void syncSbt() }],
  };
}

/** Whether `path` (absolute) is a file sbt reads for the build in `dir`: `*.sbt`, `project/*.scala`. */
export function isSbtBuildFile(dir: string, root: string | null, path: string): boolean {
  const base = resolveUnder(root, dir);
  if (!base) return false;
  const rel = relativeTo(base, path);
  if (rel === null) return false;
  if (!rel.includes("/")) return rel.endsWith(".sbt");
  const name = rel.startsWith("project/") ? rel.slice("project/".length) : null;
  return !!name && !name.includes("/") && name !== "metals.sbt" && /\.(?:sbt|scala)$|^build\.properties$/.test(name);
}

/** Adds the reload banner above the build files of a stale Maven or Gradle project. */
export function registerBuildReloadBanner(): () => void {
  return registerEditorBanner({ id: "buildTools.loadChanges", order: 25, useBanner: useBuildReloadBanner });
}
