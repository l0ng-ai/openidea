import { tx } from "@/platform/i18n";
import { create } from "zustand";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { executeAction, getAction } from "@/platform/actions";
import { call, commands, isTauri, nextRequestId, type RunConfig } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { javaMavenPom, parseJavaArgs, resolveJavaLaunch, resolveJavaModule } from "@/platform/javaLaunch";
import { followLaunchBuild } from "@/workbench/contributions";
import {
  maybeEditorService,
  notifications,
  onBuildCompleted,
  useDebugRunSessions,
  type BuildCompletedEvent,
  type DebugServiceSession,
} from "@/workbench/contributions";
import { showContextMenu } from "@/ui";
import { buildTomcatArtifact, syncTomcatOutputs } from "./tomcat";
import { runUpdateBuild, updateBuildError } from "./buildUpdate";
import { rerunConfig, startRun, stopSession, useRun, waitForExit, type RunSession } from "./store";
import { isUpdatable, updateAllowed, type UpdateMode } from "./updatePolicies";

export type UpdateSession = Pick<RunSession, "id" | "config"> & { debug?: DebugServiceSession };
export const useApplicationUpdates = create<{ ids: ReadonlySet<string> }>(() => ({ ids: new Set() }));
const updatingConfigs = new Set<string>();

const JAVA_BUILD_SYSTEMS = new Set(["maven", "gradle", "javac"]);

export function updatableSessions(): UpdateSession[] {
  const runs = useRun.getState().sessions.filter((s) => isUpdatable(s.config) && s.status === "running");
  const debug = useDebugRunSessions
    .getState()
    .serviceSessions.filter(
      (s) =>
        isUpdatable(s.config) &&
        (s.status === "running" || s.status === "paused") &&
        !runs.some((r) => r.runId === s.processId && r.config.id === s.config.id),
    )
    .map((s) => ({ id: `debug:${s.id}`, config: s.config, debug: s }));
  return [...runs, ...debug];
}

function params(session: UpdateSession): RunConfig["params"] {
  return useRun.getState().configs.find((c) => c.id === session.config.id)?.params ?? session.config.params;
}

async function updateSpringBoot(config: RunConfig, mode: UpdateMode, debugging: boolean) {
  const module = await resolveJavaModule(config);
  const parsed = parseJavaArgs(config.args);
  if (!parsed.mainClass) throw new Error(tx("The Spring Boot configuration has no main class"));
  const request = nextRequestId();
  const info = await resolveJavaLaunch(
    javaMavenPom(config) ?? module,
    parsed.classpath === "test",
    mode === "classes" ? "make" : "noBuild",
    request,
    followLaunchBuild(request, tx`Build before launch: ${config.name}`),
    parsed.classpath === "runtime",
  );
  if (info.build === "failed" || info.build === "withErrors" || info.build === "cancelled")
    throw updateBuildError(info);
  await runUpdateBuild(await call(commands.runApplicationBuild(config, module)));
  const classPaths = parsed.explicitClasspath?.split(info.pathListSeparator) ?? info.classPaths;
  await call(commands.runApplicationPublish(config, classPaths, parsed.mainClass));
  // The module was just compiled to the launch outputs: reload those instead of building again.
  if (
    mode === "classes" &&
    debugging &&
    (await executeAction("debug.reloadChangedClasses", {
      configId: config.id,
      built: true,
      classFiles: info.writtenClasses,
      ...(info.outputDirs.length && { outputDirs: info.outputDirs }),
      updated: "notify",
    }))
  )
    return;
  notifications().notify({
    group: "run",
    level: "info",
    title: "Resources updated",
    ...(mode === "classes"
      ? {
          body: "Classes were compiled. Restart the application to load them, or launch with the debugger to use HotSwap.",
        }
      : {}),
  });
}

/**
 * `automatic`: started by a frame deactivation, not by the user. Such an update never falls back
 * to a redeploy when HotSwap can't apply the classes: redeploying on every switch to another
 * application restarts the webapp under the user (and right after a start, while the browser it
 * opened takes focus).
 */
export async function updateApplication(
  session: UpdateSession,
  mode: string,
  { automatic = false }: { automatic?: boolean } = {},
): Promise<void> {
  if (!updateAllowed(session.config, mode) || updatingConfigs.has(session.config.id)) return;
  updatingConfigs.add(session.config.id);
  // The update saves and then compiles its modules: a save-triggered HotSwap prompt would
  // duplicate it, so the debugger's save hook stands down until the update finishes.
  setContext("run.applicationUpdating", true);
  useApplicationUpdates.setState((s) => ({ ids: new Set([...s.ids, session.id]) }));
  try {
    const debugging =
      !!session.debug || useDebugRunSessions.getState().sessions.some((s) => s.configId === session.config.id);
    if (mode === "restart") {
      const config = rerunConfig(session);
      if (session.debug) {
        await session.debug.stop();
        await executeAction("run.debugConfig", config);
      } else if (debugging) {
        await stopSession(session.id);
        await waitForExit([session.id], null);
        await executeAction("run.debugConfig", config);
      } else await startRun(config, session.id);
      return;
    }
    // The update's own save is not a user save: a HotSwap prompt for it would duplicate the
    // update's reload, so the debugger's save hook ignores it.
    setContext("run.savingForUpdate", true);
    try {
      await maybeEditorService()?.saveAll();
    } finally {
      setContext("run.savingForUpdate", false);
    }
    if (session.config.kind === "spring-boot") {
      await updateSpringBoot(session.config, mode, debugging);
    } else {
      // Synced: the deployment has the new outputs, but the WAR it was exploded from is older.
      const synced = mode !== "redeploy" && (await syncTomcatOutputs(session.config, mode === "resources"));
      if (!synced) {
        await buildTomcatArtifact(session.config, { fullWar: true });
        await call(commands.runTomcatUpdate(session.config, mode));
      }
      const reloadWebapp = async () =>
        void (await call(commands.runTomcatUpdate(session.config, synced ? "reloadSynced" : "redeploy")));
      const reload = async () => {
        await reloadWebapp();
        notifications().notify({ group: "run", level: "info", title: tx("Tomcat application reload requested") });
      };
      if (mode === "classes" && debugging) {
        if (synced && synced.classFiles.length === 0) {
          // Only resources changed, or a class was removed: there is nothing to redefine.
          // Asking HotSwap with an empty list makes it scan the module's outputs instead and
          // pick up every class an earlier build wrote, which Tomcat can only apply by
          // reloading the webapp.
          if (synced.reload && !automatic) await reload();
          else if (!automatic) notifications().notify({ group: "run", level: "info", title: "Application updated" });
        } else if (synced && synced.reload && !automatic) {
          // A class was added or removed, or a resource inside a dependency module's archive
          // changed: HotSwap cannot apply it, so reload the webapp. A frame deactivation never
          // restarts the webapp under the user, and applies the changed classes it can.
          await reload();
        } else {
          // The debugger reports the outcome. Dispatch alone says nothing about whether the JVM
          // accepted the change, so never follow it with an unconditional success notification.
          const dispatched =
            getAction("debug.reloadChangedClasses") &&
            (await executeAction("debug.reloadChangedClasses", {
              configId: session.config.id,
              ...(synced && {
                built: true,
                classFiles: synced.classFiles,
                outputDirs: synced.outputDirs,
                updated: automatic ? "silent" : "notify",
              }),
              ...(!automatic && { onStructuralChange: reloadWebapp }),
            }));
          if (!dispatched && !automatic) await reload();
        }
      } else if (synced && synced.reload) {
        // The deployment changed in a way the running app cannot pick up by itself: a class was
        // added or removed, or an archive was rewritten. Without HotSwap (a resource update in
        // debug, or a run started without the debugger) the class loader keeps serving the old
        // archive until the webapp reloads. A frame deactivation never restarts the webapp under
        // the user.
        if (!automatic) await reload();
      } else {
        notifications().notify({ group: "run", level: "info", title: "Application updated" });
      }
    }
    if (!session.debug) useRun.setState({ activeSession: session.id });
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      title: "Application update failed",
      body: e instanceof Error ? e.message : String(e),
    });
  } finally {
    updatingConfigs.delete(session.config.id);
    setContext("run.applicationUpdating", updatingConfigs.size > 0);
    useApplicationUpdates.setState((s) => ({ ids: new Set([...s.ids].filter((id) => id !== session.id)) }));
  }
}

/** The debugger's Reload Changed Classes for a running deployment. Like a plain reload, it never
 * restarts the webapp for a change the JVM refuses. */
export async function updateClasses(configId: string): Promise<void> {
  const session = updatableSessions().find((s) => s.config.id === configId);
  if (session) await updateApplication(session, "classes", { automatic: true });
}

/**
 * The configuration a toolbar contribution asks to update: `ContributedToolbar` passes its
 * `defaultArg` as a JSON string (`{ id, configId, kind, running, debug }`).
 */
export function updateTargetConfigId(arg: unknown): string | undefined {
  let value = arg;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === "object" && "configId" in value && typeof value.configId === "string"
    ? value.configId
    : undefined;
}

/**
 * Asks how to update the application. From a toolbar button the chooser opens under it; from the
 * action (shortcut, Find Action) it opens in the middle of the window. `target` is a session id
 * (`run1`, `debug:2`) or a configuration id from a toolbar contribution.
 */
export function showApplicationUpdate(target?: string, anchor?: HTMLElement): void {
  const state = useRun.getState();
  const candidates = updatableSessions();
  const wanted = target || state.activeSession;
  const session = candidates.find((s) => s.id === wanted || s.config.id === wanted) ?? candidates[0];
  if (!session) return;
  const policy = params(session)?.onUpdate ?? "ask";
  if (policy !== "ask" && updateAllowed(session.config, policy)) {
    void updateApplication(session, policy);
    return;
  }
  const choices = [
    ["resources", "Update resources"],
    ["classes", "Update classes and resources"],
    ...(session.config.kind === "tomcat" ? [["redeploy", "Redeploy"]] : []),
    ["restart", session.config.kind === "tomcat" ? "Restart server" : "Restart"],
  ];
  const rect = anchor?.getBoundingClientRect();
  showContextMenu(
    rect ? { x: rect.left, y: rect.bottom } : "center",
    [
      { kind: "header", label: "Update Application" },
      ...choices.map(([mode, label]) => ({
        label: label!,
        disabled: useApplicationUpdates.getState().ids.has(session.id) || !updateAllowed(session.config, mode!),
        run: () => {
          void updateApplication(session, mode!);
        },
      })),
    ],
    { owner: anchor },
  );
}

export function updateOnDeactivation(): void {
  for (const session of updatableSessions()) {
    const mode = params(session)?.onDeactivation;
    if (mode === "resources" || mode === "classes") void updateApplication(session, mode, { automatic: true });
  }
}

export function listenForApplicationDeactivation(): () => void {
  if (!isTauri()) return () => {};
  const listener = getCurrentWebviewWindow().listen("ide://application-deactivated", updateOnDeactivation);
  return () => {
    void listener.then((unlisten) => unlisten());
  };
}

/** Syncs compiled classes and web resources into running exploded-artifact Tomcat deployments after a user Java build. */
export async function syncTomcatOnBuildCompleted(event: BuildCompletedEvent): Promise<void> {
  if (!event.userInitiated || !JAVA_BUILD_SYSTEMS.has(event.system)) return;
  const sessions = updatableSessions().filter(
    (s) =>
      s.config.kind === "tomcat" &&
      (s.config.params?.deployment ?? "artifact") === "artifact" &&
      !updatingConfigs.has(s.config.id),
  );
  for (const session of sessions) {
    updatingConfigs.add(session.config.id);
    useApplicationUpdates.setState((st) => ({ ids: new Set([...st.ids, session.id]) }));
    try {
      // oxlint-disable-next-line no-await-in-loop -- deployments sync in turn; parallel notices would race the shared tomcat-sync key and writes could target the same exploded artifact
      const synced = await syncTomcatOutputs(session.config, false, "noBuild");
      if (!synced) continue;
      const debugging =
        !!session.debug || useDebugRunSessions.getState().sessions.some((d) => d.configId === session.config.id);
      if (!debugging) {
        notifications().notify({ group: "run", level: "info", key: "tomcat-sync", title: "Tomcat classes updated" });
      }
    } catch {
      // Unrelated modules or stopped deployments leave the user's explicit build result undisturbed.
    } finally {
      updatingConfigs.delete(session.config.id);
      useApplicationUpdates.setState((st) => ({ ids: new Set([...st.ids].filter((id) => id !== session.id)) }));
    }
  }
}

export function installBuildTomcatSync(): () => void {
  return onBuildCompleted((event) => {
    void syncTomcatOnBuildCompleted(event);
  });
}
