/**
 * Per-IDE-module runtime JDK version, from Project Structure settings. Used to pick the
 * applicable `META-INF/versions/<N>/module-info.class` of a multi-release JAR for the module
 * owning the `module-info.java` being navigated.
 */
import { setJavaRuntimeForPath } from "@/editor/api";
import { invalidateJavaModuleNavigation } from "@/editor/lsp/javaModuleNavigation";
import { javaMajorFromVersion } from "@/platform/javaModuleInfo";
import type { Sdk } from "@/platform/ipc";
import { relativeDir, useProject } from "@/platform/project";
import { useSdks } from "../settings/languages/api";
import type { ValidSettings } from "../settings/model/schema";
import { useSettingsDialog } from "../settings/model/staging";

/** Longest matching module key (project-relative directory) for `path`, or null. */
export function moduleKeyForPath(path: string, settings: ValidSettings, root: string | null): string | null {
  const modules = settings.projectStructure?.modules ?? {};
  if (!root || !path.startsWith(`${root}/`)) return null;
  const dir = relativeDir(root, path);
  let best: string | null = null;
  let bestLength = -1;
  for (const key of Object.keys(modules)) {
    const normalized = key === "." ? "" : key.replace(/^\/+|\/+$/g, "").replace(/\\/g, "/");
    if (dir !== normalized && !dir.startsWith(`${normalized}/`)) continue;
    if (normalized.length > bestLength) {
      best = key;
      bestLength = normalized.length;
    }
  }
  return best;
}

/** Feature version of a JDK home path, falling back to a detected SDK matching that home. */
export function jdkMajorFromHome(home: string, sdks: readonly Sdk[]): number | null {
  const segments = home.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i--) {
    const segment = segments[i]!;
    if (/(?:jdk|java|temurin|corretto|zulu|graal|openjdk|-\d|\.\d)/i.test(segment)) {
      const major = javaMajorFromVersion(segment);
      if (major !== null && major >= 8) return major;
    }
  }
  const normalized = home.replace(/\\/g, "/").replace(/\/+$/, "");
  const sdk = sdks.find((s) => {
    const candidate = (s.home ?? s.path).replace(/\\/g, "/").replace(/\/+$/, "");
    return candidate === normalized || normalized.startsWith(`${candidate}/`);
  });
  return sdk?.version ? javaMajorFromVersion(sdk.version) : null;
}

/** The runtime JDK feature version of the IDE module owning `path`, or null if unconfigured. */
export function javaRuntimeForFilePath(path: string): number | null {
  const { base, globalBase } = useSettingsDialog.getState();
  const settings = base ?? globalBase;
  const root = useProject.getState().project?.root ?? null;
  const modules = settings.projectStructure?.modules ?? {};
  const key = moduleKeyForPath(path, settings, root);
  const jdk =
    (key ? modules[key]?.jdk : "") || (settings.languages as { java?: { jdk?: string } } | undefined)?.java?.jdk;
  if (!jdk) return null;
  return jdkMajorFromHome(jdk, useSdks.getState().byKind.jdk ?? []);
}

/** Registers the per-path runtime JDK provider and invalidates module indexes on setting changes. */
export function installJavaRuntimeProvider(): () => void {
  const refresh = () => {
    setJavaRuntimeForPath(javaRuntimeForFilePath);
    invalidateJavaModuleNavigation();
  };
  refresh();
  const off = [useSettingsDialog.subscribe(refresh), useSdks.subscribe(refresh)];
  return () => {
    off.forEach((dispose) => dispose());
    setJavaRuntimeForPath(null);
  };
}
