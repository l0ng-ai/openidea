/**
 * Build › Android (shown in projects whose Gradle sync reported Android modules): builds the APK or
 * App Bundle of the application modules' selected Build Variant and cleans the build, in the Run
 * tool window. A finished build's notification leads to its files.
 */
import { registerActions, type Action } from "@/platform/actions";
import { useAndroidModules } from "@/platform/android";
import { useBuildModel } from "@/platform/buildModel";
import { useContextKeys } from "@/platform/context";
import { canRevealInFileManager, revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { tx } from "@/platform/i18n";
import { call, commands, type AndroidModule, type GradleModel, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, registerMenuSlotItem } from "@/workbench/contributions";
import { gradleContainsModule } from "./gradleRun";
import { runToExit } from "./flutterBuild";

type Output = "apk" | "bundle";

/** The native Build menu's Android submenu (`ide_host::menu::DYNAMIC_ANDROID_BUILD`). */
const ANDROID_BUILD_SLOT = "androidBuild";

/** `:app:assembleFreeDebug`, or `:app:bundleFreeDebug`, of the module's selected variant. */
function outputTask(module: AndroidModule, output: Output): string | null {
  const assemble = module.assembleTask;
  if (module.kind !== "application" || !assemble) return null;
  return output === "apk" ? assemble : assemble.replace(/:assemble([^:]*)$/, ":bundle$1");
}

/** Where the Android Gradle plugin puts the variant's files, below the module's folder. */
function outputDir(module: AndroidModule, output: Output): string | null {
  const variant = module.variants.find((v) => v.name === module.selected);
  if (!variant) return null;
  if (output === "bundle") return `${module.dir}/build/outputs/bundle/${variant.name}`;
  const flavors = variant.flavors.map((f, i) => (i === 0 ? f : f.charAt(0).toUpperCase() + f.slice(1))).join("");
  return `${module.dir}/build/outputs/apk/${flavors ? `${flavors}/` : ""}${variant.buildType}`;
}

/** The Android modules by the Gradle build they belong to. */
function modulesByBuild(): [GradleModel, AndroidModule[]][] {
  const root = useProject.getState().project?.root;
  const { model } = useBuildModel.getState();
  if (!root || !model?.gradle) return [];
  const left = new Set(useAndroidModules.getState().modules);
  const builds: [GradleModel, AndroidModule[]][] = [];
  for (const gradle of model.gradle) {
    const modules = [...left].filter((m) => gradleContainsModule(gradle, root, m.dir));
    modules.forEach((m) => left.delete(m));
    if (modules.length) builds.push([gradle, modules]);
  }
  return builds;
}

function gradleConfig(gradle: GradleModel, tasks: string[], name: string): RunConfig {
  return {
    id: `android:build:${gradle.dir}:${tasks.join(" ")}`,
    name,
    kind: "gradle",
    command: gradle.command,
    args: [...tasks, ...(useBuildModel.getState().gradleOffline ? ["--offline"] : [])],
    cwd: gradle.dir || null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
  };
}

/** The files the build left in `dirs`; a module with its own build folder has none there. */
async function builtFiles(dirs: string[], extension: string): Promise<string[]> {
  const lists = await Promise.all(dirs.map((dir) => call(commands.fsReadDir(dir)).catch(() => [])));
  return lists.flat().flatMap((e) => (e.name.endsWith(extension) ? [e.path] : []));
}

async function build(output: Output) {
  const title = output === "apk" ? tx("Build APK") : tx("Build App Bundle");
  const project = useProject.getState().project;
  let found = false;
  for (const [gradle, modules] of modulesByBuild()) {
    const targets = modules.flatMap((module) => {
      const task = outputTask(module, output);
      return task ? [{ task, dir: outputDir(module, output) }] : [];
    });
    if (!targets.length) continue;
    found = true;
    const config = gradleConfig(
      gradle,
      targets.map((t) => t.task),
      title,
    );
    // oxlint-disable-next-line no-await-in-loop -- one Gradle build at a time; a failed or stopped one ends the rest
    if ((await runToExit(config)) !== 0) return;
    const dirs = targets.flatMap((t) => (t.dir ? [t.dir] : []));
    // oxlint-disable-next-line no-await-in-loop -- see above
    const files = await builtFiles(dirs, output === "apk" ? ".apk" : ".aab");
    if (useProject.getState().project !== project) return;
    notifications().notify({
      group: "run",
      level: "info",
      key: `android.build.${output}`,
      title: output === "apk" ? tx("APK built") : tx("App Bundle built"),
      body: files.join("\n"),
      actions:
        files.length && canRevealInFileManager()
          ? [{ label: revealInFileManagerLabel(), run: () => void revealInFileManager(files) }]
          : [],
    });
  }
  if (!found)
    notifications().notify({
      group: "run",
      level: "warning",
      key: `android.build.${output}`,
      title,
      body: tx("The project has no Android application module with a build variant."),
    });
}

async function clean() {
  for (const [gradle] of modulesByBuild()) {
    // oxlint-disable-next-line no-await-in-loop -- one Gradle build at a time; a failed or stopped one ends the rest
    if ((await runToExit(gradleConfig(gradle, ["clean"], tx("Clean Project")))) !== 0) return;
  }
}

export function registerAndroidBuildActions(): () => void {
  const actions: Action[] = [
    {
      id: "android.build.apk",
      title: "Build APK",
      category: "Android",
      keywords: ["android", "assemble", "generate apk", "gradle"],
      when: "projectOpen && androidProject",
      run: () => void build("apk"),
    },
    {
      id: "android.build.bundle",
      title: "Build App Bundle",
      category: "Android",
      keywords: ["android", "bundle", "aab", "generate app bundle", "gradle"],
      when: "projectOpen && androidProject",
      run: () => void build("bundle"),
    },
    {
      id: "android.clean",
      title: "Clean Project",
      category: "Android",
      keywords: ["android", "clean", "gradle"],
      when: "projectOpen && androidProject",
      run: () => void clean(),
    },
  ];
  const items = actions.map((a) => ({ action: a.id, label: a.title }));
  let inMenu: (() => void)[] = [];
  const sync = (android: boolean) => {
    if (android === inMenu.length > 0) return;
    inMenu.forEach((d) => d());
    inMenu = android ? items.map((item) => registerMenuSlotItem(ANDROID_BUILD_SLOT, item)) : [];
  };
  sync(!!useContextKeys.getState().androidProject);
  const offContext = useContextKeys.subscribe((s) => sync(!!s.androidProject));
  const offActions = registerActions(actions);
  return () => {
    offContext();
    sync(false);
    offActions();
  };
}
