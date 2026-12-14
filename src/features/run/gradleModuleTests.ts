import type { AndroidModule, GradleProject, RunConfig } from "@/platform/ipc";
import { useAndroidModules } from "@/platform/android";
import { relativePath, useProject } from "@/platform/project";
import { scanJvmTargets } from "./jvmTargets";
import { useBuildModel } from "@/platform/buildModel";

const slashes = (path: string) => path.replace(/\\/g, "/");

const gradleProjects = (): GradleProject[] => (useBuildModel.getState().model?.gradle ?? []).flatMap((g) => g.projects);

const projectOf = (module: string) => gradleProjects().find((p) => slashes(p.dir) === slashes(module));

/** The `Test` tasks running the source folder that holds `path` (project-relative). */
function tasksHolding(module: string, path: string) {
  const target = slashes(path);
  const holds = (folder: string) => target === slashes(folder) || target.startsWith(`${slashes(folder)}/`);
  return (projectOf(module)?.testTasks ?? []).filter((t) => t.sourceFolders.some(holds));
}

/**
 * The unit test task of an Android module's selected build variant (`testFreeDebugUnitTest`, which
 * the model lists first); undefined for other modules. Its `test` only starts every variant's
 * task, and takes no `--tests`.
 */
function androidUnitTestTask(module: string): string | undefined {
  const project = projectOf(module);
  return project?.android ? project.testTasks?.find((t) => /^test.+UnitTest$/.test(t.name))?.name : undefined;
}

/**
 * The `Test` task running the tests under `path` (project-relative) in the Gradle project in
 * `module`: the one whose source folders hold it, as Gradle reported them; `test` (an Android
 * module's unit test task) when none does or without a path, and before a sync. `test` wins when
 * it runs the same folder as another task.
 */
export function unitTestTaskFor(module: string, path: string | undefined): string {
  const named = projectOf(module)?.testTasks?.some((t) => t.name === "test");
  const fallback = named ? "test" : (androidUnitTestTask(module) ?? "test");
  if (path === undefined) return fallback;
  const holding = tasksHolding(module, path);
  return holding.find((t) => t.name === "test")?.name ?? holding[0]?.name ?? fallback;
}

export const isAndroidModule = (module: string): boolean => !!projectOf(module)?.android;

/** Whether `module` is an Android module none of whose variants has unit tests. */
export const androidWithoutUnitTests = (module: string): boolean =>
  isAndroidModule(module) && androidUnitTestTask(module) === undefined;

/**
 * Whether no unit test task of an Android module runs the test at `path`: it needs a device
 * (`src/androidTest`), only variants without unit tests hold it (`src/testRelease` with AGP 9), the
 * module keeps its tests elsewhere, or has none at all. Other unreported folders may still be shared
 * with the unit tests (`src/commonTest` of a multiplatform module).
 */
export function outsideUnitTests(module: string, path: string): boolean {
  const project = projectOf(module);
  if (!project?.android || tasksHolding(module, path).length) return false;
  if (androidWithoutUnitTests(module)) return true;
  const target = slashes(path);
  // `src/test` itself holds the reported `src/test/java`.
  const inside = project.testTasks?.some((t) => t.sourceFolders.some((f) => slashes(f).startsWith(`${target}/`)));
  return !inside && /(^|\/)src\/(android(Instrumented)?Test|test)[^/]*(\/|$)/.test(target);
}

/** Whether no Gradle task runs the test at `path` of an Android module, on a device either. */
export const androidTestUnavailable = (module: string, path: string): boolean =>
  outsideUnitTests(module, path) && !deviceTestTask(module, path);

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
  const task = unitTestTaskFor(module, path);
  const owner = gradleOwnerFor(module, base);
  if (!owner && task === "test") return base;
  return {
    ...base,
    cwd: owner ? owner.dir : base.cwd,
    args: base.args.map((a) => (a === "test" ? (owner ? `${owner.path}:${task}` : task) : a)),
  };
}

const ANDROID_TEST_FILE = /^src\/(androidTest|test)(?:[A-Z][^/]*)?\/(?:java|kotlin)\/(.+)\.(?:kt|java)$/;

/** The standard Android test set and class path of the file at `path` in `module`. */
function androidTestFile(module: string, path: string): RegExpExecArray | null {
  const file = slashes(module ? path.slice(module.length + 1) : path);
  return file.startsWith("src/testFixtures") ? null : ANDROID_TEST_FILE.exec(file);
}

function androidModuleAt(module: string): AndroidModule | undefined {
  const root = useProject.getState().project?.root;
  if (!root) return undefined;
  return useAndroidModules.getState().modules.find((m) => {
    const dir = slashes(m.dir);
    return (dir === slashes(root) ? "" : relativePath(slashes(root), dir)) === slashes(module);
  });
}

/** The chosen variant's connected test task when `path` is a device test file of `module`. */
const deviceTestTask = (module: string, path: string): string | null | undefined =>
  androidTestFile(module, path)?.[1] === "androidTest" ? androidModuleAt(module)?.androidTestTask : undefined;

export const instrumentationClass = "-Pandroid.testInstrumentationRunnerArguments.class=";

/** Android's aggregate test task cannot take --tests. Use the selected variant's task
 * and, for device tests, pass binary class names to the instrumentation runner.
 * undefined leaves non-Android modules to the regular Gradle resolver, and local unit tests too
 * once the build model lists their tasks: the chosen variant may have none. */
export function androidFileTest(
  base: RunConfig,
  module: string,
  path: string,
  content?: string,
): RunConfig | null | undefined {
  const match = androidTestFile(module, path);
  const android = match && androidModuleAt(module);
  if (!android) return undefined;
  const device = match[1] === "androidTest";
  if (!device && projectOf(module)?.android) return undefined;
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
