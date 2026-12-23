/** Tools › JShell Console: the module JDK's `jshell` in a terminal tab, with the module's classes and libraries. */
import { activeEditor } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId, type BuildModel, type RunConfig } from "@/platform/ipc";
import { JavaBuildFailedError, jvmModuleDir, prepareJavaLaunch } from "@/platform/javaLaunch";
import { downloadJdkActions, requiredJdk } from "@/platform/jdk";
import { basename, relativePath, useProject } from "@/platform/project";
import { buildPresentation } from "@/platform/projectPresentation";
import { followLaunchBuild, maybeEditorService, notifications } from "@/workbench/contributions";
import { pickItems } from "@/workbench/inputDialogs";

const ACTION = "java.jshellConsole";

export interface ConsoleModule {
  /** Project-relative directory (`""`: the project root), absolute outside the project. */
  dir: string;
  name: string;
}

/** The modules a console can start in; `pom` packaging only groups modules, so it is left out when others exist. */
export function consoleModules(model: BuildModel, projectName: string): ConsoleModule[] {
  const { modules, moduleNames } = buildPresentation(model);
  const poms = new Set((model.maven?.projects ?? []).filter((p) => p.packaging === "pom").map((p) => p.dir));
  const all = [...modules.keys()].map((dir) => ({
    dir,
    name: moduleNames?.get(dir) ?? (dir ? basename(dir) : projectName),
  }));
  const withClasses = all.filter((m) => !poms.has(m.dir) || modules.get(m.dir) === "gradle");
  return withClasses.length ? withClasses : all;
}

/**
 * The module of `file` (project-relative), or null when the user has to choose: no file is open, or it
 * belongs to the root of a multi-module build without being one of its sources.
 */
export function moduleOf(file: string | null, modules: readonly ConsoleModule[]): ConsoleModule | null {
  if (modules.length === 1) return modules[0]!;
  if (file === null) return null;
  const owner = modules
    .filter((m) => m.dir && file.startsWith(m.dir + "/"))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return owner;
  return file.startsWith("src/") ? (modules.find((m) => !m.dir) ?? null) : null;
}

const notify = (n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) =>
  notifications().notify({ group: "run", key: "jshell-console", userInitiated: true, ...n });

async function chooseModule(root: string, projectName: string): Promise<ConsoleModule | null> {
  const modules = consoleModules(await call(commands.buildModel()), projectName);
  const path = activeEditor()?.ctx.path;
  const file = path ? relativePath(root, path) : null;
  if (!modules.length) {
    // No Maven or Gradle build: the folder Run takes for the file, else the project's.
    const dir = file === null ? "" : jvmModuleDir(file);
    return { dir, name: dir ? basename(dir) : projectName };
  }
  const module = moduleOf(file, modules);
  if (module) return module;
  const picked = await pickItems({
    title: tx("JShell Console: Select Module"),
    items: modules.map((m) => ({ key: m.dir, label: m.name, description: m.dir || null })),
    multiple: false,
    verbatim: true,
    filterFrom: 15,
  });
  return modules.find((m) => m.dir === picked?.[0]) ?? null;
}

async function openConsole(): Promise<void> {
  const project = useProject.getState().project;
  if (!project) return;
  const { root } = project;
  const compileErrors: string[] = [];
  try {
    const module = await chooseModule(root, project.name);
    if (!module || useProject.getState().project?.root !== root) return;
    // Prepared as an Application of the module: the same build, classpath and JDK.
    const config: RunConfig = {
      id: ACTION,
      name: "JShell Console",
      kind: "application",
      command: "java",
      args: ["jshell"],
      cwd: null,
      module: module.dir,
      env: {},
      detected: true,
      isTest: false,
      debugAdapter: null,
    };
    const request = nextRequestId();
    const { info, resolved } = await prepareJavaLaunch(config, {
      request,
      signal: new AbortController().signal,
      report: (text, kind) => void (kind === "stderr" && compileErrors.push(text)),
      build: followLaunchBuild(request, tx`Build before launch: ${config.name}`),
      saveAll: async () => {
        await maybeEditorService()?.saveAll();
      },
    });
    if (useProject.getState().project?.root !== root) return;
    // The installed JDKs are all older than the Java version the module targets.
    const jdkHint = info.hints.find((h) => requiredJdk(h));
    if (jdkHint) throw new Error(jdkHint);
    const java = info.javaExec ?? "java";
    // A module with module-info.java has its path split in two; the snippets are in the unnamed module and need both.
    const classPaths = [...new Set([...info.classPaths, ...info.modulePaths])];
    if (!classPaths.length)
      throw new Error(tx("The classpath is empty: is the module imported by the Java language server?"));
    const jshell = await call(commands.javaJshell(java, classPaths));
    if (!jshell) {
      notify({
        level: "error",
        title: "JShell Console needs JDK 9 or later",
        body:
          java === "java"
            ? tx`No JDK was found for module '${module.name}'. Choose one in Project Structure.`
            : tx`Module '${module.name}' uses ${java}, which has no jshell. Choose another JDK in Project Structure.`,
        actions: [{ label: "Project Structure…", run: () => void executeAction("file.projectStructure", "project") }],
      });
      return;
    }
    await executeAction("terminal.runCommand", {
      program: jshell.program,
      args: jshell.classPath ? ["--class-path", jshell.classPath] : [],
      name: `JShell (${module.name})`,
      cwd: resolved.cwd ?? root,
      // jshell exits at once with a message when it can't start, which closing the tab would hide.
      keepOpen: true,
    });
  } catch (e) {
    if (isCancelled(e)) return;
    const message = e instanceof Error ? e.message : String(e);
    notify({
      level: "error",
      title: "Couldn't open the JShell Console",
      body: [message, ...(e instanceof JavaBuildFailedError ? compileErrors : [])].join("\n").trim(),
      actions: downloadJdkActions(message),
    });
  }
}

export function activate(): () => void {
  return registerActions([
    {
      id: ACTION,
      title: "JShell Console",
      description: "Runs the JDK's jshell in a terminal tab with the classpath of a Java module.",
      category: "Java",
      icon: "terminal",
      when: "projectOpen",
      keywords: ["jshell", "repl", "java", "snippet", "classpath"],
      run: () => openConsole(),
    },
  ]);
}
