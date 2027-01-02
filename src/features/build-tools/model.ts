/**
 * Tree model and run configurations of the Maven and Gradle tool windows (pure).
 *
 * Maven (IDEA): Profiles, then one node per top-level project; each project has
 * Lifecycle, Plugins (expandable to goals), Dependencies (transitive after a
 * sync), Run Configurations and its modules. Gradle: the root project with
 * Tasks (grouped), Run Configurations and its subprojects.
 */
import { tx } from "@/platform/i18n";
import { isAbsolutePath } from "@/platform/paths";
import type { BuildNodeContext } from "@/workbench/contributions";
import { gradleRunTasks, isSyncedGradleTestTask } from "@/platform/buildModel";
import type {
  GradleModel,
  GradleProject,
  GradleTask,
  MavenDependency,
  MavenModel,
  MavenPlugin,
  MavenProfile,
  MavenProject,
  RunConfig,
} from "@/platform/ipc";

export const LIFECYCLE = ["clean", "validate", "compile", "test", "package", "verify", "install", "site", "deploy"];

/** Every phase of the clean, default and site lifecycles (Execute Maven Goal completion). */
export const ALL_PHASES = [
  "pre-clean",
  "clean",
  "post-clean",
  "validate",
  "initialize",
  "generate-sources",
  "process-sources",
  "generate-resources",
  "process-resources",
  "compile",
  "process-classes",
  "generate-test-sources",
  "process-test-sources",
  "generate-test-resources",
  "process-test-resources",
  "test-compile",
  "process-test-classes",
  "test",
  "prepare-package",
  "package",
  "pre-integration-test",
  "integration-test",
  "post-integration-test",
  "verify",
  "install",
  "deploy",
  "pre-site",
  "site",
  "post-site",
  "site-deploy",
];

export type BuildNode =
  | { kind: "profiles"; key: string; projectRoot?: string | null }
  | { kind: "profile"; key: string; profile: MavenProfile }
  | { kind: "mavenProject"; key: string; project: MavenProject }
  | { kind: "lifecycle"; key: string; project: MavenProject }
  | { kind: "phase"; key: string; project: MavenProject; phase: string }
  | { kind: "plugins"; key: string; project: MavenProject }
  | { kind: "plugin"; key: string; project: MavenProject; plugin: MavenPlugin }
  | { kind: "goal"; key: string; project: MavenProject; plugin: MavenPlugin; goal: string }
  | { kind: "dependencies"; key: string; project: MavenProject; dependencies: MavenDependency[] }
  | {
      kind: "dependency";
      key: string;
      dependency: MavenDependency;
      /** The module whose Dependencies list this node is under. */
      pom: string;
      /** The module's own dependency that brings this one in (itself when direct). */
      direct: MavenDependency;
    }
  | { kind: "runConfigs"; key: string; configs: RunConfig[] }
  | { kind: "runConfig"; key: string; config: RunConfig }
  | { kind: "gradleProject"; key: string; build: GradleModel; project: GradleProject }
  | { kind: "tasks"; key: string; build: GradleModel; project: GradleProject }
  | { kind: "taskGroup"; key: string; build: GradleModel; project: GradleProject; group: string; tasks: GradleTask[] }
  | { kind: "task"; key: string; build: GradleModel; project: GradleProject; task: GradleTask };

/** Options applied to every Maven run (toolbar toggles, Profiles checkboxes). */
export interface MavenRunOptions {
  offline: boolean;
  skipTests: boolean;
  /** Explicit profile choices by profileKey. Unlisted profiles keep their default. */
  profiles: Record<string, boolean>;
}

export interface GradleRunOptions {
  offline: boolean;
  /** Skip Tests toolbar toggle: task runs get `-x test` (no Maven-style toggle exists in IDEA's Gradle window). */
  skipTests: boolean;
}

/** When a goal runs with the project's build (IDEA's Execute Before Build and the like), in menu order. */
export const GOAL_TRIGGER_PHASES = ["beforeBuild", "afterBuild", "beforeRebuild", "afterRebuild"] as const;
export type GoalTriggerPhase = (typeof GOAL_TRIGGER_PHASES)[number];

export interface GoalTrigger {
  phase: GoalTriggerPhase;
  /** `mavenProjectKey` of the goal's project. */
  project: string;
  /** A lifecycle phase (`compile`) or `prefix:goal`. */
  goal: string;
}

type GoalNode = Extract<BuildNode, { kind: "phase" | "goal" }>;

export function isMavenGoal(node: BuildNode | undefined): node is GoalNode {
  return node?.kind === "phase" || node?.kind === "goal";
}

export function mavenGoalOf(node: GoalNode): string {
  return node.kind === "phase" ? node.phase : `${node.plugin.prefix}:${node.goal}`;
}

const sameTrigger = (a: GoalTrigger, b: GoalTrigger) =>
  a.phase === b.phase && a.project === b.project && a.goal === b.goal;

function goalTrigger(node: GoalNode, phase: GoalTriggerPhase): GoalTrigger {
  return { phase, project: mavenProjectKey(node.project), goal: mavenGoalOf(node) };
}

export function goalTriggerPhases(node: GoalNode, triggers: readonly GoalTrigger[]): GoalTriggerPhase[] {
  if (!triggers.length) return [];
  return GOAL_TRIGGER_PHASES.filter((phase) => triggers.some((t) => sameTrigger(t, goalTrigger(node, phase))));
}

/** Adds every node's goal to `phase`, after the goals already there, or takes them all out. */
export function withGoalTriggers(
  triggers: readonly GoalTrigger[],
  nodes: readonly GoalNode[],
  phase: GoalTriggerPhase,
  on: boolean,
): GoalTrigger[] {
  const changed = nodes.map((n) => goalTrigger(n, phase));
  if (!on) return triggers.filter((t) => !changed.some((c) => sameTrigger(c, t)));
  return [...triggers, ...changed.filter((c) => !triggers.some((t) => sameTrigger(c, t)))];
}

// ---------------------------------------------------------------------------
// Maven tree

/** A module can also be linked as its own workspace member with the same absolute POM. */
export function mavenProjectKey(project: MavenProject): string {
  return `mvn:${project.projectRoot ? JSON.stringify([project.projectRoot, project.pom]) : project.pom}`;
}

export function dependencyLabel(d: MavenDependency): string {
  const parts = [d.groupId, d.artifactId];
  if (d.classifier) parts.push(d.classifier);
  if (d.version) parts.push(d.version);
  return parts.join(":");
}

export function pluginCoordinates(p: MavenPlugin): string {
  return `${p.groupId}:${p.artifactId}${p.version ? `:${p.version}` : ""}`;
}

/** Profile choices in different workspace members are independent. */
export function profileKey(profile: MavenProfile): string {
  return profile.projectRoot ? JSON.stringify([profile.projectRoot, profile.id]) : profile.id;
}

/** How a Maven profile shows: active by default (grey check), explicitly enabled or disabled, or off. */
type MavenProfileState = "default" | "enabled" | "disabled" | "unchecked";

export function profileState(profile: MavenProfile, choices: Record<string, boolean>): MavenProfileState {
  const choice = choices[profileKey(profile)];
  if (choice === true) return "enabled";
  if (choice === false) return profile.activeByDefault ? "disabled" : "unchecked";
  return profile.activeByDefault ? "default" : "unchecked";
}

/**
 * The choice a click stores: explicitly disabled → enabled → default, as IDEA's Toggle Profile. From
 * the default, an active profile becomes explicitly disabled and an inactive one explicitly enabled.
 */
export function nextProfileChoice(profile: MavenProfile, choices: Record<string, boolean>): boolean | undefined {
  const choice = choices[profileKey(profile)];
  if (choice === false) return true;
  if (choice === true) return undefined;
  return !profile.activeByDefault;
}

/** `-P` value for explicit profile choices (`a,!b`), or null. Explicitly enabled default profiles are included so `-P` does not deactivate them. */
export function profilesArg(profiles: readonly MavenProfile[], choices: Record<string, boolean>): string | null {
  const ids: string[] = [];
  for (const p of profiles) {
    const choice = choices[profileKey(p)];
    if (choice === true) ids.push(p.id);
    else if (choice === false && p.activeByDefault) ids.push(`!${p.id}`);
  }
  return ids.length ? ids.join(",") : null;
}

/** Profile list for a sync (`-P` entries). */
export function profilesList(profiles: readonly MavenProfile[], choices: Record<string, boolean>): string[] {
  return profilesArg(profiles, choices)?.split(",") ?? [];
}

export function mavenRoots(model: MavenModel): BuildNode[] {
  const out: BuildNode[] = [];
  for (const projectRoot of new Set(model.profiles.map((p) => p.projectRoot)))
    out.push({ kind: "profiles", key: `mvn:profiles${projectRoot ?? ""}`, projectRoot });
  for (const p of model.projects)
    if (!p.aggregated) out.push({ kind: "mavenProject", key: mavenProjectKey(p), project: p });
  return out;
}

const modulesByModel = new WeakMap<MavenModel, Map<MavenProject, MavenProject[]>>();

/**
 * The modules shown under each project. A module that several aggregators list belongs to the first
 * of them, and a top-level project stays one, so that no project (and no row key) is there twice.
 */
function mavenModules(model: MavenModel): Map<MavenProject, MavenProject[]> {
  let modules = modulesByModel.get(model);
  if (modules) return modules;
  modules = new Map();
  const byKey = new Map(model.projects.filter((p) => p.aggregated).map((p) => [mavenProjectKey(p), p]));
  for (const p of model.projects) {
    const own: MavenProject[] = [];
    for (const pom of p.modules) {
      const key = mavenProjectKey({ ...p, pom });
      const module = byKey.get(key);
      if (!module || module === p) continue;
      byKey.delete(key);
      own.push(module);
    }
    modules.set(p, own);
  }
  modulesByModel.set(model, modules);
  return modules;
}

/** Resolves a POM from either a project-relative or workspace-absolute model path. */
export function mavenPomAtPath(projects: readonly MavenProject[], root: string | null, path: string): string | null {
  return projects.find((p) => p.pom === path || (root && `${root}/${p.pom}` === path))?.pom ?? null;
}

function alternatePomFile(project: MavenProject): string | undefined {
  const file = project.pom.split("/").at(-1);
  return file?.toLowerCase() === "pom.xml" ? undefined : file;
}

function mavenProjectLabel(project: MavenProject): string {
  const file = alternatePomFile(project);
  return file ? `${file} (${project.displayName})` : project.displayName;
}

/** Goals belong to their POM. Configurations with just a working directory use the default POM. */
export function mavenRunConfigs(project: MavenProject, configs: readonly RunConfig[]): RunConfig[] {
  return configs.filter((c) => {
    if (c.kind !== "maven" || normalizeDir(c.cwd) !== project.dir) return false;
    if (c.id.startsWith("maven:goal:")) return c.id.startsWith(`maven:goal:${project.pom}:`);
    return !alternatePomFile(project);
  });
}

/** Run configurations under this build, with nested independent builds owning their own runs. */
export function gradleRunConfigs(
  model: GradleModel,
  models: readonly GradleModel[],
  configs: readonly RunConfig[],
  root: string,
): RunConfig[] {
  const absolute = (path: string) =>
    /^(?:[A-Za-z]:[\\/]|\/)/.test(path) ? normalizeDir(path) : normalizeDir(`${root}/${path}`);
  return configs.filter((c) => {
    if (c.kind !== "gradle") return false;
    const cwd = absolute(c.cwd ?? "");
    const contains = (dir: string) => cwd === dir || cwd.startsWith(`${dir}/`);
    const ownerDepth = (build: GradleModel) => {
      const dir = absolute(build.dir);
      return contains(dir) ? dir.split("/").length : 0;
    };
    const owners = models
      .filter((build) => [build.dir, ...build.projects.map((p) => p.dir)].some((dir) => contains(absolute(dir))))
      .sort((a, b) => ownerDepth(b) - ownerDepth(a));
    return owners[0]?.dir === model.dir;
  });
}

export function normalizeDir(cwd: string | null | undefined): string {
  return (cwd ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\/?/, "")
    .replace(/\/+$/, "");
}

export function mavenChildren(
  node: BuildNode,
  model: MavenModel,
  configs: readonly RunConfig[],
  basicPhasesOnly = true,
): BuildNode[] | undefined {
  switch (node.kind) {
    case "profiles":
      return model.profiles
        .filter((p) => p.projectRoot === node.projectRoot)
        .sort((a, b) => {
          const aId = a.id.toLowerCase();
          const bId = b.id.toLowerCase();
          return aId < bId ? -1 : aId > bId ? 1 : 0;
        })
        .map((profile) => ({ kind: "profile", key: `mvn:profile:${profileKey(profile)}`, profile }));
    case "mavenProject": {
      const p = node.project;
      const k = node.key;
      const out: BuildNode[] = [
        { kind: "lifecycle", key: `${k}:lifecycle`, project: p },
        { kind: "plugins", key: `${k}:plugins`, project: p },
      ];
      if (p.dependencies.length)
        out.push({ kind: "dependencies", key: `${k}:deps`, project: p, dependencies: p.dependencies });
      const runs = mavenRunConfigs(p, configs);
      if (runs.length) out.push({ kind: "runConfigs", key: `${k}:runs`, configs: runs });
      for (const m of mavenModules(model).get(p) ?? [])
        out.push({ kind: "mavenProject", key: mavenProjectKey(m), project: m });
      return out;
    }
    case "lifecycle":
      return (basicPhasesOnly ? LIFECYCLE : ALL_PHASES).map((phase) => ({
        kind: "phase",
        key: `${node.key}:${phase}`,
        project: node.project,
        phase,
      }));
    case "plugins":
      return node.project.plugins.map((plugin) => ({
        kind: "plugin",
        key: `${node.key}:${plugin.groupId}:${plugin.artifactId}`,
        project: node.project,
        plugin,
      }));
    case "plugin":
      return node.plugin.goals.map((goal) => ({
        kind: "goal",
        key: `${node.key}:${goal}`,
        project: node.project,
        plugin: node.plugin,
        goal,
      }));
    case "dependencies":
      return dependencyNodes(node.key, node.project.pom, node.dependencies);
    case "dependency": {
      const kids = dependencyNodes(node.key, node.pom, node.dependency.children, node.direct);
      return kids.length ? kids : undefined;
    }
    case "runConfigs":
      return node.configs.map((config) => ({ kind: "runConfig", key: `${node.key}:${config.id}`, config }));
    default:
      return undefined;
  }
}

/** The resolved dependencies; occurrences Maven omitted are shown by the Dependency Analyzer only. */
function dependencyNodes(
  parent: string,
  pom: string,
  deps: readonly MavenDependency[],
  direct?: MavenDependency,
): BuildNode[] {
  return deps.flatMap((dependency, i) =>
    dependency.omitted == null
      ? [
          {
            kind: "dependency" as const,
            key: `${parent}/${dependency.groupId}:${dependency.artifactId}:${i}`,
            dependency,
            pom,
            direct: direct ?? dependency,
          },
        ]
      : [],
  );
}

// ---------------------------------------------------------------------------
// Gradle tree

export function gradleTaskGroups(
  project: GradleProject,
  build?: GradleModel,
): Array<{ group: string; tasks: GradleTask[] }> {
  // A bare task name runs across the main build's projects. Included builds require a qualified path.
  const all =
    build && project.path === ":"
      ? [project, ...build.projects.filter((p) => p.path !== ":" && !p.build)].flatMap((p) => p.tasks)
      : project.tasks;
  const seen = new Set<string>();
  const groups = new Map<string, GradleTask[]>();
  for (const t of all) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    const g = t.group || "other";
    groups.set(g, [...(groups.get(g) ?? []), t]);
  }
  // IDEA: alphabetical groups, "other" last; tasks alphabetical.
  return [...groups.entries()]
    .sort(([a], [b]) => (a === "other" ? 1 : b === "other" ? -1 : a.localeCompare(b)))
    .map(([group, tasks]) => ({ group, tasks: [...tasks].sort((a, b) => a.name.localeCompare(b.name)) }));
}

/** Identity of a project within one independently linked build. */
export const gradleProjectKey = (build: Pick<GradleModel, "dir">, project: Pick<GradleProject, "path">) =>
  `gradle:${JSON.stringify([build.dir, project.path])}`;

export function gradleProjectForKey(models: readonly GradleModel[], key: string | null | undefined) {
  for (const build of models) {
    const project = build.projects.find((p) => gradleProjectKey(build, p) === key);
    if (project) return { build, project };
  }
  if (key != null) return null;
  const build = models[0];
  const project = build?.projects[0];
  return build && project ? { build, project } : null;
}

export function gradleRoots(models: readonly GradleModel[]): BuildNode[] {
  return models.flatMap((build) => {
    const root = build.projects.find((p) => p.path === ":") ?? build.projects[0];
    return root ? [{ kind: "gradleProject" as const, key: gradleProjectKey(build, root), build, project: root }] : [];
  });
}

/** Direct subprojects of `path` (`:a` and `:b` under `:`, `:a:x` under `:a`). */
export function gradleSubprojects(model: GradleModel, path: string): GradleProject[] {
  return model.projects.filter((p) => {
    if (p.path === path || p.path === ":") return false;
    const parent = p.path.slice(0, p.path.lastIndexOf(":")) || ":";
    if (parent === path) return true;
    // `include(":a:b")` without `:a`: shown under the root.
    return path === ":" && !model.projects.some((q) => q.path === parent);
  });
}

export function gradleChildren(
  node: BuildNode,
  models: readonly GradleModel[],
  configs: readonly RunConfig[],
  root = "",
): BuildNode[] | undefined {
  switch (node.kind) {
    case "gradleProject": {
      const p = node.project;
      const out: BuildNode[] = [{ kind: "tasks", key: `${node.key}:tasks`, build: node.build, project: p }];
      if (p.path === ":") {
        const runs = gradleRunConfigs(node.build, models, configs, root);
        if (runs.length) out.push({ kind: "runConfigs", key: `${node.key}:runs`, configs: runs });
      }
      for (const sub of gradleSubprojects(node.build, p.path))
        out.push({ kind: "gradleProject", key: gradleProjectKey(node.build, sub), build: node.build, project: sub });
      return out;
    }
    case "tasks":
      return gradleTaskGroups(node.project, node.build).map(({ group, tasks }) => ({
        kind: "taskGroup",
        key: `${node.key}:${group}`,
        build: node.build,
        project: node.project,
        group,
        tasks,
      }));
    case "taskGroup":
      return node.tasks.map((task) => ({
        kind: "task",
        key: `${node.key}:${task.name}`,
        build: node.build,
        project: node.project,
        task,
      }));
    case "runConfigs":
      return node.configs.map((config) => ({ kind: "runConfig", key: `${node.key}:${config.id}`, config }));
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Labels, icons

export function nodeLabel(node: BuildNode): string {
  switch (node.kind) {
    case "profiles":
      return tx("Profiles");
    case "profile":
      return node.profile.id;
    case "mavenProject":
      return mavenProjectLabel(node.project);
    case "lifecycle":
      return tx("Lifecycle");
    case "phase":
      return node.phase;
    case "plugins":
      return tx("Plugins");
    case "plugin":
      return `${node.plugin.prefix} (${pluginCoordinates(node.plugin)})`;
    case "goal":
      return `${node.plugin.prefix}:${node.goal}`;
    case "dependencies":
      return tx("Dependencies");
    case "dependency":
      return dependencyLabel(node.dependency);
    case "runConfigs":
      return tx("Run Configurations");
    case "runConfig":
      return node.config.name;
    case "gradleProject":
      return node.project.name;
    case "tasks":
      return tx("Tasks");
    case "taskGroup":
      return node.group;
    case "task":
      return node.task.name;
  }
}

/** What a plugin's menu entry is told about `node`; null for profiles and run configurations, which have no project. */
export function buildNodeContext(
  node: BuildNode,
  root: string,
  mavenProjects: readonly MavenProject[],
): BuildNodeContext | null {
  const absolute = (path: string) => (isAbsolutePath(path) ? path : path ? `${root}/${path}` : root);
  if ("build" in node) {
    const { project } = node;
    return {
      tool: "gradle",
      kind: node.kind === "gradleProject" ? "project" : node.kind,
      name: node.kind === "tasks" ? node.kind : nodeLabel(node),
      projectDir: absolute(project.dir),
      projectFile: project.buildFile === null ? null : absolute(project.buildFile),
      projectPath: project.path,
    };
  }
  const project =
    node.kind === "dependency"
      ? mavenProjects.find((p) => p.pom === node.pom)
      : "project" in node
        ? node.project
        : undefined;
  if (!project) return null;
  // Folders are named in the interface language: a plugin gets the same name in any.
  const folder = node.kind === "lifecycle" || node.kind === "plugins" || node.kind === "dependencies";
  const name =
    node.kind === "mavenProject"
      ? project.artifactId
      : node.kind === "plugin"
        ? pluginCoordinates(node.plugin)
        : folder
          ? node.kind
          : nodeLabel(node);
  return {
    tool: "maven",
    kind: node.kind === "mavenProject" ? "project" : node.kind,
    name,
    projectDir: absolute(project.dir),
    projectFile: absolute(project.pom),
    projectPath: null,
  };
}

export function nodeIcon(node: BuildNode): string {
  switch (node.kind) {
    case "profiles":
      return "maven-profiles";
    case "profile":
      return "maven-profiles";
    case "mavenProject":
      // Every Maven module shows the Maven logo, including aggregated submodules.
      return "maven-project";
    case "lifecycle":
    case "plugins":
    case "tasks":
      return "folder";
    case "runConfigs":
      return node.configs[0]?.kind === "maven" ? "build-task" : "folder";
    case "plugin":
      return "maven-plugin";
    case "goal":
      return "maven-plugin-goal";
    case "dependencies":
      return "folder-library";
    case "dependency":
      return "library";
    case "gradleProject":
      return "file-gradle";
    case "taskGroup":
      return "build-task-group";
    case "runConfig":
      return node.config.kind === "maven" ? "file-maven" : "build-task";
    case "phase":
    case "task":
      return "build-task";
  }
}

/** Nodes that run something on double-click / Enter. */
export function isRunnable(node: BuildNode): boolean {
  return node.kind === "phase" || node.kind === "goal" || node.kind === "task" || node.kind === "runConfig";
}

// ---------------------------------------------------------------------------
// Run configurations

const MAVEN_TEST_GOALS = /^(test|verify|integration-test|install|deploy|surefire:test|failsafe:integration-test)$/;

/** Splits a command line into arguments (double / single quotes group). */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}

/** The Maven command a typed line may start with; `mvnd` is the Maven Daemon's. */
export const MAVEN_COMMAND = /^(?:(?:\.[/\\])?mvnw?(?:\.cmd)?|mvnd(?:\.(?:cmd|exe|sh))?)(?=\s|$)/i;

/** Goals typed in "Execute Maven Goal" (a leading `mvn` / `mvnw` / `mvnd` is ignored). */
export function parseGoalLine(line: string): string[] {
  const args = splitArgs(line.trim());
  if (args[0] && !args[0].replace(MAVEN_COMMAND, "")) args.shift();
  return args;
}

/** Tasks typed in "Execute Gradle Task" (a leading `gradle` / `gradlew` is ignored). */
export function parseTaskLine(line: string): string[] {
  const args = splitArgs(line.trim());
  if (args[0] && /^(\.[/\\])?gradlew?(\.bat)?$/i.test(args[0])) args.shift();
  return args;
}

export function mavenArgs(
  goals: readonly string[],
  model: Pick<MavenModel, "profiles">,
  options: MavenRunOptions,
): string[] {
  const args = [...goals];
  const has = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  if (options.offline && !has("-o") && !has("--offline")) args.push("-o");
  if (options.skipTests && !has("-DskipTests")) args.push("-DskipTests");
  const profiles = profilesArg(model.profiles, options.profiles);
  if (
    profiles &&
    !args.some((a) => a.startsWith("-P") || a === "--activate-profiles" || a.startsWith("--activate-profiles="))
  )
    args.push(`-P${profiles}`);
  return args;
}

/** Maven CLI flags whose value is the next argument (never rewritten as a plugin goal). */
const MAVEN_FLAGS_WITH_VALUE = new Set([
  "-f",
  "--file",
  "-s",
  "--settings",
  "-gs",
  "--global-settings",
  "-P",
  "--activate-profiles",
  "-pl",
  "--projects",
  "-rf",
  "--resume-from",
  "-l",
  "--log-file",
  "-T",
  "--threads",
  "-t",
  "--toolchains",
  "-gt",
  "--global-toolchains",
  "-b",
  "--builder",
  "-emp",
  "--encrypt-master-password",
  "-ep",
  "--encrypt-password",
]);

/**
 * Rewrites `prefix:goal` (and `prefix:goal@execution`) to the plugin's coordinates
 * (`groupId:artifactId[:version]:goal`) when the project's effective model (inherited
 * plugins included) has a plugin with that prefix: Maven itself only finds prefixes of
 * its default plugin groups when the plugin's metadata isn't in the repositories.
 */
export function resolveMavenGoals(goals: readonly string[], project: MavenProject): string[] {
  let skipNext = false;
  return goals.map((token) => {
    if (skipNext) {
      skipNext = false;
      return token;
    }
    if (MAVEN_FLAGS_WITH_VALUE.has(token)) {
      skipNext = true;
      return token;
    }
    if (token.startsWith("-") || token.includes("/") || token.includes("\\")) return token;
    const colon = token.indexOf(":");
    if (colon <= 0 || colon !== token.lastIndexOf(":")) return token;
    const prefix = token.slice(0, colon);
    const goal = token.slice(colon + 1);
    if (!goal) return token;
    const plugin = project.plugins.find((p) => p.prefix === prefix && p.groupId && p.artifactId);
    return plugin ? `${pluginCoordinates(plugin)}:${goal}` : token;
  });
}

/** IDEA names Maven configurations `<project> [goal1,goal2]`. */
export function mavenConfigName(project: MavenProject, goals: readonly string[]): string {
  return `${mavenProjectLabel(project)} [${goals.filter((g) => !g.startsWith("-")).join(",")}]`;
}

export function mavenGoalConfig(
  project: MavenProject,
  goals: readonly string[],
  model: Pick<MavenModel, "profiles">,
  options: MavenRunOptions,
): RunConfig {
  const args = mavenArgs(
    resolveMavenGoals(goals, project),
    { profiles: model.profiles.filter((p) => p.projectRoot === project.projectRoot) },
    options,
  );
  const pomFile = alternatePomFile(project);
  if (
    pomFile &&
    !goals.some((arg) => arg === "-f" || arg === "--file" || arg.startsWith("--file=") || arg.startsWith("-f="))
  ) {
    const endOfOptions = args.indexOf("--");
    args.splice(endOfOptions < 0 ? args.length : endOfOptions, 0, "-f", pomFile);
  }
  return {
    id: `maven:goal:${project.pom}:${goals.join(" ")}`,
    name: mavenConfigName(project, goals),
    kind: "maven",
    command: /(?:^|[/\\])mvnw(?:\.cmd|\.bat)?$/i.test(project.command) ? project.command : "mvn",
    args,
    cwd: project.dir || null,
    // The model's `JAVA_HOME` is derived from Settings when it was built; freezing it here would
    // keep an outdated Maven runner JRE after the setting changes (#2433). The launcher resolves it.
    env: {},
    detected: false,
    isTest: !options.skipTests && !args.includes("-DskipTests") && goals.some((g) => MAVEN_TEST_GOALS.test(g)),
    debugAdapter: null,
  };
}

/** `:app:test` for task `test` of `:app`, plain `test` in the root project. */
export function gradleTaskPath(project: GradleProject, task: string): string {
  return project.path === ":" ? task : `${project.path}:${task}`;
}

/**
 * Whether one of the builds has a task named `test`: `-x test` fails the whole run with
 * "Task 'test' not found" in a build without one (Kotlin Multiplatform, non-JVM builds).
 */
export function gradleHasTestTask(models: readonly GradleModel[]): boolean {
  return models.some((m) => m.projects.some((p) => p.tasks.some((t) => t.name === "test")));
}

/** Whether the command line already excludes the `test` task (`-x test`, `-xtest`, `--exclude-task test`). */
function excludesTest(args: readonly string[]): boolean {
  return args.some((a, i) => {
    const value =
      a === "-x" || a === "--exclude-task"
        ? args[i + 1]
        : a.startsWith("--exclude-task=")
          ? a.slice("--exclude-task=".length)
          : a.startsWith("-x")
            ? a.slice(2)
            : undefined;
    return value === "test";
  });
}

/**
 * Gradle options whose value is the next argument and not a task: command-line options
 * (`-x`/`--exclude-task` names a task, so it is not here) and the value options of the
 * built-in tasks (`test --tests`, `tasks --group`, `wrapper --gradle-version`, …).
 */
const GRADLE_OPTIONS_WITH_VALUE = new Set([
  "-b",
  "--build-file",
  "-c",
  "--settings-file",
  "-g",
  "--gradle-user-home",
  "-p",
  "--project-dir",
  "--project-cache-dir",
  "-I",
  "--init-script",
  "-D",
  "--system-prop",
  "-P",
  "--project-prop",
  "-F",
  "--dependency-verification",
  "-M",
  "--write-verification-metadata",
  "--console",
  "--warning-mode",
  "--max-workers",
  "--priority",
  "--include-build",
  "--update-locks",
  "--configuration-cache-problems",
  "--tests",
  "--dependency",
  "--configuration",
  "--task",
  "--type",
  "--dsl",
  "--package",
  "--project-name",
  "--test-framework",
  "--gradle-version",
  "--distribution-type",
  "--gradle-distribution-url",
  "--gradle-distribution-sha256-sum",
  "--args",
  "--jvm-version",
  "--jvm-vendor",
  "--group",
  "--property",
  "--variant",
  "--java-version",
  "--insecure-protocol",
  "--network-timeout",
]);

export function gradleTaskConfig(
  model: GradleModel,
  project: GradleProject,
  tasks: readonly string[],
  options: GradleRunOptions,
): RunConfig {
  // The value of an option such as `--tests com.Foo` is not a task and keeps its text.
  const args: string[] = [];
  const names: string[] = [];
  let value = false;
  for (const t of tasks) {
    if (value || t.startsWith("-")) {
      args.push(t);
      value = !value && GRADLE_OPTIONS_WITH_VALUE.has(t);
    } else {
      args.push(t.startsWith(":") ? t : gradleTaskPath(project, t));
      names.push(t);
    }
  }
  if (options.offline && !args.includes("--offline")) args.push("--offline");
  // Typed task names are project-path prefixed above, so the typed line is the one to inspect.
  if (options.skipTests && gradleHasTestTask([model]) && !excludesTest(tasks)) args.push("-x", "test");
  const android = model.projects.some((p) => p.android);
  // Synced builds report their `Test` tasks (`unitTests`, `functionalTest`); the names cover
  // aggregate tasks (`check`, `build`) and builds not synced yet.
  const isTest = (t: string) =>
    isSyncedGradleTestTask(model.projects, t) ||
    /(^|:)(test|check|build|integrationTest)$/.test(t) ||
    (android && /(^|:)test\w+UnitTest$/.test(t));
  return {
    id: `gradle:task:${JSON.stringify([model.dir, project.path])}:${tasks.join(" ")}`,
    name: `${project.name} [${names.join(",")}]`,
    kind: "gradle",
    command: model.command,
    args,
    cwd: model.dir || null,
    // As for Maven: the Gradle JVM / `JAVA_HOME` is derived from Settings at launch, not frozen here.
    env: {},
    detected: false,
    isTest: !options.skipTests && gradleRunTasks(args).some(isTest),
    debugAdapter: null,
  };
}

/** Applies the current toggles to a saved configuration started from the tree (`hasTestTask`: see {@link gradleHasTestTask}). */
export function withGradleOptions(config: RunConfig, options: GradleRunOptions, hasTestTask = true): RunConfig {
  let args = config.args;
  if (options.offline && !args.includes("--offline")) args = [...args, "--offline"];
  if (options.skipTests && hasTestTask && !excludesTest(args)) args = [...args, "-x", "test"];
  return args === config.args ? config : { ...config, args };
}

// ---------------------------------------------------------------------------
// Execute Goal completion

export interface Completion {
  /** The whole line after accepting. */
  line: string;
  /** The completed word. */
  label: string;
  detail?: string;
}

/** Completes the last word of `line` with phases and `prefix:goal`s of `plugins`. */
export function goalCompletions(
  line: string,
  plugins: readonly MavenPlugin[],
  history: readonly string[] = [],
): Completion[] {
  const at = /\S*$/.exec(line)!.index;
  const head = line.slice(0, at);
  const word = line.slice(at).toLowerCase();
  const out: Completion[] = [];
  // Already-typed goals are not offered again.
  const seen = new Set<string>(parseGoalLine(head));
  const push = (label: string, detail?: string) => {
    if (seen.has(label) || !label.toLowerCase().startsWith(word)) return;
    seen.add(label);
    out.push({ line: head + label, label, detail });
  };
  if (!head.trim())
    for (const h of history)
      if (h.toLowerCase().startsWith(line.toLowerCase()) && h !== line)
        out.push({ line: h, label: h, detail: "recent" });
  if (word.startsWith("-")) return out;
  for (const phase of [...LIFECYCLE, ...ALL_PHASES]) push(phase, "phase");
  const goals = plugins.flatMap((p) => p.goals.map((g) => ({ label: `${p.prefix}:${g}`, detail: p.artifactId })));
  goals.sort((a, b) => a.label.localeCompare(b.label));
  for (const g of goals) push(g.label, g.detail);
  return out;
}

/** Completes the last word of `line` with `tasks` (names and `:project:task` paths). */
export function taskCompletions(line: string, model: GradleModel, history: readonly string[] = []): Completion[] {
  const at = /\S*$/.exec(line)!.index;
  const head = line.slice(0, at);
  const word = line.slice(at).toLowerCase();
  const out: Completion[] = [];
  // Already-typed tasks are not offered again.
  const seen = new Set<string>(parseTaskLine(head));
  if (!head.trim())
    for (const h of history)
      if (h.toLowerCase().startsWith(line.toLowerCase()) && h !== line)
        out.push({ line: h, label: h, detail: "recent" });
  for (const p of model.projects) {
    for (const t of p.tasks) {
      const label = p.path === ":" ? t.name : `${p.path}:${t.name}`;
      if (seen.has(label) || !(label.toLowerCase().startsWith(word) || t.name.toLowerCase().startsWith(word))) continue;
      seen.add(label);
      out.push({ line: head + label, label, detail: t.group });
    }
  }
  return out.sort((a, b) =>
    a.detail === "recent"
      ? -1
      : b.detail === "recent"
        ? 1
        : a.label.length - b.label.length || a.label.localeCompare(b.label),
  );
}

/**
 * Keys of every expandable node below `roots` (Expand All). Dependency nodes are
 * not opened (transitive trees can be huge); their "Dependencies" folder is.
 */
export function expandableKeys(
  roots: readonly BuildNode[],
  children: (n: BuildNode) => BuildNode[] | undefined,
): Set<string> {
  const out = new Set<string>();
  const walk = (nodes: readonly BuildNode[]) => {
    for (const n of nodes) {
      if (n.kind === "dependency") continue;
      const kids = children(n);
      if (!kids?.length) continue;
      out.add(n.key);
      walk(kids);
    }
  };
  walk(roots);
  return out;
}

/** One line for each dependency whose POM the last sync did not find, with the first projects that use it. */
export function missingPomLines(maven: Pick<MavenModel, "missingPoms">): string[] {
  return (maven.missingPoms ?? []).map(({ dependency, modules }) => {
    const projects = modules.slice(0, 3).join(", ") + (modules.length > 3 ? ", …" : "");
    return tx`Missing POM: ${dependency} (${projects})`;
  });
}
