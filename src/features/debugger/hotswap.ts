/**
 * HotSwap (IDEA: Run › Debugging Actions › Reload Changed Classes): compile, then
 * `redefineClasses` in every Java debug session. java-debug follows jdtls' build deltas; when
 * jdtls finishes a build on its own (after a save) it reports `BUILD_COMPLETE` and, like IDEA's
 * default "Reload classes after compilation: Ask", we offer the reload. java-analyzer has no
 * build of its own, so saving a Java source offers that reload too and its module is built with
 * the IDE's Java build only when the user accepts; the class files that build reported are then
 * reloaded.
 */
import {
  call,
  commands,
  IpcError,
  isTauri,
  isCancelled,
  nextRequestId,
  type DebugEvent,
  type DebugSessionId,
  type RequestId,
} from "@/platform/ipc";
import { getContext, setContext, useContextKeys } from "@/platform/context";
import { executeAction } from "@/platform/actions";
import { parseJavaArgs, resolveJavaLaunch } from "@/platform/javaLaunch";
import { basename, useProject } from "@/platform/project";
import { onEditorEvent } from "@/editor/api";
import { followLaunchBuild } from "@/workbench/contributions";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  maybeEditorService,
  notifications,
  notifyJavaClassesRedefined,
  onBuildCompleted,
  type BuildCompletedEvent,
} from "@/workbench/contributions";
import { isLive, selectFrame, selectSession, useDebug, type DebugSession } from "./state";
import { tx } from "@/platform/i18n";
import type { MenuItem } from "@/ui/Menu";

const KEY = "debug.hotswap";
const JAVA_ANALYZER = "java-analyzer";
const JAVA_BUILD_SYSTEMS = new Set(["maven", "gradle", "javac"]);
/** Our own builds and reloads (and the saves they make) are not worth a prompt. */
let quietUntil = 0;
/** The compile request HotSwap is waiting on, so it can be cancelled. */
let activeBuild: { request: RequestId; cancelled: boolean } | null = null;
let reloading = false;
/** Each session's last refused redefine. java-debug drops the classes it could not redefine, so
 * later reloads find nothing to do while the JVM still runs the old code: they report this
 * refusal instead of "up to date" until the session reloads classes or ends. */
const unapplied = new Map<DebugSessionId, string>();
/** Sessions that left the store so far: ids start over with another backend. */
let sessionsRemoved = 0;
useDebug.subscribe((state, previous) => {
  if (Object.keys(previous.sessions).some((id) => !(id in state.sessions))) sessionsRemoved++;
  for (const id of unapplied.keys()) if (!isLive(state.sessions[id])) unapplied.delete(id);
});
/** A burst of saves (Save All, format-on-save) asks once. */
const SAVE_PROMPT_DELAY_MS = 400;
let savePromptTimer: ReturnType<typeof setTimeout> | null = null;
const savedJavaFiles = new Set<string>();
/** Our own saveAll before a reload: those saves are compiled by that reload already. */
let savingForHotSwap = false;

/** Cancels a running HotSwap compile; the reload is aborted rather than applied to stale classes. */
export function cancelHotSwapBuild(): void {
  if (activeBuild === null || activeBuild.cancelled) return;
  activeBuild.cancelled = true;
  void commands.cancelRequest(activeBuild.request).catch(() => {});
}

export function hotSwapSessions(): DebugSession[] {
  return Object.values(useDebug.getState().sessions).filter((s) => isLive(s) && !!s.caps?.hotCodeReplace);
}

/** Editor menu: Reload Changed Classes on a Java file while a debug session can reload classes. */
export function hotSwapMenuItems(paths: readonly string[]): MenuItem[] {
  const java = paths.length === 1 && /\.java$/i.test(paths[0]!);
  return java && hotSwapSessions().length ? [{ kind: "action", action: "debug.reloadChangedClasses" }] : [];
}

/** "3 classes", translated per count (the sentence around it is translated on its own). */
const classesText = (n: number) => (n === 1 ? tx`${n} class` : tx`${n} classes`);

// java-debug reports this after redefineClasses succeeds, with no changedClasses count.
const obsoleteMethods = (message: string) => message.trim() === "JVM contains obsolete methods";
// JDI's refusals of a structural change: "add method not implemented", "schema change not implemented",
// java-analyzer's "JDWP error 63 (ADD_METHOD_NOT_IMPLEMENTED)", …
const structuralChange = (message: string) =>
  /(?:(?:add|delete)[ _]method|(?:schema|hierarchy|class[ _]modifiers|method[ _]modifiers|class[ _]attribute)[ _]change)[ _]not[ _]implemented/i.test(
    message,
  );

/** Application and Spring Boot configurations offer Enhanced class redefinition (JetBrains Runtime's DCEVM). */
const ENHANCEABLE_KINDS = new Set(["application", "spring-boot"]);

/** Whether the session's configuration could turn on Enhanced class redefinition but has not. */
export function canEnhanceRedefinition(s: DebugSession): boolean {
  const rc = s.runConfig;
  return !!rc && ENHANCEABLE_KINDS.has(rc.kind) && rc.params?.enhancedClassRedefinition !== "true";
}

/** The failure text, plus how to allow structural changes when JDI refused one and the configuration can. */
function failureBody(errors: string[], enhanceable: boolean): string {
  const body = errors.join("\n");
  if (!enhanceable || !errors.some(structuralChange)) return body;
  return (
    body +
    "\n\n" +
    tx(
      "To add or remove methods and fields, turn on Enhanced class redefinition in the run configuration and debug on JetBrains Runtime.",
    )
  );
}

/** Message for the reload result (IDEA wording). */
export function hotSwapMessage(
  changed: number,
  errors: string[],
  bottomFrame = false,
  enhanceable = false,
): { level: "info" | "warning" | "error"; title: string; body?: string } {
  if (errors.some((e) => !obsoleteMethods(e)))
    return { level: "error", title: "Hot Swap failed", body: failureBody(errors, enhanceable) };
  if (errors.length)
    return {
      level: "warning",
      title: "Classes reloaded",
      body:
        tx("Active frames keep running the old code until they return. New calls use the reloaded code.") +
        (bottomFrame
          ? " " +
            tx(
              "The bottom frame cannot be reset. Re-enter the method or restart the debug session to run the new code.",
            )
          : ""),
    };
  if (changed === 0) return { level: "info", title: "Loaded classes are up to date. Nothing to reload." };
  return { level: "info", title: tx`${classesText(changed)} reloaded` };
}

function obsoleteFrameActions(sessions: DebugSession[]) {
  return sessions.flatMap((s) => {
    const frame = s.frames[0];
    // java-debug cannot drop the bottom frame or frames involving a native caller.
    if (
      s.status !== "paused" ||
      !s.caps?.restartFrame ||
      !frame ||
      s.frames.length < 2 ||
      s.frames.slice(0, 2).some((f) => f.name.includes("[native method]"))
    )
      return [];
    return [
      {
        label: sessions.length > 1 ? tx`Reset Frame (${s.name})` : "Reset Frame",
        run: () => {
          const current = useDebug.getState().sessions[s.id];
          if (current?.status !== "paused" || current.frames !== s.frames) return;
          selectSession(s.id);
          selectFrame(s.id, frame.id, false);
          void executeAction("debug.resetFrame");
        },
      },
    ];
  });
}

/** The module a java-analyzer session debugs, its classpath scope, and the compiled outputs
 * its launch recorded. java-analyzer has no build of its own: HotSwap compiles the module with
 * the IDE's Java build and passes the output directories to `redefineClasses`, which reloads
 * the class files that changed in them. `null` for adapters that follow build deltas. */
function analyzerTarget(s: DebugSession): { module: string; test: boolean; outputDirs: string[] } | null {
  if (s.adapter !== JAVA_ANALYZER) return null;
  let extra: { projectRoot?: unknown; outputDirs?: unknown } | null;
  try {
    extra = s.launch?.extraJson ? (JSON.parse(s.launch.extraJson) as typeof extra) : null;
  } catch {
    extra = null;
  }
  const projectRoot = extra?.projectRoot ?? s.attachedModule;
  if (typeof projectRoot !== "string" || !projectRoot) return null;
  const outputDirs = Array.isArray(extra?.outputDirs)
    ? extra.outputDirs.filter((dir): dir is string => typeof dir === "string")
    : [];
  return {
    module: projectRoot,
    test: !!s.runConfig && parseJavaArgs(s.runConfig.args).classpath === "test",
    outputDirs,
  };
}

interface ReloadOptions {
  configId?: string;
  allowBuildErrors?: boolean;
  /** Update Application or Build Project already compiled these modules. */
  built?: boolean;
  classFiles?: string[];
  outputDirs?: string[];
  /** Only an explicit update can reload the webapp if the VM rejects a schema change. */
  onStructuralChange?: () => Promise<void>;
}

/** Compiles (unless `build` is false) and reloads changed classes into Java debug sessions. */
export async function reloadChangedClasses(
  build = true,
  { configId, allowBuildErrors, built, classFiles, outputDirs, onStructuralChange }: ReloadOptions = {},
): Promise<void> {
  if (reloading) return;
  let sessions = hotSwapSessions().filter((s) => !configId || s.runConfig?.id === configId);
  if (!sessions.length || !isTauri()) {
    notifications().notify({ group: "run", level: "info", key: KEY, title: "No debug session can reload classes" });
    return;
  }
  // Tomcat loads classes from the deployment's own copy. Its update compiles, copies the classes
  // there and reloads them; redefining alone leaves classes loaded later at their old version.
  if (!built && !configId) {
    const deployed = sessions.filter(
      (s) => s.runConfig?.kind === "tomcat" && s.runConfig.params?.deployment !== "war" && !s.hotSwapNeedsRestart,
    );
    for (const id of new Set(deployed.map((s) => s.runConfig!.id))) {
      savedJavaFiles.clear();
      quietUntil = Date.now() + 60_000;
      // oxlint-disable-next-line no-await-in-loop -- each update ends in its own scoped reload, and only one reload runs at a time
      if (await executeAction("run.updateClasses", { configId: id }))
        sessions = sessions.filter((s) => s.runConfig?.id !== id);
      quietUntil = Date.now() + 2_000;
    }
    if (!sessions.length) return;
  }
  reloading = true;
  quietUntil = Date.now() + 60_000;
  let buildFailed = false;
  /** The compiled outputs each java-analyzer session reloads its changed class files from. */
  const analyzerDirs = new Map<DebugSessionId, string[]>();
  /** The class files the build wrote: reloaded as they are, instead of scanning the outputs. */
  const analyzerFiles = new Map<DebugSessionId, string[]>();
  try {
    if (build) {
      // A reload of every session saves and compiles pending saves itself; a scoped reload
      // (one configuration's update) leaves them for their own prompt.
      if (!built) {
        if (!configId) savedJavaFiles.clear();
        try {
          savingForHotSwap = true;
          await maybeEditorService()?.saveAll();
        } catch {
          /* best effort */
        } finally {
          savingForHotSwap = false;
        }
      }
      // One build per target: jdtls builds the workspace java-debug follows; java-analyzer
      // sessions build their own module with the IDE's Java build.
      const targets = new Map<string, { module: string; test: boolean; analyzer: boolean; outputDirs: string[] }>();
      for (const s of sessions) {
        // Attached Tomcat sessions have no rerunnable launch. The update already built each
        // deployment and knows exactly which outputs belong to this configuration.
        if (s.adapter === JAVA_ANALYZER && built && configId && outputDirs) {
          analyzerDirs.set(s.id, outputDirs);
          if (classFiles?.length) analyzerFiles.set(s.id, classFiles);
          continue;
        }
        const analyzer = analyzerTarget(s);
        const key = analyzer
          ? `analyzer:${analyzer.module}:${analyzer.test ? "test" : "runtime"}`
          : `jdtls:${s.launch?.cwd ?? ""}`;
        if (!targets.has(key))
          targets.set(
            key,
            analyzer
              ? { ...analyzer, analyzer: true }
              : { module: s.launch?.cwd ?? "", test: false, analyzer: false, outputDirs: [] },
          );
      }
      for (const target of targets.values()) {
        // A build the caller just ran (Update Application, Build Project) already wrote the
        // module's outputs: java-analyzer reloads those without compiling again.
        if (target.analyzer && built && (target.outputDirs.length || classFiles?.length)) {
          for (const s of sessions) {
            const own = analyzerTarget(s);
            if (own?.module === target.module && own.test === target.test) {
              analyzerDirs.set(s.id, target.outputDirs);
              if (classFiles?.length) analyzerFiles.set(s.id, classFiles);
            }
          }
          continue;
        }
        const request = nextRequestId();
        const compile = { request, cancelled: false };
        activeBuild = compile;
        setContext("debugHotSwapBuilding", true);
        notifications().notify({
          group: "run",
          level: "info",
          key: KEY,
          title: "Compiling changed classes…",
          sticky: true,
          actions: [{ label: "Cancel Hot Swap Build", run: cancelHotSwapBuild }],
        });
        let status: "cancelled" | "failed" | "succeeded" | "withErrors" | null = null;
        let error: string | null = null;
        try {
          if (target.analyzer) {
            const follower = followLaunchBuild(
              request,
              tx`Build before launch: ${basename(target.module) || target.module}`,
            );
            // oxlint-disable-next-line no-await-in-loop -- builds run one target at a time against the shared activeBuild/cancel state and UI context; cancellation aborts the whole reload
            const info = await resolveJavaLaunch(target.module, target.test, "make", request, follower);
            status = info.build;
            for (const s of sessions) {
              const own = analyzerTarget(s);
              if (own?.module === target.module && own.test === target.test) {
                analyzerDirs.set(s.id, info.outputDirs);
                if (info.writtenClasses.length) analyzerFiles.set(s.id, info.writtenClasses);
              }
            }
          } else {
            // oxlint-disable-next-line no-await-in-loop -- builds run one target at a time against the shared activeBuild/cancel state; cancellation aborts the whole reload
            status = await call(commands.javaBuildWorkspace(target.module, request));
          }
        } catch (e) {
          if (isCancelled(e)) status = "cancelled";
          else error = e instanceof Error ? e.message : String(e);
        } finally {
          activeBuild = null;
          setContext("debugHotSwapBuilding", false);
        }
        if (error !== null) {
          notifications().notify({ group: "run", level: "error", key: KEY, title: "Hot Swap failed", body: error });
          return;
        }
        if (compile.cancelled || status === "cancelled") {
          // jdtls can write class files before cancellation without publishing their build
          // deltas. java-debug cannot recover those classes on the next build.
          useDebug.setState((state) => ({
            sessions: Object.fromEntries(
              Object.entries(state.sessions).map(([id, s]) => [
                id,
                isLive(s) && s.adapter === "java-debug" && s.caps?.hotCodeReplace
                  ? { ...s, hotSwapNeedsRestart: true }
                  : s,
              ]),
            ),
          }));
          notifications().notify({ group: "run", level: "info", key: KEY, title: "Hot Swap cancelled" });
          return;
        }
        const failed = target.analyzer
          ? status === "failed" || status === "withErrors"
          : status === "failed" || status === "withErrors" || status === null;
        if (failed) {
          if (!allowBuildErrors) {
            notifications().notify({
              group: "run",
              level: "error",
              key: KEY,
              title: "Hot Swap failed",
              body: "Compilation failed: fix the errors and reload again.",
            });
            return;
          }
          // Single-file Recompile succeeded with javac; another file in the module may still fail
          // in JDT, so continue to redefine any classes compiled cleanly before this error.
          buildFailed = true;
        }
      }
    }
    // A reload without a build (or one whose module was already built) uses the outputs its
    // launch recorded.
    for (const s of sessions) {
      const analyzer = analyzerTarget(s);
      if (analyzer?.outputDirs.length && !analyzerDirs.has(s.id)) analyzerDirs.set(s.id, analyzer.outputDirs);
    }
    if (sessions.some((s) => useDebug.getState().sessions[s.id]?.hotSwapNeedsRestart)) {
      notifications().notify({
        group: "run",
        level: "error",
        key: KEY,
        title: "Hot Swap failed",
        body: "A cancelled build may have left classes out of the reload. Restart the debug session to apply all changes.",
      });
      return;
    }
    const changed = new Set<string>();
    const errors: string[] = [];
    // A refusal that arrives after its session left the store must not pass to a reused id.
    const removed = sessionsRemoved;
    const refused = (id: DebugSessionId, message: string) => {
      if (sessionsRemoved === removed && isLive(useDebug.getState().sessions[id])) unapplied.set(id, message);
    };
    const obsolete: DebugSessionId[] = [];
    /** Each session's own outcome, for plugins (`java-classes-redefined`, one per session). */
    const outcomes: { session: (typeof sessions)[number]; classes: string[]; error: string | null }[] = [];
    for (const s of sessions) {
      const errorsBefore = errors.length;
      let classes: string[] = [];
      try {
        // oxlint-disable-next-line no-await-in-loop -- redefines run in session order; errors and obsolete-session results are aggregated in that order for the notification
        const r = await call(
          commands.debugRedefineClasses(s.id, analyzerDirs.get(s.id) ?? null, analyzerFiles.get(s.id) ?? null),
        );
        classes = r.changedClasses;
        r.changedClasses.forEach((c) => changed.add(c));
        if (r.errorMessage) {
          errors.push(r.errorMessage);
          if (obsoleteMethods(r.errorMessage)) {
            obsolete.push(s.id);
            unapplied.delete(s.id);
          } else refused(s.id, r.errorMessage);
        } else if (r.changedClasses.length) unapplied.delete(s.id);
        else if (unapplied.has(s.id)) errors.push(unapplied.get(s.id)!);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        errors.push(message);
        // The adapter's refusal; a timeout or a closed connection leaves the outcome unknown.
        if (e instanceof IpcError && e.kind === "invalidInput") refused(s.id, message);
        else unapplied.delete(s.id);
      }
      const own = errors.slice(errorsBefore);
      if (classes.length || own.length)
        outcomes.push({ session: s, classes, error: own.length ? own.join("\n") : null });
    }
    if (buildFailed && changed.size === 0 && errors.length === 0) {
      notifications().notify({
        group: "run",
        level: "error",
        key: KEY,
        title: "Hot Swap failed",
        body: "Compilation failed: fix the errors and reload again.",
      });
      return;
    }
    for (const { session, classes, error } of outcomes) {
      notifyJavaClassesRedefined({
        session: String(session.id),
        config: session.runConfig?.id ?? null,
        classes,
        error,
      });
    }
    const failures = errors.filter((error) => !obsoleteMethods(error));
    if (
      onStructuralChange &&
      failures.length &&
      failures.every((message) => message.split("\n").every(structuralChange))
    ) {
      try {
        await onStructuralChange();
        for (const s of sessions) unapplied.delete(s.id);
        return;
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    const affected = obsolete.flatMap((id) => useDebug.getState().sessions[id] ?? []);
    const m = hotSwapMessage(
      changed.size,
      errors,
      affected.some((s) => s.status === "paused" && s.frames.length === 1),
      sessions.some(canEnhanceRedefinition),
    );
    notifications().notify({
      group: "run",
      key: KEY,
      ...m,
      ...(m.level === "warning" ? { sticky: true, actions: obsoleteFrameActions(affected) } : {}),
    });
  } finally {
    reloading = false;
    quietUntil = Date.now() + 2_000;
    // Saves made while this reload ran were held back: offer them after its quiet window.
    if (savedJavaFiles.size) scheduleSavePromptAfterQuiet();
  }
}

/** java-analyzer has no build of its own: a saved Java source is the moment to offer HotSwap,
 * like jdtls' `BUILD_COMPLETE` after its own build. The module is compiled when the user accepts
 * (`ask`) or right away (`always`). */
function analyzerHotSwapSessions(): DebugSession[] {
  return hotSwapSessions().filter((s) => s.adapter === JAVA_ANALYZER && !!analyzerTarget(s) && !s.hotSwapNeedsRestart);
}

/** Whether `path` is under `root`; Windows paths compare case-insensitively. */
function underRoot(path: string, root: string): boolean {
  const normalized = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const windows = /^[A-Za-z]:/.test(root);
  const file = windows ? normalized(path).toLowerCase() : normalized(path);
  const base = windows ? normalized(root).toLowerCase() : normalized(root);
  return base === "" || file.startsWith(`${base}/`);
}

/** Schedules the pending save prompt after `delay`. */
function scheduleSavePrompt(delay = SAVE_PROMPT_DELAY_MS): void {
  if (savePromptTimer !== null) clearTimeout(savePromptTimer);
  savePromptTimer = setTimeout(flushSavedClasses, delay);
}

/** Waits out the quiet window a build or reload of ours just opened. */
function scheduleSavePromptAfterQuiet(): void {
  scheduleSavePrompt(Math.max(SAVE_PROMPT_DELAY_MS, quietUntil - Date.now() + 50));
}

function flushSavedClasses(): void {
  savePromptTimer = null;
  if (!savedJavaFiles.size) return;
  // A reload in flight schedules again from its finally; ask only once it is done.
  if (reloading || activeBuild !== null) return;
  // The update or build that is running schedules again when it ends.
  if (getContext()["run.applicationUpdating"] || getContext()["build.running"]) return;
  if (Date.now() < quietUntil) {
    scheduleSavePromptAfterQuiet();
    return;
  }
  const files = [...savedJavaFiles];
  savedJavaFiles.clear();
  if (!analyzerHotSwapSessions().length) return;
  const policy = workflowSettings().debugger.hotSwapAfterCompile;
  if (policy === "never") return;
  const root = useProject.getState().project?.root;
  const own = root ? files.filter((f) => underRoot(f, root)) : files;
  if (!own.length) return;
  if (policy === "always") {
    void reloadChangedClasses(true);
    return;
  }
  const name = own.length === 1 ? basename(own[0]!) : "";
  notifications().notify({
    group: "run",
    level: "info",
    key: KEY,
    title: "Classes changed",
    body: name
      ? tx`Reload '${name}' into the running debug session?`
      : "Reload the changed classes into the running debug session?",
    actions: [{ label: "Reload", run: () => void reloadChangedClasses(true) }],
  });
}

/** Collects a saved Java source for the reload prompt; java-analyzer compiles only on acceptance. */
function onJavaSourceSaved(path: string): void {
  if (!/\.java$/i.test(path) || savingForHotSwap || getContext()["run.savingForUpdate"]) return;
  const policy = workflowSettings().debugger.hotSwapAfterCompile;
  if (policy === "never" || !analyzerHotSwapSessions().length) return;
  const root = useProject.getState().project?.root;
  if (root && !underRoot(path, root)) return;
  savedJavaFiles.add(path);
  // A reload, update or build in flight compiles or reloads these files itself: ask when it ends.
  if (reloading || activeBuild !== null || getContext()["run.applicationUpdating"] || getContext()["build.running"])
    return;
  if (Date.now() < quietUntil) scheduleSavePromptAfterQuiet();
  else scheduleSavePrompt();
}

/** Offers HotSwap on saves for java-analyzer sessions; java-debug follows jdtls' own builds. */
export function installAnalyzerSaveHotSwap(): () => void {
  const off = onEditorEvent((e) => {
    if (e.type === "docSaved") onJavaSourceSaved(e.path);
  });
  // The update or build that held a save back has finished: offer it now.
  const offContexts = useContextKeys.subscribe((state, previous) => {
    if (!savedJavaFiles.size) return;
    const ended = (key: string) => previous[key] === true && state[key] !== true;
    if (ended("run.applicationUpdating") || ended("build.running")) scheduleSavePromptAfterQuiet();
  });
  return () => {
    off();
    offContexts();
    if (savePromptTimer !== null) {
      clearTimeout(savePromptTimer);
      savePromptTimer = null;
    }
    savedJavaFiles.clear();
  };
}

/** Handles a completed user build (`Build Project`, `Build Module`, `Recompile`) for active Java debug sessions. */
export function onJavaBuildCompleted(event: BuildCompletedEvent): void {
  if (!event.userInitiated || !JAVA_BUILD_SYSTEMS.has(event.system) || reloading || !hotSwapSessions().length) return;
  const policy = workflowSettings().debugger.hotSwapAfterCompile;
  if (policy === "never") return;
  quietUntil = Math.max(quietUntil, Date.now() + 2_000);
  const allowBuildErrors = event.kind === "compileFile";
  if (policy === "always") {
    // The build just finished: java-analyzer reloads those outputs instead of building again.
    void reloadChangedClasses(true, { allowBuildErrors, built: true });
    return;
  }
  const fileName = event.kind === "compileFile" && event.file ? basename(event.file) : "";
  notifications().notify({
    group: "run",
    level: "info",
    key: KEY,
    title: "Classes changed",
    body: fileName
      ? tx`Reload '${fileName}' into the running debug session?`
      : "Reload the changed classes into the running debug session?",
    actions: [{ label: "Reload", run: () => void reloadChangedClasses(true, { allowBuildErrors, built: true }) }],
  });
}

export function installBuildHotSwap(): () => void {
  return onBuildCompleted(onJavaBuildCompleted);
}

/** java-debug's `hotcodereplace` events of a session this window owns. */
export function onHotCodeReplace(session: DebugSessionId, event: Extract<DebugEvent, { kind: "hotCodeReplace" }>) {
  if (!useDebug.getState().sessions[session]) return;
  switch (event.changeType) {
    case "BUILD_COMPLETE": {
      if (reloading || Date.now() < quietUntil) return;
      const policy = workflowSettings().debugger.hotSwapAfterCompile;
      if (policy === "never") return;
      if (policy === "always") {
        void reloadChangedClasses(false);
        return;
      }
      notifications().notify({
        group: "run",
        level: "info",
        key: KEY,
        title: "Classes changed",
        body: "Reload the changed classes into the running debug session?",
        actions: [{ label: "Reload", run: () => void reloadChangedClasses(false) }],
      });
      break;
    }
    case "ERROR":
    case "WARNING":
      if (obsoleteMethods(event.message)) {
        if (reloading) return;
        const s = useDebug.getState().sessions[session]!;
        notifications().notify({
          group: "run",
          key: KEY,
          ...hotSwapMessage(0, [event.message], s.status === "paused" && s.frames.length === 1),
          sticky: true,
          actions: obsoleteFrameActions([s]),
        });
        return;
      }
      notifications().notify({
        group: "run",
        level: event.changeType === "ERROR" ? "error" : "warning",
        key: KEY,
        title: "Hot Swap",
        body: failureBody([event.message], canEnhanceRedefinition(useDebug.getState().sessions[session]!)),
      });
      break;
  }
}
