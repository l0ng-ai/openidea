/**
 * Before launch tasks (IDEA's "Before launch" list): run in order before a
 * configuration starts; the first failure aborts the launch.
 */
import { useProject } from "@/platform/project";
import { buildToolLaunchConfig } from "@/platform/buildModel";
import { buildCMake, isCMakeBuild } from "./cmake";
import { dotnetProjectFile } from "./dotnetTypes";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { buildTask } from "./buildTask";
import { moduleTaskError } from "./configs";
import { tx, txTemplate } from "@/platform/i18n";
import { commands, nextRequestId, type BeforeLaunchTask, type RunConfig } from "@/platform/ipc";
import { javaMavenPom, prepareJavaLaunch } from "@/platform/javaLaunch";
import { workflowSettings } from "@/platform/workflowSettings";
import { followLaunchBuild, notifications, toolWindowService, useContributions } from "@/workbench/contributions";
import { externalToolConfig } from "./externalTools";
import { toolWindowTitle } from "@/workbench/toolwindows/title";
import { runConfigurationToCompletion } from "./configurationChecks";
import { startRun, useRun } from "./store";
import { buildTomcatArtifact, TOMCAT_BUILD_TASK } from "./tomcat";

export const BUILD_ACTION = "build.buildProject";

/**
 * The workspace member root a configuration belongs to: the innermost attached
 * project folder that contains the configuration's module (or working
 * directory). Null when the project has no workspace, the configuration has no
 * location of its own, or the location is outside every attached project.
 */
export function configBuildRoot(config: RunConfig, project = useProject.getState().project): string | null {
  if (!project?.workspace) return null;
  const base = config.module ?? config.cwd ?? "";
  if (!base) return null;
  const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(base) ? base : `${project.root}/${base}`;
  const root = project.workspace.projects
    .filter((r) => absolute === r || absolute.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0];
  return root ?? null;
}

export type BeforeLaunchKind =
  | "run"
  | "build"
  | "buildModule"
  | "buildArtifacts"
  | typeof TOMCAT_BUILD_TASK
  | "maven"
  | "gradle"
  | "tool"
  | "command"
  | "toolWindow"
  | "dotnetBuild";

export const TASK_LABELS: Record<BeforeLaunchKind, string> = {
  run: "Run Another Configuration",
  build: "Build Project",
  buildModule: "Build Module",
  buildArtifacts: "Build Artifacts",
  [TOMCAT_BUILD_TASK]: "Build",
  maven: "Run Maven Goal",
  gradle: "Run Gradle Task",
  dotnetBuild: "Build .NET project",
  tool: "Run External Tool",
  command: "Run Shell Command",
  toolWindow: "Activate Tool Window",
};

/** One line for the task list, e.g. `Run 'migrate'`. */
export function taskLabel(task: BeforeLaunchTask, configs: readonly RunConfig[] = useRun.getState().configs): string {
  const target = task.target ?? "";
  switch (task.kind) {
    case "run":
      return `Run '${configs.find((c) => c.id === target)?.name ?? target}'`;
    case "build":
      return configs.find((c) => c.id === target)?.name ?? "Build Project";
    case "buildModule":
      return target ? `Build Module '${target}'` : "Build Module";
    case "buildArtifacts":
      return "Build Artifacts";
    case TOMCAT_BUILD_TASK:
      return TASK_LABELS[TOMCAT_BUILD_TASK];
    case "maven":
    case "gradle":
      return target ? `${tx(TASK_LABELS[task.kind])}: ${target}` : tx(TASK_LABELS[task.kind]);
    case "dotnetBuild":
      return "Build .NET project";
    case "tool":
      return `External tool '${workflowSettings().externalTools.find((t) => t.id === target)?.name ?? target}'`;
    case "command":
      return target ? `Run '${target}'` : "Run shell command";
    case "toolWindow": {
      const tw = useContributions.getState().toolWindows.get(target);
      return `Activate '${tw ? toolWindowTitle(tw) : target}' tool window`;
    }
    default:
      return task.kind;
  }
}

/** Runs `config` to completion: true when it exited with code 0. */
async function runToEnd(
  config: RunConfig,
  chain: readonly string[],
  show?: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal) {
    const results = await runConfigurationToCompletion(config, signal, chain);
    return results.every((result) => result.exitCode === 0 && !result.failedTests);
  }
  let done!: (ok: boolean) => void;
  const exited = new Promise<boolean>((resolve) => (done = resolve));
  const session = await startRun(config, undefined, undefined, {
    chain,
    show,
    noDevice: true,
    onExit: (code, stopped) => done(code === 0 && !stopped),
  });
  if (!session || session.status === "failed") return false;
  return exited;
}

async function buildSelectedMavenPom(config: RunConfig, signal = new AbortController().signal): Promise<null> {
  const request = nextRequestId();
  const cancel = () => void commands.cancelRequest(request).catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await prepareJavaLaunch(config, {
      request,
      signal,
      policy: "make",
      build: followLaunchBuild(request, tx`Build before launch: ${config.name}`),
    });
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function runTask(
  task: BeforeLaunchTask,
  config: RunConfig,
  chain: readonly string[],
  show?: boolean,
  signal?: AbortSignal,
): Promise<string | null> {
  const target = task.target ?? "";
  switch (task.kind) {
    case "dotnetBuild": {
      // In the Build tool window, like Build Project: its messages link to the sources.
      const project = dotnetProjectFile(config);
      if (!project) return "Select a .NET project";
      return buildTask("build.buildModule", { target: project, activate: false, wait: true });
    }
    case "build": {
      if (target) return buildCMake(target, show === true);
      if (javaMavenPom(config)) return buildSelectedMavenPom(config, signal);
      // A configuration saved in one workspace member must not build the others
      // (#8722): the whole-window Build Project runs every member's build, so
      // another member's Maven errors abort a launch that never compiled them.
      // Scope the task to the configuration's own member; only a configuration
      // without a module or cwd (the open project itself) builds the window.
      const owner = configBuildRoot(config);
      const error = await buildTask(
        owner ? "build.buildModule" : BUILD_ACTION,
        owner ? { target: owner, activate: false, wait: true } : { activate: false },
      );
      if (error) return error;
      return null;
    }
    case "buildModule": {
      const error = moduleTaskError(config, target);
      if (error) return error;
      if (javaMavenPom(config)) return buildSelectedMavenPom(config, signal);
      const root = useProject.getState().project?.root;
      if (!root) return "Build did not start";
      const relative = target.startsWith(root + "/") ? target.slice(root.length + 1) : target;
      if (!useBuildPresentation.getState().modules.has(relative)) return `Module '${target}' no longer exists`;
      const path = /^(?:[A-Za-z]:[\\/]|\/)/.test(target) ? target : `${root}/${target}`;
      return buildTask("build.buildModule", { target: path, activate: false, wait: true });
    }
    case "buildArtifacts":
      return buildTask("build.buildArtifacts", { activate: false, wait: true });
    case TOMCAT_BUILD_TASK:
      await buildTomcatArtifact(config);
      return null;
    case "maven":
    case "gradle": {
      const run = task.projectDir ? buildToolLaunchConfig(task.kind, target, task.projectDir) : null;
      if (!run) return tx("The build tool project is unavailable or the command line is empty");
      return (await runToEnd({ ...run, id: `${run.id}:before:${config.id}` }, chain, show, signal))
        ? null
        : tx`Build tool task '${target}' failed`;
    }
    case "run": {
      if (chain.includes(target)) return "The before launch tasks run in a cycle";
      const other = useRun.getState().configs.find((c) => c.id === target);
      if (!other) return `Configuration '${target}' no longer exists`;
      if (isCMakeBuild(other)) return buildCMake(other.id, show === true);
      return (await runToEnd(other, chain, show, signal)) ? null : `'${other.name}' failed`;
    }
    case "tool": {
      const tool = workflowSettings().externalTools.find((t) => t.id === target);
      if (!tool) return `External tool '${target}' no longer exists`;
      const run = await externalToolConfig(tool);
      if (!run) return `'${tool.name}' was not run`;
      return (await runToEnd({ ...run, id: `${run.id}:before:${config.id}` }, chain, show, signal))
        ? null
        : `'${tool.name}' failed`;
    }
    case "command": {
      if (!target.trim()) return "No command";
      const run: RunConfig = {
        id: `before-launch:${config.id}:${target}`,
        name: target,
        kind: "shell",
        command: target,
        args: [],
        cwd: config.cwd,
        env: {},
        detected: true,
        isTest: false,
        debugAdapter: null,
      };
      return (await runToEnd(run, chain, show, signal)) ? null : `'${target}' failed`;
    }
    case "toolWindow": {
      if (!useContributions.getState().toolWindows.has(target)) return `Tool window '${target}' is not available`;
      if (!signal) toolWindowService().show(target, true);
      return null;
    }
    default:
      return `Unknown before launch task '${task.kind}'`;
  }
}

/** The installed runner: every task in order; a failure is reported and aborts. */
export async function runBeforeLaunch(
  config: RunConfig,
  chain: readonly string[],
  show?: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const task of config.beforeLaunch ?? []) {
    signal?.throwIfAborted();
    let error: string | null;
    try {
      // oxlint-disable-next-line no-await-in-loop -- tasks run in order; the first failure aborts the launch and cancellation is checked between tasks
      error = await runTask(task, config, chain, show, signal);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    signal?.throwIfAborted();
    if (error) {
      notifications().notify({
        group: "run",
        level: "error",
        title: `'${config.name}' was not started`,
        body: `${tx("Before launch")}: ${txTemplate(taskLabel(task))}: ${txTemplate(error)}`,
        key: `run-before-launch-${config.id}`,
      });
      return false;
    }
  }
  return true;
}
