/**
 * Maven goals set to Execute Before / After Build or Rebuild: each runs in its own Run tab, one after
 * another, in the order they were added.
 */
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import type { BuildStep } from "@/workbench/contributions";
import { mavenGoalConfig, mavenProjectKey, type GoalTriggerPhase } from "./model";
import { readSettings, recheckModel, runToExit, useBuild } from "./store";

function phaseOf({ when, kind }: BuildStep): GoalTriggerPhase {
  if (kind === "rebuild") return when === "before" ? "beforeRebuild" : "afterRebuild";
  return when === "before" ? "beforeBuild" : "afterBuild";
}

/** The Maven model with the POMs as they are now: Save All before the build may have changed one. */
async function currentMaven(root: string, signal: AbortSignal) {
  await recheckModel();
  // Another read may have replaced this one.
  await new Promise<void>((resolve) => {
    const settled = () => !useBuild.getState().loading || useBuild.getState().root !== root || signal.aborted;
    if (settled()) return resolve();
    const done = () => {
      if (!settled()) return;
      off();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const off = useBuild.subscribe(done);
    signal.addEventListener("abort", done);
  });
  const { model, error } = useBuild.getState();
  if (!model && error) throw new Error(error);
  return model?.maven;
}

/** The project of the window (the opened one or an attached one) `path` is in. */
function memberOf(path: string): string | undefined {
  const project = useProject.getState().project;
  if (!project?.workspace) return undefined;
  return [project.root, ...project.workspace.projects]
    .filter((r) => path === r || path.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0];
}

/** Runs the goals of `step`; false when one was stopped. Throws when a goal fails. */
export async function runGoalTriggers(step: BuildStep): Promise<boolean> {
  const opened = useProject.getState().project;
  // The build itself reports a project that isn't trusted.
  if (!opened || opened.trusted === false) return true;
  const { root } = opened;
  const phase = phaseOf(step);
  const state = useBuild.getState();
  const settings = state.root === root ? state.settings : readSettings(root);
  const triggers = settings.goalTriggers.filter((t) => t.phase === phase);
  if (!triggers.length) return true;
  const maven = await currentMaven(root, step.signal);
  if (step.signal.aborted) return false;
  if (!maven) return true;
  // Building a module of one attached project doesn't run the goals of the others.
  const member = step.file ? memberOf(step.file) : undefined;
  for (const { project: key, goal } of triggers) {
    if (step.signal.aborted) return false;
    const project = maven.projects.find((p) => mavenProjectKey(p) === key);
    // A module or plugin that left the POM has no row in the tree to turn its goal off at.
    if (!project) continue;
    if (goal.includes(":") && !project.plugins.some((p) => p.goals.some((g) => `${p.prefix}:${g}` === goal))) continue;
    if (member && member !== (project.projectRoot ?? root)) continue;
    const config = mavenGoalConfig(project, [goal], maven, settings.maven);
    step.onProgress(tx`Running '${config.name}'…`);
    // oxlint-disable-next-line no-await-in-loop -- goals run in order and the first failure ends the build
    const code = await runToExit(
      { ...config, id: `${config.id}:${phase}` },
      { show: false, signal: step.signal, launch: "build-goals" },
    );
    if (code === "stopped" || step.signal.aborted) return false;
    if (code === null) throw new Error(tx`Maven goal '${config.name}' did not start`);
    if (code !== 0)
      throw new Error(tx`Maven goal '${config.name}' failed with exit code ${code}. See its output in the Run window.`);
  }
  return !step.signal.aborted;
}
