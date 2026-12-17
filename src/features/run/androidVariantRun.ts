/**
 * Runs again of an Android unit test follow the Build Variant chooser: the configuration an editor
 * gutter, a folder or a JUnit form made keeps the task of the variant chosen back then
 * (`:app:testFreeDebugUnitTest`), so a launch picks the task anew. A Gradle configuration the user
 * saved or edited runs the tasks written in it.
 */
import { call, commands, type GradleProject, type GradleTestTask, type RunConfig } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import {
  androidTestUnavailable,
  androidWithoutUnitTests,
  isAndroidModule,
  outsideUnitTests,
  unitTestTaskFor,
} from "./gradleModuleTests";

const slashes = (path: string) => path.replace(/\\/g, "/");
const UNIT_TEST_TASK = /^(?:(.*):)?(test.+UnitTest)$/;

/** The files under `folder` (absolute) declaring the classes `names`, from the project's index. */
type FindClasses = (names: string[], folder: string) => Promise<{ name: string; path: string }[]>;

const findClasses: FindClasses = (names, folder) => call(commands.findSymbolsNamed(names, folder));

function absolute(path: string): string {
  const root = slashes(useProject.getState().project?.root ?? "");
  return isAbsolutePath(path) ? slashes(path) : path ? `${root}/${slashes(path)}` : root;
}

/** The Android module whose task `gradlePath` (`:app`, none for the build's root project) addresses from `cwd`. */
function moduleAt(cwd: string | null, gradlePath: string | undefined): GradleProject | undefined {
  const build = slashes(cwd ?? "");
  const projects = (useBuildModel.getState().model?.gradle ?? []).find((g) => slashes(g.dir) === build)?.projects;
  return projects?.find((p) => p.android && p.path === (gradlePath || ":"));
}

/** The test file or folder an editor-made configuration runs: its id ends with it (`context:gradle:test:app/src/…`). */
const testPathOf = (id: string, dir: string) =>
  id.split(":").find((part) => (dir ? part === dir || part.startsWith(`${dir}/`) : part.startsWith("src/")));

/** The top-level class a `--tests` filter names (`demo.TierTest$Inner.deep`); none for a pattern. */
function classOf(filter: string): { name: string; folder: string } | null {
  const [, pkg, name] = /^((?:\w+\.)*?)([A-Z]\w*)/.exec(filter) ?? [];
  return name ? { name, folder: pkg!.slice(0, -1).replace(/\./g, "/") } : null;
}

/** The files among `found` that declare `cls`. */
function filesOf(cls: { name: string; folder: string }, found: { name: string; path: string }[]): string[] {
  const paths = found.filter((f) => f.name === cls.name).map((f) => slashes(f.path));
  // Kotlin files need not follow their package; one that does wins over a class of another package.
  const own = paths.filter((p) => p.slice(0, p.lastIndexOf("/")).endsWith(`/${cls.folder}`));
  return own.length ? own : paths;
}

/**
 * Why the unit test task of the Android module in `module` can't run a JUnit form's tests, or null:
 * the module has no unit tests, or `className` is only in folders they don't hold (`src/androidTest`).
 */
export async function unitTestProblem(
  module: string,
  className: string | undefined,
  find: FindClasses = findClasses,
): Promise<string | null> {
  const dir = slashes(module);
  if (!isAndroidModule(dir)) return null;
  const name = dir || ".";
  if (androidWithoutUnitTests(dir)) return tx`The Android module ${name} has no unit tests`;
  const cls = className ? classOf(className) : null;
  if (!cls || !className) return null;
  const root = absolute("");
  const files = filesOf(cls, await find([cls.name], absolute(dir)).catch(() => []));
  const runs = (file: string) => !outsideUnitTests(dir, file.slice(root.length + 1));
  if (!files.length || files.some(runs)) return null;
  return tx`No unit test task runs ${className}. Run a test in src/androidTest from the editor: it needs a device.`;
}

/**
 * The task running `path`, or the tests named by `filters`, with the chosen variant. Named tests
 * found only in other variants' folders (`src/testPaid`) go to the closest variant holding them all.
 */
async function taskNow(
  project: GradleProject,
  path: string | undefined,
  filters: readonly string[],
  find: FindClasses,
): Promise<string> {
  const chosen = unitTestTaskFor(slashes(project.dir), path);
  // A file's own folder already decided.
  if (path !== undefined && /\.(kt|java)$/.test(path)) return chosen;
  const tasks = project.testTasks ?? [];
  const classes = filters.map(classOf).filter((c) => c !== null);
  if (!classes.length) return chosen;
  const names = [...new Set(classes.map((c) => c.name))];
  const found = await find(names, absolute(project.dir)).catch(() => []);
  const folders = [...new Set(tasks.flatMap((t) => t.sourceFolders))];
  const holders = classes
    .map((c) => {
      const paths = filesOf(c, found);
      return folders.filter((folder) => paths.some((p) => p.startsWith(`${absolute(folder)}/`)));
    })
    .filter((held) => held.length > 0);
  const runsAll = (t: GradleTestTask) => holders.every((held) => held.some((f) => t.sourceFolders.includes(f)));
  // Listed closest to the chosen variant first.
  const order = [...tasks.filter((t) => t.name === chosen), ...tasks.filter((t) => t.name !== chosen)];
  return order.find(runsAll)?.name ?? chosen;
}

/**
 * Whether a launch of `config` picks its unit test task anew: a JUnit form's, or one the IDE made
 * (`detected`: saving or editing a configuration makes it the user's).
 */
export function followsVariant(config: RunConfig): boolean {
  const made = config.kind === "gradle" && config.detected;
  return (made || config.kind === "junit") && config.args.some((a) => UNIT_TEST_TASK.test(a));
}

/** `config` with its Android unit test tasks as the chosen build variants have them now. */
export async function withChosenVariant(config: RunConfig, find: FindClasses = findClasses): Promise<RunConfig> {
  if (!followsVariant(config)) return config;
  const args = [...config.args];
  for (let i = 0; i < args.length; i++) {
    const [, gradlePath, task] = UNIT_TEST_TASK.exec(args[i]!) ?? [];
    if (!task || ["--tests", "-x", "--exclude-task"].includes(args[i - 1] ?? "")) continue;
    const project = moduleAt(config.cwd, gradlePath);
    if (!project) continue;
    const dir = slashes(project.dir);
    const path = config.kind === "junit" ? undefined : testPathOf(config.id, dir);
    if (androidTestUnavailable(dir, path ?? dir)) continue;
    const filters: string[] = [];
    for (let j = i + 1; args[j] === "--tests"; j += 2) filters.push(args[j + 1] ?? "");
    // oxlint-disable-next-line no-await-in-loop -- one or two modules; each asks the index once
    args[i] = args[i]!.slice(0, -task.length) + (await taskNow(project, path, filters, find));
  }
  return args.every((a, i) => a === config.args[i]) ? config : { ...config, args };
}
