import type { GradleProject, RunConfig } from "@/platform/ipc";
import { useAndroidModules } from "@/platform/android";
import { relativePath, useProject } from "@/platform/project";
import { scanJvmTargets } from "./jvmTargets";
import { useBuildModel } from "@/platform/buildModel";

const slashes = (path: string) => path.replace(/\\/g, "/");

const gradleProjects = (): GradleProject[] => (useBuildModel.getState().model?.gradle ?? []).flatMap((g) => g.projects);

/**
 * The `Test` task running the tests under `path` (project-relative) in the Gradle project in
 * `module`: the one whose source folders hold it, as Gradle reported them; `test` before a sync
 * or when none does. `test` wins when it runs the same folder as another task.
 */
function testTaskFor(module: string, path: string | undefined): string {
  if (path === undefined) return "test";
  const target = slashes(path);
  const holds = (folder: string) => target === slashes(folder) || target.startsWith(`${slashes(folder)}/`);
  const project = gradleProjects().find((p) => slashes(p.dir) === slashes(module));
  const tasks = (project?.testTasks ?? []).filter((t) => t.sourceFolders.some(holds));
  return tasks.find((t) => t.name === "test")?.name ?? tasks[0]?.name ?? "test";
}

/**
 * The Gradle test source folder holding `path` (project-relative), as Gradle reported it, and the
 * package folders below it (`""` for the source folder itself).
 */
export function gradleTestFolder(path: string): { folder: string; packagePath: string } | null {
  const target = slashes(path);
  for (const folder of gradleProjects().flatMap((p) => (p.testTasks ?? []).flatMap((t) => t.sourceFolders))) {
    const f = slashes(folder);
    if (target === f) return { folder: f, packagePath: "" };
    if (target.startsWith(`${f}/`)) return { folder: f, packagePath: target.slice(f.length + 1) };
  }
  return null;
}

/** Whether `task` (`integrationTest`, `:app:integrationTest`) is `test` or another `Test` task Gradle reported. */
export function isGradleTestTask(task: string): boolean {
  const name = task.slice(task.lastIndexOf(":") + 1);
  return name === "test" || gradleProjects().some((p) => p.testTasks?.some((t) => t.name === name));
}

/**
 * The Gradle build and project path a module directory belongs to. `null` for non-Gradle
 * bases and modules the base configuration already runs. Without a loaded model, the Gradle
 * path is guessed from the directory's segments below the build: right for the standard
 * layout the wrapper itself implies.
 */
function gradleOwnerFor(module: string, base: RunConfig): { dir: string | null; path: string } | null {
  if (base.kind !== "gradle" || !module || module === base.cwd) return null;
  const dir = module.replace(/\\/g, "/");
  const gradle = useBuildModel
    .getState()
    .model?.gradle?.find((g) => g.projects.some((p) => p.dir.replace(/\\/g, "/") === dir));
  const project = gradle?.projects.find((p) => p.dir.replace(/\\/g, "/") === dir);
  const build = (base.cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const inBuild = build && dir.startsWith(`${build}/`) ? dir.slice(build.length + 1) : dir;
  return {
    dir: gradle ? gradle.dir || null : base.cwd,
    path: project?.path ?? `:${inBuild.split("/").join(":")}`,
  };
}

/**
 * `base`, a Gradle test configuration, narrowed to the subproject in `module`: it runs from the
 * build root, where `./gradlew` resolves, with its `test` task qualified by the subproject's
 * Gradle path (`services/api` → `:services:api:test`). `--tests` on the plain `test` task
 * filters every subproject's tests, and one without a match fails the build ("No tests found
 * for given includes") before the subproject holding the test runs. With `path`, the file or
 * folder to test, the task is the one running its source set (`integrationTest` for a JVM test
 * suite): `test` finds no test outside its own source set either.
 */
export function inGradleModule(base: RunConfig, module: string, path?: string): RunConfig {
  if (base.kind !== "gradle") return base;
  const task = testTaskFor(module, path);
  const owner = gradleOwnerFor(module, base);
  if (!owner && task === "test") return base;
  return {
    ...base,
    cwd: owner ? owner.dir : base.cwd,
    args: base.args.map((a) => (a === "test" ? (owner ? `${owner.path}:${task}` : task) : a)),
  };
}

export const instrumentationClass = "-Pandroid.testInstrumentationRunnerArguments.class=";

/** Android's aggregate test task cannot take --tests. Use the selected variant's task
 * and, for device tests, pass binary class names to the instrumentation runner.
 * undefined leaves non-Android modules to the regular Gradle resolver. */
export function androidFileTest(
  base: RunConfig,
  module: string,
  path: string,
  content?: string,
): RunConfig | null | undefined {
  const root = useProject.getState().project?.root;
  if (!root) return undefined;
  const file = module ? path.slice(module.length + 1) : path;
  const match = /^src\/(androidTest|test)(?:[A-Z][^/]*)?\/(?:java|kotlin)\/(.+)\.(?:kt|java)$/.exec(file);
  if (!match || file.startsWith("src/testFixtures")) return undefined;
  const android = useAndroidModules.getState().modules.find((m) => {
    const dir = slashes(m.dir);
    return (dir === slashes(root) ? "" : relativePath(slashes(root), dir)) === slashes(module);
  });
  if (!android) return undefined;
  const device = match[1] === "androidTest";
  const task = device ? android.androidTestTask : android.unitTestTask;
  if (!task) return null;
  const owner = gradleOwnerFor(module, base);
  const args = base.args.map((a) => (a === "test" ? task : a));
  if (device) {
    const suites = content ? scanJvmTargets(content, path, path.endsWith(".kt")).filter((t) => t.kind === "suite") : [];
    const classes = suites.length ? suites.map((t) => t.className).join(",") : match[2]!.replaceAll("/", ".");
    args.push(instrumentationClass + classes);
  } else {
    args.push("--tests", "*" + match[2]!.split("/").pop());
  }
  return { ...base, cwd: owner ? owner.dir : base.cwd, args };
}
