import { gradleRunTasks, isGradleRun, modulesRunFrom, withGradleTestRun } from "@/platform/buildModel";
import type { GradleModel, RunConfig } from "@/platform/ipc";
import { parseJavaArgs } from "@/platform/javaLaunch";
import type { AttachedModule } from "@/workbench/contributions";
import { cmakeBuildId } from "./cmake";
import { joinPath } from "./links";
import { UNREAL_PROGRAM, unrealProject, unrealProjectDir } from "./unreal";

export interface SelectedBuildTarget {
  /** CMake build configuration ID when the selected configuration builds through CMake. */
  cmake: string | null;
  /** Module directory or project file to build, or `null` for a whole-project build. */
  target: string | null;
  /** Selected configuration name for the toolbar hammer tooltip (`Build '<name>'`), or `null` for `Build Project`. */
  name: string | null;
}

const ROOT_MODULE = ".";

function resolvePath(raw: string, root: string | null): string | null {
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(raw)) return joinPath(root ?? "/", raw);
  if (!root) return null;
  return raw ? joinPath(root, raw) : root;
}

/** Extracts a single directory selector from Maven `-pl` / `--projects` arguments. */
function mavenProjectListDir(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | null = null;
    if (arg === "-pl" || arg === "--projects") {
      value = args[i + 1] ?? null;
    } else if (arg.startsWith("-pl=")) {
      value = arg.slice(4);
    } else if (arg.startsWith("--projects=")) {
      value = arg.slice(11);
    }
    if (!value) continue;
    const trimmed = value.trim();
    // Skip multi-module lists, exclusions (`!mod`), and artifactId selectors (`:artifact`).
    if (!trimmed || trimmed.includes(",") || trimmed.startsWith("!") || trimmed.startsWith(":")) return null;
    return trimmed;
  }
  return null;
}

/** The linked builds a Gradle command run in `cwd` can address: the one there, else all. */
function gradleBuildsAt(cwd: string | null, gradleModels: readonly GradleModel[]): readonly GradleModel[] {
  const normalizedCwd = (cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const scoped = gradleModels.filter((g) => g.dir.replace(/\\/g, "/").replace(/\/+$/, "") === normalizedCwd);
  return scoped.length ? scoped : gradleModels;
}

/** Resolves a Gradle subproject directory from a qualified task like `:services:api:test`. */
function gradleTaskProjectDir(
  args: readonly string[],
  cwd: string | null,
  gradleModels: readonly GradleModel[],
): string | null {
  const candidates = gradleBuildsAt(cwd, gradleModels);
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const match = /^(:[^:\s]+(?::[^:\s]+)*):[^:\s]+$/.exec(arg);
    if (!match) continue;
    const path = match[1]!;
    for (const model of candidates) {
      const project = model.projects.find((p) => p.path === path);
      if (project) return project.dir;
    }
  }
  return null;
}

function targetPathFor(config: RunConfig, root: string | null, gradleModels: readonly GradleModel[]): string | null {
  switch (config.kind) {
    case "application":
    case "spring-boot": {
      const raw = config.module ?? config.cwd;
      return raw != null ? resolvePath(raw, root) : null;
    }
    case "junit": {
      const paramModule = config.params?.module;
      const raw = config.module ?? (paramModule ? (paramModule === ROOT_MODULE ? "" : paramModule) : config.cwd);
      return raw != null ? resolvePath(raw, root) : null;
    }
    case "tomcat": {
      const raw = config.module ?? config.cwd;
      return raw != null ? resolvePath(raw, root) : null;
    }
    case "maven": {
      if (config.module != null) return resolvePath(config.module, root);
      const base = config.cwd ?? "";
      const pl = mavenProjectListDir(config.args);
      if (pl) {
        const basePath = resolvePath(base, root);
        return basePath ? joinPath(basePath, pl) : null;
      }
      return resolvePath(base, root);
    }
    case "gradle": {
      if (config.module != null) return resolvePath(config.module, root);
      const taskDir = gradleTaskProjectDir(config.args, config.cwd, gradleModels);
      if (taskDir != null) return resolvePath(taskDir, root);
      return resolvePath(config.cwd ?? "", root);
    }
    case "dotnet":
    case "dotnet-test": {
      const project = config.params?.project?.trim();
      const raw = project || config.module || config.cwd || "";
      return resolvePath(raw, root);
    }
    case "unreal":
    case UNREAL_PROGRAM: {
      const project = unrealProject(config);
      // Not the file itself, which builds what the editor needs to open it.
      return project ? unrealProjectDir(resolvePath(project, root)!) : null;
    }
    case "cargo": {
      return resolvePath(config.module ?? config.cwd ?? "", root);
    }
    case "go": {
      return resolvePath(config.module ?? config.params?.module ?? config.cwd ?? "", root);
    }
    default:
      return null;
  }
}

/** Folders of the projects whose tasks a Gradle command line runs: `:app:run`, or `run` in every project that has it. */
function gradleTaskDirs(config: RunConfig, gradleModels: readonly GradleModel[]): string[] {
  const builds = gradleBuildsAt(config.cwd, gradleModels);
  const dirs = gradleRunTasks(config.args)
    .filter((task) => !/(^|:)clean$/.test(task))
    .flatMap((task) => {
      const at = task.lastIndexOf(":");
      const [path, name] = [task.slice(0, Math.max(at, 0)) || ":", task.slice(at + 1)];
      return builds.flatMap((build) =>
        build.projects
          .filter((p) => (at < 0 ? p.tasks.some((t) => t.name === name) : p.path === path))
          .map((p) => p.dir),
      );
    });
  return [...new Set(dirs)];
}

export const isMavenTestGoal = (a: string) =>
  /^(test|verify|integration-test|surefire:test|failsafe:integration-test)$/.test(a);
export const isMavenLaunch = (config: RunConfig) =>
  config.kind === "maven" || /(^|\/)mvnw?(\.cmd)?$/.test(config.command);

/** What HotSwap compiles for the JVMs a debugged run starts and the debugger attaches to. */
export function attachedModule(config: RunConfig, root: string, gradleModels: readonly GradleModel[]): AttachedModule {
  const args = config.args;
  const gradle = isGradleRun(config);
  const test =
    !!withGradleTestRun(config).isTest ||
    config.kind === "junit" ||
    parseJavaArgs(args).classpath === "test" ||
    args.includes("-Dopenidea.run.sourceSet=test") ||
    (isMavenLaunch(config) && args.some(isMavenTestGoal));
  if (config.module != null || config.kind === "tomcat")
    return { module: resolvePath(config.module ?? config.cwd ?? "", root), test, gradle };
  const dirs = gradle ? gradleTaskDirs(config, gradleModels) : [];
  if (dirs.length === 1) return { module: resolvePath(dirs[0]!, root), test, gradle };
  const cwd = resolvePath(config.cwd ?? "", root)!;
  const dir = dirs.length ? cwd : (targetPathFor(config, root, gradleModels) ?? cwd);
  return { ...modulesRunFrom(root, dir), test, gradle };
}

/**
 * Resolves what the main toolbar hammer builds for the currently selected run configuration:
 * a CMake target, the selected configuration's module/project directory, or a fallback project build.
 */
export function selectedBuildTarget(
  selected: RunConfig | undefined,
  configs: readonly RunConfig[],
  projectRoot: string | null,
  gradleModels: readonly GradleModel[] = [],
): SelectedBuildTarget {
  if (!selected) {
    const fallbackCmake = configs.find((c) => c.kind === "cmake" && c.args[0] === "--build");
    return { cmake: cmakeBuildId(fallbackCmake, configs), target: null, name: null };
  }
  const cmake = cmakeBuildId(selected, configs);
  if (cmake) return { cmake, target: null, name: selected.name };
  const target = targetPathFor(selected, projectRoot, gradleModels);
  // The title bar's Unreal target is built, whichever configuration is selected.
  if (target && ["unreal", UNREAL_PROGRAM].includes(selected.kind)) return { cmake: null, target, name: null };
  if (target) return { cmake: null, target, name: selected.name };
  return { cmake: null, target: null, name: null };
}
