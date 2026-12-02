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

/** The configure configurations of the active profile (one per CMake project of the window). */
export function cmakeConfigureConfigs(configs: readonly RunConfig[]): RunConfig[] {
  return configs.filter(
    (c) => c.kind === "cmake" && ["-S", "--preset"].includes(c.args[0] ?? "") && c.params?.buildDir,
  );
}

/** The build directory of a configure configuration, absolute (`buildDir` may be relative to its `cwd`). */
export function cmakeBuildDirectory(config: RunConfig, root: string): string {
  const dir = config.params!.buildDir!.replace(/\\/g, "/");
  if (/^([A-Za-z]:\/|\/)/.test(dir)) return dir.replace(/\/+$/, "");
  const base = (config.cwd || root).replace(/\\/g, "/").replace(/\/+$/, "");
  return `${base}/${dir.replace(/^\.\//, "")}`.replace(/\/+$/, "");
}

/** Whether configure arguments set the build type (`-DCMAKE_BUILD_TYPE=…` or `-D CMAKE_BUILD_TYPE=…`). */
const setsBuildType = (args: readonly string[]) =>
  args.some(
    (a, i) => a.startsWith("-DCMAKE_BUILD_TYPE") || (a === "-D" && args[i + 1]?.startsWith("CMAKE_BUILD_TYPE")),
  );

/**
 * Reload CMake Project: configure the active profile again, which refreshes the targets and
 * `compile_commands.json`. With `resetCache` (Reset Cache and Reload Project), `reset` first deletes
 * the build directory's `CMakeCache.txt` and `CMakeFiles` and answers the build type the cache
 * held: a directory detected with a cache has none in its arguments, so the configure gets that one
 * back (Debug when there was none, as on a first configure). Returns how many CMake projects were
 * configured; a failed reset rejects, before anything is configured.
 */
export async function reloadCMakeProject(
  root: string,
  configs: readonly RunConfig[],
  start: (config: RunConfig) => Promise<unknown>,
  reset: (buildDir: string) => Promise<string>,
  resetCache = false,
): Promise<number> {
  const configures = cmakeConfigureConfigs(configs);
  const ready = resetCache
    ? await Promise.all(
        configures.map(async (config) => {
          const buildType = await reset(cmakeBuildDirectory(config, root));
          return config.args[0] === "-S" && !setsBuildType(config.args)
            ? { ...config, args: [...config.args, `-DCMAKE_BUILD_TYPE=${buildType || "Debug"}`] }
            : config;
        }),
      )
    : configures;
  // Each project has its own build directory: they reload side by side.
  await Promise.all(ready.map((config) => start(config)));
  return configures.length;
}
