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
  /**
   * The Maven tool window's explicit profile choices, keyed like `profileKey` (`[projectRoot, id]`
   * JSON), with the profile's `activeByDefault` folded in so the launcher can rebuild `-P` without
   * the build-tools feature.
   */
  mavenProfiles: Record<string, boolean>;
}

export const useBuildModel = create<SharedBuildModel>(() => ({
  root: null,
  model: null,
  gradleOffline: false,
  mavenOffline: false,
  mavenSkipTests: false,
  mavenProfiles: {},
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

/**
 * `config` with the Maven tool window's currently checked profiles applied: an explicit `-P` is
 * composed at launch from the tool window's choices instead of living in the configuration's args,
 * so reusing a saved configuration (whose args were frozen when it was created) still honours what
 * is checked now (#9567), as IDEA's Maven runner does. Choices of other workspace members are
 * filtered by the configuration's build directory, like the tool window does for its tree.
 */
export function withMavenProfiles(config: RunConfig): RunConfig {
  if (config.kind !== "maven") return config;
  const { mavenProfiles } = useBuildModel.getState();
  if (!Object.keys(mavenProfiles).length) return config;
  const dir = config.cwd ?? "";
  const enabled: string[] = [];
  const disabled: string[] = [];
  for (const [key, choice] of Object.entries(mavenProfiles)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
    // `profileKey` format: `[projectRoot, id]` JSON, or a bare profile id for root-level profiles.
    const [projectRoot, id] = Array.isArray(parsed) ? [parsed[0] as string | null, parsed[1] as string] : [null, key];
    if ((projectRoot ?? "") !== dir) continue;
    (choice ? enabled : disabled).push(id);
  }
  if (!enabled.length && !disabled.length) return config;
  const value = [...enabled, ...disabled.map((id) => `!${id}`)].join(",");
  const args = config.args.filter(
    (a) => !(a.startsWith("-P") || a === "--activate-profiles" || a.startsWith("--activate-profiles=")),
  );
  args.push(`-P${value}`);
  return { ...config, args };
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
