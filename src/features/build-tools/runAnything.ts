/**
 * Maven / Gradle command lines: what Execute Maven Goal / Execute Gradle Task
 * run, and the Run Anything provider for `mvn …` / `gradle …` lines (with goal
 * and task completion in the selected project).
 */
import type { BuildTool } from "@/platform/ipc";
import { buildToolProjectDirectory } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import type { RunAnythingItem, RunAnythingProvider } from "@/workbench/contributions";
import {
  goalCompletions,
  gradleProjectKey,
  gradleTaskConfig,
  gradleProjectForKey,
  mavenGoalConfig,
  MAVEN_COMMAND,
  parseGoalLine,
  parseTaskLine,
  taskCompletions,
} from "./model";
import { pushHistory, readHistory, runConfig, useBuild } from "./store";

/** Commands Run Anything and the terminal take over; `mvnd` is left to the shell, which starts the daemon itself. */
const COMMANDS: Record<BuildTool, RegExp> = {
  maven: /^(\.[/\\])?mvnw?(\.cmd)?(\s|$)/i,
  gradle: /^(\.[/\\])?gradlew?(\.bat)?(\s|$)/i,
};
const WORD: Record<BuildTool, string> = { maven: "mvn", gradle: "gradle" };

/** The build tool a Run Anything line is for (`mvn clean`, `./gradlew build`), when the project has it. */
export function lineTool(line: string): BuildTool | null {
  const model = useBuild.getState().model;
  if (model?.maven && COMMANDS.maven.test(line)) return "maven";
  if (model?.gradle?.length && COMMANDS.gradle.test(line)) return "gradle";
  return null;
}

/** The project a line runs in: the given one, else the tool window's current one, else the first. */
function mavenProjectFor(key?: string | null) {
  const { model, current } = useBuild.getState();
  const projects = model?.maven?.projects ?? [];
  return projects.find((p) => p.pom === (key ?? current.maven)) ?? projects[0];
}

function gradleProjectFor(key?: string | null) {
  const { model, current } = useBuild.getState();
  return gradleProjectForKey(model?.gradle ?? [], key ?? current.gradle);
}

/**
 * The project a terminal's line runs in, as `mvn` / `gradle` started in the absolute folder `cwd`
 * would: the module or subproject whose directory most closely contains it; null when none does.
 */
export function projectKeyAt(tool: BuildTool, cwd: string): string | null {
  const root = useProject.getState().project?.root ?? "";
  const depth = (base: string, dir: string) => {
    const abs = dir ? `${base}/${dir}` : base;
    return cwd === abs || cwd.startsWith(`${abs}/`) ? abs.length : -1;
  };
  let best: { key: string; depth: number } | null = null;
  const consider = (key: string, d: number) => {
    if (d >= 0 && (!best || d > best.depth)) best = { key, depth: d };
  };
  const { model } = useBuild.getState();
  if (tool === "maven")
    for (const p of model?.maven?.projects ?? []) consider(p.pom, depth(p.projectRoot ?? root, p.dir));
  else
    for (const build of model?.gradle ?? [])
      for (const p of build.projects) consider(gradleProjectKey(build, p), depth(root, p.dir));
  return (best as { key: string } | null)?.key ?? null;
}

function buildLineConfig(tool: BuildTool, text: string, selection: { key?: string | null; directory?: string }) {
  const { model, root, settings } = useBuild.getState();
  const directory = selection.directory;
  if (directory !== undefined && (!root || root !== useProject.getState().project?.root)) return null;
  const matches = (dir: string) => buildToolProjectDirectory(root ?? "", dir) === directory;
  if (tool === "maven") {
    const maven = model?.maven;
    const project =
      directory === undefined ? mavenProjectFor(selection.key) : maven?.projects.find((p) => matches(p.dir));
    const goals = parseGoalLine(text);
    return maven && project && goals.length ? mavenGoalConfig(project, goals, maven, settings.maven) : null;
  }
  const tasks = parseTaskLine(text);
  if (!tasks.length) return null;
  if (directory === undefined) {
    const selected = gradleProjectFor(selection.key);
    return selected ? gradleTaskConfig(selected.build, selected.project, tasks, settings.gradle) : null;
  }
  for (const build of model?.gradle ?? []) {
    const project = build.projects.find((p) => matches(p.dir));
    if (project) return gradleTaskConfig(build, project, tasks, settings.gradle);
  }
  return null;
}

export function beforeLaunchBuildConfig(tool: BuildTool, text: string, directory: string) {
  return buildLineConfig(tool, text, { directory });
}

/** Runs goals / tasks typed for `tool` in a project; false when there is nothing to run. */
export function executeBuildLine(tool: BuildTool, text: string, projectKey?: string | null): boolean {
  const config = buildLineConfig(tool, text, { key: projectKey });
  if (!config) return false;
  runConfig(config, "run", tool === "maven");
  pushHistory(tool, text.replace(tool === "maven" ? MAVEN_COMMAND : COMMANDS.gradle, "").trim());
  return true;
}

function completions(tool: BuildTool, rest: string) {
  if (tool === "maven") {
    const project = mavenProjectFor();
    return goalCompletions(rest, project && "pom" in project ? project.plugins : [], readHistory("maven"));
  }
  const selected = gradleProjectFor();
  return selected ? taskCompletions(rest, selected.build, readHistory("gradle")) : [];
}

export const buildToolsRunAnything: RunAnythingProvider = {
  id: "build-tools",
  group: "Build Tools",
  order: 20,
  items(query) {
    const tool = lineTool(query);
    if (!tool) return [];
    const head = /^\S+\s*/.exec(query)![0];
    return completions(tool, query.slice(head.length))
      .slice(0, 50)
      .map((c): RunAnythingItem => ({
        key: `${c.detail === "recent" ? "h" : "c"}:${c.line}`,
        label: `${WORD[tool]} ${c.line}`,
        detail: c.detail === "recent" || c.detail === "phase" ? undefined : c.detail,
        group:
          c.detail === "recent"
            ? { id: "recent", label: "Recent" }
            : { id: tool, label: tool === "maven" ? "Maven Goals" : "Gradle Tasks" },
        icon: tool === "maven" ? "file-maven" : "file-gradle",
        completion: `${WORD[tool]} ${c.detail === "recent" ? c.line : `${c.line} `}`,
        run: () => void executeBuildLine(tool, c.line),
      }));
  },
  execute(line, terminal) {
    const tool = lineTool(line);
    const key = tool && terminal ? projectKeyAt(tool, terminal.cwd) : undefined;
    return !!tool && key !== null && executeBuildLine(tool, line, key);
  },
  accepts(line, terminal) {
    const tool = lineTool(line);
    if (!tool || (terminal && projectKeyAt(tool, terminal.cwd) === null)) return false;
    return (tool === "maven" ? parseGoalLine(line) : parseTaskLine(line)).length > 0;
  },
};
