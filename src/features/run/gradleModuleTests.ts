import type { GradleProject, RunConfig } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";

const slashes = (path: string) => path.replace(/\\/g, "/");

const gradleProjects = (): GradleProject[] => (useBuildModel.getState().model?.gradle ?? []).flatMap((g) => g.projects);

const testTasksOf = (module: string) =>
  gradleProjects().find((p) => slashes(p.dir) === slashes(module))?.testTasks ?? [];

/**
 * The unit test task of an Android module's selected build variant (`testFreeDebugUnitTest`, which
 * the model lists first); undefined for other modules. Its `test` only starts every variant's
 * task, and takes no `--tests`.
 */
const androidUnitTestTask = (module: string) => testTasksOf(module).find((t) => /^test.+UnitTest$/.test(t.name))?.name;

/**
 * The `Test` task running the tests under `path` (project-relative) in the Gradle project in
 * `module`: the one whose source folders hold it, as Gradle reported them; `test` (an Android
 * module's unit test task) when none does or without a path, and before a sync. `test` wins when
 * it runs the same folder as another task.
 */
function testTaskFor(module: string, path: string | undefined): string {
  const tasks = testTasksOf(module);
  const fallback = tasks.some((t) => t.name === "test") ? "test" : (androidUnitTestTask(module) ?? "test");
  if (path === undefined) return fallback;
  const target = slashes(path);
  const holds = (folder: string) => target === slashes(folder) || target.startsWith(`${slashes(folder)}/`);
  const holding = tasks.filter((t) => t.sourceFolders.some(holds));
  return holding.find((t) => t.name === "test")?.name ?? holding[0]?.name ?? fallback;
}

/** A test of an Android module that runs on a device (`src/androidTest`), which no `Test` task runs. */
export function isAndroidDeviceTest(module: string, path: string): boolean {
  return (
    /(^|\/)src\/android(Instrumented)?Test[^/]*\//.test(slashes(path)) && androidUnitTestTask(module) !== undefined
  );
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
