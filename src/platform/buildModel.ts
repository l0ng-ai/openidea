/**
 * The open project's build model as the Maven / Gradle tool windows last loaded it, for the
 * features that follow the build (run, Project view) without loading it again.
 */
import { create } from "zustand";
import type { BuildModel, BuildTool, RunConfig } from "./ipc";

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
