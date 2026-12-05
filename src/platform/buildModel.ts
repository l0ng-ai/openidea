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
}

export const useBuildModel = create<SharedBuildModel>(() => ({ root: null, model: null, gradleOffline: false }));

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
