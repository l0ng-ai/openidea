/**
 * Java debugging through Microsoft java-debug, a jdtls bundle: jdtls starts its
 * DAP server (`vscode.java.startDebugSession`) and the session connects to that
 * port (`debugServer`). Application configurations are launched by java-debug;
 * JVMs started by Maven / Gradle with a JDWP agent are attached to. Modules that
 * jdtls doesn't serve debug with java-analyzer's own adapter (`java-analyzer dap`).
 */
import { executeAction } from "@/platform/actions";
import { call, commands, IpcError, nextRequestId, type LaunchConfig, type RunConfig } from "@/platform/ipc";
import {
  consoleVmArgs,
  formatCompileErrors,
  isJvmApplication,
  joinJavaArgs,
  parseJavaArgs,
  prepareJavaLaunch,
  remoteJavaAgentNote,
  type JavaPreparation,
} from "@/platform/javaLaunch";
import { maybeEditorService, notifications, type AttachedModule } from "@/workbench/contributions";
import { withEnvFiles } from "./launch";

export const JAVA_ADAPTER = "java-debug";
export const KOTLIN_ADAPTER = "kotlin-debug-adapter";
export const JAVA_ANALYZER_ADAPTER = "java-analyzer";
const KOTLIN_LSP = "kotlin-lsp";

/** Whether breakpoints in `path` can suspend only the thread that hits them: java-analyzer debugs it
 * (java-debug suspends by its own global setting, not per breakpoint). */
export async function suspendsThreadAlone(path: string): Promise<boolean> {
  if (!path.endsWith(".java")) return false;
  try {
    return (await call(commands.javaDebugAdapter(path))) === JAVA_ANALYZER_ADAPTER;
  } catch {
    return false;
  }
}

export function isJavaDebuggable(rc: RunConfig): boolean {
  return isJvmApplication(rc) && [JAVA_ADAPTER, KOTLIN_ADAPTER].includes(rc.debugAdapter ?? JAVA_ADAPTER);
}

function join(base: string, p: string) {
  if (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) return p;
  const rel = p.replace(/^\.\//, "");
  return rel === "." || rel === "" ? base : `${base.replace(/\/$/, "")}/${rel}`;
}

/** Last path segment: jdtls names a Java project after the folder it imported. */
function baseName(p: string): string {
  const s = p.replace(/[\\/]+$/, "");
  const cut = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return cut >= 0 ? s.slice(cut + 1) : s;
}
/** The name jdtls knows this folder's Java project by: Eclipse's project descriptor for an Eclipse
 * project, and the folder name when neither says anything. A Maven module returns nothing: jdtls
 * imports it under a configurable template (`[groupId]-[artifactId]` since 1.64), so the POM's
 * `artifactId` doesn't name the imported project — and a wrong name passed to java-debug breaks
 * evaluate with "Project <name> cannot be found", while no name lets java-debug find the project
 * of the main class itself.
 */
export async function javaProjectName(root: string): Promise<string | undefined> {
  const descriptor = await readText(join(root, ".project"));
  const eclipse = /<name>([^<]+)<\/name>/.exec(descriptor)?.[1]?.trim();
  if (eclipse) return eclipse;
  if (/<project[\s>]/.test(await readText(join(root, "pom.xml")))) return undefined;
  return baseName(root);
}

/** The name jdtls imported the Java project at `projectRoot` under, asked from the server (java-debug's
 * main-class resolution): jdtls names a Maven project after a configurable template, so the POM
 * alone can't tell. When the server finds no main class to answer with, only a project whose files
 * name it reliably (an Eclipse `.project`, a folder-named Gradle or plain project) is named here —
 * a Maven module's `artifactId` does not name the imported project (see `javaProjectName`), and
 * passing a wrong name makes evaluate fail outright ("Project <name> cannot be found"): then no
 * `projectName` is sent and java-debug resolves the project itself from the main class.
 */
async function debugProjectName(projectRoot: string, mainClass?: string): Promise<string | undefined> {
  try {
    const named = await call(commands.javaProjectName(projectRoot, mainClass ?? null));
    if (named) return named;
  } catch {
    // An older jdtls or a project it hasn't imported: the files still name it, when they say its name.
  }
  return javaProjectName(projectRoot);
}

/** A child module's own part of its POM: its <artifactId> follows the <parent> block, which names the parent. */
const ownPom = (pom: string) => pom.replace(/<parent>[\s\S]*?<\/parent>/, "");

/** A dependency-only Maven module (`packaging=pom`): jdtls has no Java project for it. */
async function isPomOnlyModule(root: string): Promise<boolean> {
  return /<packaging>\s*pom\s*<\/packaging>/.test(ownPom(await readText(join(root, "pom.xml"))));
}

/** A file of the project, or "" when it is missing (or when there is no filesystem bridge). */
async function readText(path: string): Promise<string> {
  try {
    return await call(commands.fsReadText(path));
  } catch {
    return "";
  }
}

/** Conventional JVM source sets, including Kotlin kept in a Java source directory.
 * A mixed module uses Kotlin's adapter, which also accepts Java line breakpoints.
 */
export async function moduleHasKotlinSources(cwd: string): Promise<boolean> {
  const pending = [join(cwd, "src")];
  while (pending.length) {
    const path = pending.pop()!;
    // oxlint-disable-next-line no-await-in-loop -- source-set traversal uses a shared pending stack and returns as soon as a .kt file is found
    const entries = await call(commands.fsReadDir(path)).catch(() => []);
    for (const entry of entries) {
      if (entry.excluded) continue;
      if ((entry.kind === "file" || entry.targetKind === "file") && entry.name.endsWith(".kt")) return true;
      // Do not follow directory symlinks: a source tree can link back to a parent.
      if (entry.kind === "dir") pending.push(entry.path);
    }
  }
  return false;
}

/**
 * Whether the debugger for the JVMs of `module` is installed. Maven / Gradle start those JVMs
 * before the debugger attaches, so a missing Kotlin debugger is offered here, before the build
 * runs: "Install and Debug" installs it and calls `retry`. An installed kotlin-lsp debugs Kotlin
 * itself (the backend falls back to kotlin-debug-adapter only when it can't). `reason`: what needs
 * that debugger whatever the module's sources are (an Android app).
 */
export async function jvmAttachDebuggerReady(
  module: string,
  root: string,
  retry: () => void,
  reason?: string,
): Promise<boolean> {
  if (!reason && !(await moduleHasKotlinSources(module ? join(root, module) : root))) return true;
  const tools = await call(commands.toolsList([KOTLIN_ADAPTER, KOTLIN_LSP])).catch(() => []);
  const missing = (name: string) => tools.find((t) => t.name === name)?.status === "missing";
  if (!missing(KOTLIN_ADAPTER) || !missing(KOTLIN_LSP)) return true;
  notifications().notify({
    group: "run",
    level: "warning",
    key: "debug.start",
    title: "The Kotlin debugger is not installed",
    body: reason ?? "This module has Kotlin sources, so debugging it needs the Kotlin debugger (kotlin-debug-adapter).",
    sticky: true,
    actions: [
      { label: "Install and Debug", run: () => void executeAction("tools.install", KOTLIN_ADAPTER).then(retry) },
    ],
  });
  return false;
}

/** java-debug missing from jdtls: offer the one-click install (jdtls restarts with the bundle). */
function offerInstall(e: unknown): never {
  if (e instanceof IpcError && e.kind === "unavailable" && /java-debug|debugger/i.test(e.message)) {
    notifications().notify({
      group: "run",
      level: "warning",
      key: "debug.java-debug-missing",
      title: "The Java debugger is not installed",
      body: "Debugging Java needs Microsoft java-debug, loaded into the Java language server. Install it and debug again once jdtls has restarted.",
      sticky: true,
      actions: [{ label: "Install", run: () => void executeAction("tools.install", JAVA_ADAPTER) }],
    });
  }
  throw e;
}

async function debugServer(module: string, signal?: AbortSignal): Promise<number> {
  try {
    return await call(commands.javaDebugServer(module));
  } catch (e) {
    signal?.throwIfAborted();
    offerInstall(e);
  }
}

/** Launch request for an Application configuration (`java … -cp ${classpath} Main args`). */
export async function javaLaunchConfig(
  rc: RunConfig,
  root: string,
  preparation?: JavaPreparation,
): Promise<LaunchConfig> {
  rc = await withEnvFiles(rc, root);
  const parsed = parseJavaArgs(rc.args);
  if (!parsed.mainClass) throw new Error(`No main class in '${rc.name}'`);
  preparation?.signal.throwIfAborted();
  const { module, info, resolved } = await prepareJavaLaunch(
    rc,
    preparation ?? {
      request: nextRequestId(),
      signal: new AbortController().signal,
      saveAll: async () => {
        await maybeEditorService()?.saveAll();
      },
    },
  );
  const cwd = resolved.cwd ? join(root, resolved.cwd) : root;
  if (info.errorCount > 0 && !preparation?.report)
    notifications().notify({
      group: "run",
      level: "warning",
      key: "debug.java-compile-errors",
      title: `'${rc.name}' has compile errors; debugging the last compiled classes`,
      body: formatCompileErrors(info).trimEnd(),
    });
  const kotlin = rc.debugAdapter === KOTLIN_ADAPTER || (await moduleHasKotlinSources(join(root, module)));
  preparation?.signal.throwIfAborted();
  const classPaths = parsed.explicitClasspath
    ? parsed.explicitClasspath.split(info.pathListSeparator)
    : info.classPaths;
  // The adapter starts the JVM itself, bypassing the Run process that echoes its command line.
  // The host adds the output encoding options and prints this line once the session starts,
  // so Debug shows the command as launched, like Run.
  const __launchEcho = joinJavaArgs([resolved.command, ...resolved.args]);
  const agentNote = await remoteJavaAgentNote(rc);
  if (agentNote) preparation?.report?.(agentNote);
  // The host adds JetBrains Runtime's flag for it, or says in the console why the session runs without.
  const enhanced = {
    ...(rc.params?.enhancedClassRedefinition === "true" ? { enhancedClassRedefinition: true } : {}),
    // A plugin executor's launch ("Debug with …"): the host adds that plugin's Java agent.
    ...(rc.executor ? { executor: rc.executor } : {}),
  };
  if (kotlin) {
    return {
      name: rc.name,
      adapter: KOTLIN_ADAPTER,
      request: "launch",
      program: null,
      args: [],
      cwd,
      env: { ...rc.env },
      extraJson: JSON.stringify({
        __launchEcho,
        projectRoot: join(root, module),
        mainClass: parsed.mainClass,
        classPaths,
        modulePaths: info.modulePaths,
        javaExec: resolved.command,
        vmArguments: [...consoleVmArgs(rc), ...parsed.vmArgs],
        programArgs: parsed.programArgs,
        ...enhanced,
      }),
    };
  }
  if ((await call(commands.javaDebugAdapter(module))) === JAVA_ANALYZER_ADAPTER) {
    preparation?.signal.throwIfAborted();
    return {
      name: rc.name,
      adapter: JAVA_ANALYZER_ADAPTER,
      request: "launch",
      program: null,
      args: [],
      cwd,
      env: { ...rc.env },
      extraJson: JSON.stringify({
        __launchEcho,
        projectRoot: join(root, module),
        mainClass: parsed.mainClass,
        classPaths,
        modulePaths: info.modulePaths,
        // HotSwap reloads the changed class files written here.
        outputDirs: info.outputDirs,
        shortenCommandLine: rc.params?.shortenCommandLine || undefined,
        javaExec: resolved.command === "java" ? undefined : resolved.command,
        vmArgs: [...consoleVmArgs(rc), ...parsed.vmArgs],
        args: parsed.programArgs,
        // On a terminal the program reads what is typed in the debug console (`System.in`).
        console: "integratedTerminal",
        ...enhanced,
      }),
    };
  }
  const port = await debugServer(module, preparation?.signal);
  preparation?.signal.throwIfAborted();
  // java-debug resolves the Java project for Evaluate on its own from `mainClass` only when
  // the class belongs to a project it knows; name the project it imported so that works for
  // classes compiled outside the language server's build (plain folders, custom outputs).
  const projectRoot = info.projectRoot ?? join(root, module);
  // A launch from a dependency-only POM names no project: java-debug finds the main class's own.
  const project = (await isPomOnlyModule(projectRoot))
    ? undefined
    : await debugProjectName(projectRoot, parsed.mainClass);
  return {
    name: rc.name,
    adapter: JAVA_ADAPTER,
    request: "launch",
    program: null,
    // java-debug takes `args` / `vmArgs` as strings.
    args: [],
    cwd,
    env: { ...rc.env },
    extraJson: JSON.stringify({
      __launchEcho,
      debugServer: port,
      // HotSwap builds this module again and reloads what changed in these outputs.
      projectRoot: join(root, module),
      outputDirs: info.outputDirs,
      mainClass: parsed.mainClass,
      classPaths,
      modulePaths: info.modulePaths,
      projectName: project,
      javaExec: resolved.command === "java" ? undefined : resolved.command,
      vmArgs: joinJavaArgs([...consoleVmArgs(rc), ...parsed.vmArgs]),
      args: joinJavaArgs(parsed.programArgs),
      // java-debug spawns the JVM itself: it must shorten a classpath too long for the OS the same way Run does.
      shortenCommandLine: rc.params?.shortenCommandLine || (info.shortenCommandLine ?? "none"),
      console: "internalConsole",
      stopOnEntry: false,
      ...enhanced,
    }),
  };
}

export interface JavaAttachTarget {
  name: string;
  /** Module directory (relative to the project root) whose jdtls resolves sources. */
  module: string;
  hostName: string;
  port: number;
  /** How long java-debug keeps retrying the connect while the JVM starts (default 30 s). */
  timeout?: number;
}

export function isJavaAttachTarget(
  arg: unknown,
): arg is JavaAttachTarget & { process?: number | null; runConfig?: RunConfig; attached?: () => AttachedModule } {
  return !!arg && typeof arg === "object" && "port" in arg && typeof (arg as { port: unknown }).port === "number";
}

/** Attach request for a JVM listening with a JDWP agent. */
export async function javaAttachConfig(target: JavaAttachTarget, root: string): Promise<LaunchConfig> {
  const timeout = target.timeout ?? 30_000;
  const cwd = target.module ? join(root, target.module) : root;
  if (await moduleHasKotlinSources(cwd)) {
    return {
      name: target.name,
      adapter: KOTLIN_ADAPTER,
      request: "attach",
      program: null,
      args: [],
      cwd,
      env: {},
      extraJson: JSON.stringify({ projectRoot: cwd, hostName: target.hostName, port: target.port, timeout }),
    };
  }
  if ((await call(commands.javaDebugAdapter(target.module))) === JAVA_ANALYZER_ADAPTER) {
    return {
      name: target.name,
      adapter: JAVA_ANALYZER_ADAPTER,
      request: "attach",
      program: null,
      args: [],
      cwd,
      env: {},
      extraJson: JSON.stringify({ projectRoot: cwd, hostName: target.hostName, port: target.port, timeout }),
    };
  }
  const port = await debugServer(target.module);
  // java-debug resolves the Java project for Evaluate from `mainClass` only when the class is in
  // a project it imported; a JDWP attach cannot even see the main class, so name the project the
  // language server imported for the module.
  const project = await debugProjectName(cwd);
  return {
    name: target.name,
    adapter: JAVA_ADAPTER,
    request: "attach",
    program: null,
    args: [],
    cwd: target.module ? join(root, target.module) : root,
    env: {},
    extraJson: JSON.stringify({
      debugServer: port,
      hostName: target.hostName,
      port: target.port,
      timeout,
      projectName: project,
    }),
  };
}
