/** Runs the module JDK's `javadoc` in the Run tool window, then opens the pages it wrote. */
import { executeAction } from "@/platform/actions";
import { parseArgs } from "@/platform/commandLine";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId, type JavadocRequest, type RunConfig } from "@/platform/ipc";
import { CLASSPATH, TEST_CLASSPATH, prepareJavaLaunch } from "@/platform/javaLaunch";
import { downloadJdkActions, requiredJdk } from "@/platform/jdk";
import type { JvmModule } from "@/platform/jvmModules";
import { useProject } from "@/platform/project";
import { hostOs } from "@/platform/remote";
import { followLaunchBuild, maybeEditorService, notifications } from "@/workbench/contributions";
import { upsertTaskSoon } from "@/workbench/tasks";
import { moduleSources, type JavadocOptions, type JavadocRequestState } from "./model";

export const ACTION = "java.generateJavadoc";

export const notify = (n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) =>
  notifications().notify({ group: "run", key: "javadoc", userInitiated: true, ...n });

const runConfig = (module: JvmModule, command: string, args: string[]): RunConfig => ({
  id: `${ACTION}:${module.dir}`,
  name: `Javadoc (${module.name})`,
  kind: "external",
  command,
  args,
  cwd: null,
  module: module.dir,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
});

/** Finds the sources and their classpath; Gradle may run for them, so it shows in the status bar. */
async function prepare(module: JvmModule, options: JavadocRequest) {
  const request = nextRequestId();
  const task = {
    id: `javadoc:${request}`,
    title: tx`Preparing Javadoc (${module.name})`,
    message: null,
    fraction: null,
    cancel: () => void commands.cancelRequest(request).catch(() => {}),
  };
  upsertTaskSoon({ ...task, done: false });
  try {
    return await call(commands.javaJavadoc(options, request));
  } finally {
    upsertTaskSoon({ ...task, done: true });
  }
}

export async function generateJavadoc(
  { root, modules, module }: JavadocRequestState,
  options: JavadocOptions,
): Promise<void> {
  const current = () => useProject.getState().project?.root === root;
  try {
    // Built like a launch of the module: the sources need what it generates and the modules they use.
    // One with compile errors is documented as far as `javadoc` can read it.
    const request = nextRequestId();
    const toBuild = runConfig(module, "java", ["-cp", options.tests ? TEST_CLASSPATH : CLASSPATH, "javadoc"]);
    const { info } = await prepareJavaLaunch(toBuild, {
      request,
      signal: new AbortController().signal,
      policy: "makeAndContinueOnErrors",
      includeProvided: true,
      build: followLaunchBuild(request, tx`Build before launch: ${toBuild.name}`),
      saveAll: async () => {
        await maybeEditorService()?.saveAll();
      },
    });
    if (!current()) return;
    const jdkHint = info.hints.find((h) => requiredJdk(h));
    if (jdkHint) throw new Error(jdkHint);
    const java = info.javaExec ?? "java";
    const launch = await prepare(module, {
      module: module.dir,
      test: options.tests,
      java,
      classPaths: info.classPaths,
      modulePaths: info.modulePaths,
      ...moduleSources(module.dir, modules, options.tests),
      output: options.output,
      args: [`-${options.visibility}`, ...parseArgs(options.args, hostOs() === "windows")],
    });
    if (!current()) return;
    if (!launch) {
      notify({
        level: "error",
        title: "Generate Javadoc needs a JDK",
        body:
          java === "java"
            ? tx`No JDK was found for module '${module.name}'. Choose one in Project Structure.`
            : tx`Module '${module.name}' uses ${java}, which has no javadoc. Choose another JDK in Project Structure.`,
        actions: [{ label: "Project Structure…", run: () => void executeAction("file.projectStructure", "project") }],
      });
      return;
    }
    if (!launch.sources) {
      notify({
        level: "warning",
        title: "No Java sources to document",
        body: tx`Module '${module.name}' has no Java files in its source folders.`,
      });
      return;
    }
    await executeAction("run.runConfig", {
      config: { ...runConfig(module, launch.program, launch.args), module: null },
      onExit: (code: number | null) => {
        if (code === 0 && options.open && current()) void executeAction("web.openInBrowser", { path: launch.index });
      },
    });
  } catch (e) {
    if (isCancelled(e) || !current()) return;
    const message = e instanceof Error ? e.message : String(e);
    notify({
      level: "error",
      title: "Couldn't generate the Javadoc",
      body: message,
      actions: downloadJdkActions(message),
    });
  }
}
