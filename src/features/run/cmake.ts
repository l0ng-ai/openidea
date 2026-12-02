import { buildTask } from "./buildTask";
import type { RunConfig } from "@/platform/ipc";

export function isCMakeBuild(config: RunConfig): boolean {
  return config.kind === "cmake" && ["-S", "--build"].includes(config.args[0] ?? "");
}

/** The selected target's build, including saved configurations and CTest. */
export function cmakeBuildId(config: RunConfig | undefined, configs: readonly RunConfig[]): string | null {
  if (!config) return null;
  if (isCMakeBuild(config)) {
    if (config.args[0] === "--build") return config.id;
    const build = configs.find((c) => c.id !== config.id && c.id === config.id.replace(/:configure$/, ":build"));
    return build && isCMakeBuild(build) ? build.id : null;
  }
  return (
    config.beforeLaunch
      ?.filter((task) => task.kind === "run" || task.kind === "build")
      .map((task) => configs.find((c) => c.id === task.target))
      .find((c) => c && isCMakeBuild(c))?.id ?? null
  );
}

export async function buildCMake(id: string, activate = false): Promise<string | null> {
  return buildTask("build.buildProject", { cmake: id, activate });
}

/** Param of a configure configuration whose build directory has no CMake File API reply yet. */
export const NEEDS_CONFIGURE = "cmakeNeedsConfigure";

const reloaded = new Set<string>();

/**
 * CLion reloads the CMake project on its own: the configure configurations whose build directory
 * CMake never described (`NEEDS_CONFIGURE`) run once in the background, after which the
 * project's executables and libraries are detected. A failed configure is not retried until its
 * command changes; the configurations only load in a trusted project.
 */
export function reloadCMakeProjects(
  root: string,
  configs: readonly RunConfig[],
  start: (config: RunConfig) => Promise<unknown>,
): void {
  for (const config of configs) {
    if (config.params?.[NEEDS_CONFIGURE] !== "true") continue;
    const key = JSON.stringify([root, config.id, config.command, config.args, config.env]);
    if (reloaded.has(key)) continue;
    reloaded.add(key);
    void start(config).catch(() => {});
  }
}
