/**
 * The open project's build model as the Maven / Gradle tool windows last loaded it, for the
 * features that follow the build (run, Project view) without loading it again.
 */
import { create } from "zustand";
import type { BuildModel, BuildTool, GradleProject, RunConfig } from "./ipc";

export interface SharedBuildModel {
  /** Project the model belongs to. */
  root: string | null;
  model: BuildModel | null;
  /** Gradle tool window's "Offline" toggle. */
  gradleOffline: boolean;
  /** Maven tool window's "Offline" and "Skip Tests" toggles: they apply to every Maven run. */
  mavenOffline: boolean;
  mavenSkipTests: boolean;
}

export const useBuildModel = create<SharedBuildModel>(() => ({
  root: null,
  model: null,
  gradleOffline: false,
  mavenOffline: false,
  mavenSkipTests: false,
}));

/**
 * `config` as a Maven run launches it: the Maven tool window's Offline and Skip Tests toggles
 * apply to every Maven run configuration, as IDEA's Maven runner settings do, unless its own
 * arguments already decide (a test run passes `-DskipTests=false`).
 */
export function withMavenRunnerToggles(config: RunConfig): RunConfig {
  if (config.kind !== "maven") return config;
  const { mavenOffline, mavenSkipTests } = useBuildModel.getState();
  const args = [...config.args];
  if (mavenOffline && !args.some((a) => a === "-o" || a === "--offline")) args.push("-o");
  if (mavenSkipTests && !args.some((a) => /^-D(skipTests|maven\.test\.skip)(=|$)/.test(a))) args.push("-DskipTests");
  return args.length === config.args.length
    ? config
    : { ...config, args, isTest: mavenSkipTests ? false : config.isTest };
}

const isGradleRun = (config: Pick<RunConfig, "kind" | "command">) =>
  config.kind === "gradle" || /(^|[/\\])gradlew?(\.bat)?$/.test(config.command);

/** Whether `args[i]` is a task the Gradle command line runs: not an option, not left out with `-x` / `--exclude-task`. */
const isRunTask = (args: readonly string[], i: number) =>
  !args[i]!.startsWith("-") && args[i - 1] !== "-x" && args[i - 1] !== "--exclude-task";

/** The tasks a Gradle command line runs. */
export function gradleRunTasks(args: readonly string[]): string[] {
  return args.filter((_, i) => isRunTask(args, i));
}

/**
 * Whether `task` (`unitTests`, `:api:unitTests`) is one of `projects`' `Test` tasks, whatever its
 * name. A plain name runs in every project that has the task.
 */
export function isSyncedGradleTestTask(projects: readonly GradleProject[], task: string): boolean {
  const at = task.lastIndexOf(":");
  const name = task.slice(at + 1);
  const path = at < 0 ? null : at === 0 ? ":" : task.slice(0, at);
  return projects.some((p) => (path === null || p.path === path) && !!p.testTasks?.some((t) => t.name === name));
}

/**
 * Whether `task` is a `Test` task: one the sync reported (`:api:unitTests`), or by its name
 * `test`, `integrationTest` or an Android unit test task, for builds not synced yet.
 */
export function isGradleTestTask(task: string): boolean {
  const projects = (useBuildModel.getState().model?.gradle ?? []).flatMap((build) => build.projects);
  return (
    isSyncedGradleTestTask(projects, task) ||
    /(^|:)(test|integrationTest)$/.test(task) ||
    /(^|:)test\w+UnitTest$/.test(task)
  );
}

/**
 * Where `--tests` filters go in a Gradle command line: after its last test task, as a task's
 * options apply to the task just before them. -1 when it names none (`build`, `check`).
 */
export function lastGradleTestTask(args: readonly string[]): number {
  return args.findLastIndex((a, i) => isRunTask(args, i) && isGradleTestTask(a));
}

/**
 * `config` as a test run when it is a Gradle run of a `Test` task, or of `check` / `build`, which
 * run them: the Run window then shows its test tree, as IDEA does.
 */
export function withGradleTestRun(config: RunConfig): RunConfig {
  if (config.isTest || !isGradleRun(config)) return config;
  const runsTests = gradleRunTasks(config.args).some((t) => isGradleTestTask(t) || /(^|:)(check|build)$/.test(t));
  return runsTests ? { ...config, isTest: true } : config;
}

export function buildToolProjectDirectory(root: string, dir: string): string {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return (dir === root || dir.startsWith(prefix) ? dir.slice(prefix.length) : dir) || ".";
}

type BuildToolLaunch = (tool: BuildTool, line: string, directory: string) => RunConfig | null;
let buildToolLaunch: BuildToolLaunch | undefined;

export function registerBuildToolLaunch(provider: BuildToolLaunch): () => void {
  buildToolLaunch = provider;
  return () => {
    if (buildToolLaunch === provider) buildToolLaunch = undefined;
  };
}

export function buildToolLaunchConfig(tool: BuildTool, line: string, directory: string): RunConfig | null {
  return buildToolLaunch?.(tool, line, directory) ?? null;
}
