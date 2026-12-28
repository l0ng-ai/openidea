/** The Maven and Gradle modules a Java tool (JShell Console, Generate Javadoc) can work on. */
import type { BuildModel } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { buildPresentation } from "@/platform/projectPresentation";

export interface JvmModule {
  /** Project-relative directory (`""`: the project root), absolute outside the project. */
  dir: string;
  name: string;
}

/** The modules with classes of their own; `pom` packaging only groups modules, so it is left out when others exist. */
export function jvmModules(model: BuildModel, projectName: string): JvmModule[] {
  const { modules, moduleNames } = buildPresentation(model);
  const poms = new Set((model.maven?.projects ?? []).filter((p) => p.packaging === "pom").map((p) => p.dir));
  const all = [...modules.keys()].map((dir) => ({
    dir,
    name: moduleNames?.get(dir) ?? (dir ? basename(dir) : projectName),
  }));
  const withClasses = all.filter((m) => !poms.has(m.dir) || modules.get(m.dir) === "gradle");
  return withClasses.length ? withClasses : all;
}

/**
 * The module of `file` (project-relative), or null when the user has to choose: no file is open, or it
 * belongs to the root of a multi-module build without being one of its sources.
 */
export function moduleOf(file: string | null, modules: readonly JvmModule[]): JvmModule | null {
  if (modules.length === 1) return modules[0]!;
  if (file === null) return null;
  const owner = modules
    .filter((m) => m.dir && file.startsWith(m.dir + "/"))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return owner;
  return file.startsWith("src/") ? (modules.find((m) => !m.dir) ?? null) : null;
}
