import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunSession } from "./store";
const mocks = vi.hoisted(() => ({
  action: vi.fn(async () => true),
  build: vi.fn(async () => {}),
  sync: vi.fn(async (): Promise<false | { classFiles: string[]; outputDirs: string[]; reload: boolean }> => false),
  update: vi.fn(async () => ({ status: "ok", data: null })),
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  wait: vi.fn(async () => {}),
  debug: true,
  notify: vi.fn(),
  menu: vi.fn(),
  springBuild: vi.fn(async () => ({ status: "ok", data: { id: "build" } })),
  publish: vi.fn(async () => ({ status: "ok", data: null })),
  resolve: vi.fn(async () => ({
    status: "ok",
    data: {
      build: "succeeded",
      classPaths: ["/p/app/bin/main"],
      pathListSeparator: ":",
      writtenClasses: [],
      outputDirs: ["/p/app/bin/main"],
    },
  })),
  runBuild: vi.fn(async () => {}),
  buildListeners: new Set<(event: unknown) => void>(),
  state: { configs: [] as RunSession["config"][], sessions: [] as RunSession[], activeSession: null as string | null },
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = null;
  },
}));
vi.mock("@/platform/actions", () => ({ executeAction: mocks.action, getAction: () => ({}) }));
vi.mock("@/platform/ipc", () => ({
  call: async (p: Promise<{ data: unknown }>) => (await p).data,
  isTauri: () => false,
  nextRequestId: () => 1,
  commands: {
    runTomcatUpdate: mocks.update,
    runApplicationBuild: mocks.springBuild,
    runApplicationPublish: mocks.publish,
    javaResolveLaunch: mocks.resolve,
  },
}));
vi.mock("@/workbench/contributions", () => ({
  followLaunchBuild: () => ({ onEvent() {}, finish() {} }),
  maybeEditorService: () => ({ saveAll: async () => {} }),
  notifications: () => ({ notify: mocks.notify }),
  onBuildCompleted: (listener: (event: unknown) => void) => {
    mocks.buildListeners.add(listener);
    return () => mocks.buildListeners.delete(listener);
  },
  useDebugRunSessions: {
    getState: () => ({
      sessions: mocks.debug ? [{ configId: "tomcat:one" }, { configId: "boot" }] : [],
      serviceSessions: [],
    }),
  },
}));
vi.mock("@/ui", () => ({ showContextMenu: mocks.menu }));
vi.mock("@/platform/javaLaunch", async (original) => ({
  ...(await original<typeof import("@/platform/javaLaunch")>()),
  resolveJavaModule: async () => "app",
}));
vi.mock("./buildUpdate", async (original) => ({
  ...(await original<typeof import("./buildUpdate")>()),
  runUpdateBuild: mocks.runBuild,
}));
vi.mock("./tomcat", () => ({ buildTomcatArtifact: mocks.build, syncTomcatOutputs: mocks.sync }));
vi.mock("./store", () => ({
  rerunConfig: (s: Pick<RunSession, "config">) => mocks.state.configs.find((c) => c.id === s.config.id) ?? s.config,
  startRun: mocks.start,
  stopSession: mocks.stop,
  waitForExit: mocks.wait,
  useRun: { setState: vi.fn(), getState: () => mocks.state },
}));
import {
  installBuildTomcatSync,
  syncTomcatOnBuildCompleted,
  updateApplication as updateTomcat,
  showApplicationUpdate,
  updateOnDeactivation,
  updatableSessions,
  updateClasses,
  updateTargetConfigId,
  useApplicationUpdates,
} from "./applicationUpdate";
const outputs = { classFiles: ["/out/A.class"], outputDirs: ["/out"], reload: false };
const session = { id: "run1", config: { id: "tomcat:one", kind: "tomcat" } } as RunSession;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.debug = true;
  mocks.action.mockResolvedValue(true);
  mocks.sync.mockResolvedValue(false);
  mocks.state.configs = [];
  mocks.state.sessions = [];
  mocks.state.activeSession = null;
  useApplicationUpdates.setState({ ids: new Set() });
});
describe("Tomcat application updates", () => {
  it("builds and copies the deployment before requesting scoped HotSwap", async () => {
    await updateTomcat(session, "classes");
    expect(mocks.build).toHaveBeenCalledWith(session.config, { fullWar: true });
    expect(mocks.update).toHaveBeenCalledWith(session.config, "classes");
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "tomcat:one",
      onStructuralChange: expect.any(Function),
    });
    expect(mocks.build.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]!);
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.action.mock.invocationCallOrder[0]!);
  });
  it("copies the compiled outputs into the deployment without rebuilding the WAR when it can", async () => {
    mocks.sync.mockResolvedValue(outputs);
    await updateTomcat(session, "classes");
    expect(mocks.sync).toHaveBeenCalledWith(session.config, false);
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "tomcat:one",
      built: true,
      classFiles: outputs.classFiles,
      outputDirs: outputs.outputDirs,
      updated: "notify",
      onStructuralChange: expect.any(Function),
    });
    expect(mocks.notify).not.toHaveBeenCalled();
    await updateTomcat(session, "redeploy");
    expect(mocks.build).toHaveBeenCalledWith(session.config, { fullWar: true });
    expect(mocks.update).toHaveBeenCalledWith(session.config, "redeploy");
  });
  it("does not replace classes when updating only resources", async () => {
    await updateTomcat(session, "resources");
    expect(mocks.update).toHaveBeenCalledWith(session.config, "resources");
    expect(mocks.action).not.toHaveBeenCalled();
  });
  it("waits for clean shutdown before restarting a debug server", async () => {
    await updateTomcat(session, "restart");
    expect(mocks.stop).toHaveBeenCalledWith("run1");
    expect(mocks.wait).toHaveBeenCalledWith(["run1"], null);
    expect(mocks.wait.mock.invocationCallOrder[0]).toBeLessThan(mocks.action.mock.invocationCallOrder[0]!);
    expect(mocks.action).toHaveBeenCalledWith("run.debugConfig", session.config);
  });
  it("restarts with the configuration as edited since the server started", async () => {
    const edited = { ...session.config, name: "Tomcat (edited)" };
    mocks.state.configs = [edited];
    try {
      await updateTomcat(session, "restart");
      expect(mocks.action).toHaveBeenCalledWith("run.debugConfig", edited);
    } finally {
      mocks.state.configs = [];
    }
  });
  it("redeploys when the debugger cannot perform HotSwap", async () => {
    mocks.action.mockResolvedValue(false);
    await updateTomcat(session, "classes");
    expect(mocks.update).toHaveBeenLastCalledWith(session.config, "redeploy");
  });
  it("never redeploys from a frame deactivation when HotSwap can't apply the classes", async () => {
    mocks.sync.mockResolvedValue(outputs);
    mocks.action.mockResolvedValue(false);
    await updateTomcat(session, "classes", { automatic: true });
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "tomcat:one",
      built: true,
      classFiles: outputs.classFiles,
      outputDirs: outputs.outputDirs,
      updated: "silent",
    });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.build).not.toHaveBeenCalled();
  });
  it("reloads the webapp when a class was added or removed instead of using HotSwap", async () => {
    mocks.sync.mockResolvedValue({ ...outputs, reload: true });
    await updateTomcat(session, "classes");
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(session.config, "reloadSynced");
  });
  it("never reloads the webapp from a frame deactivation when a class was added or removed", async () => {
    mocks.sync.mockResolvedValue({ ...outputs, reload: true });
    await updateTomcat(session, "classes", { automatic: true });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "tomcat:one",
      built: true,
      classFiles: outputs.classFiles,
      outputDirs: outputs.outputDirs,
      updated: "silent",
    });
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("does not ask HotSwap to reload when the sync wrote no classes", async () => {
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: ["/out"], reload: false });
    await updateTomcat(session, "classes");
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Application updated" }));
  });
  it("stays quiet for a frame deactivation when the sync wrote no classes", async () => {
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: ["/out"], reload: false });
    await updateTomcat(session, "classes", { automatic: true });
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("does not ask HotSwap to reload a removed class during a frame deactivation", async () => {
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: ["/out"], reload: true });
    await updateTomcat(session, "classes", { automatic: true });
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("reloads the webapp when a dependency module's archive changed", async () => {
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: [], reload: true });
    await updateTomcat(session, "resources");
    expect(mocks.sync).toHaveBeenCalledWith(session.config, true);
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(session.config, "reloadSynced");
  });
  it("never reloads the webapp from a frame deactivation for a changed archive", async () => {
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: [], reload: true });
    await updateTomcat(session, "resources", { automatic: true });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("reloads the webapp for synced changes when the configuration is not debugged", async () => {
    mocks.debug = false;
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: [], reload: true });
    await updateTomcat(session, "classes");
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(session.config, "reloadSynced");
  });
  it("never reloads the webapp from a frame deactivation when the configuration is not debugged", async () => {
    mocks.debug = false;
    mocks.sync.mockResolvedValue({ classFiles: [], outputDirs: [], reload: true });
    await updateTomcat(session, "resources", { automatic: true });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("updates the deployment for the debugger's reload without redeploying a refused change", async () => {
    mocks.sync.mockResolvedValue(outputs);
    mocks.state.sessions = [{ ...session, status: "running" }];
    await updateClasses("tomcat:other");
    expect(mocks.sync).not.toHaveBeenCalled();
    await updateClasses("tomcat:one");
    expect(mocks.sync).toHaveBeenCalledWith(session.config, false);
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "tomcat:one",
      built: true,
      classFiles: outputs.classFiles,
      outputDirs: outputs.outputDirs,
      updated: "silent",
    });
  });
  it("requests a reload without overwriting synced classes with an older WAR", async () => {
    mocks.sync.mockResolvedValue(outputs);
    mocks.action.mockResolvedValue(false);
    await updateTomcat(session, "classes");
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(session.config, "reloadSynced");
  });
  it("builds the WAR once when it was already rebuilt for the update", async () => {
    mocks.action.mockResolvedValue(false);
    await updateTomcat(session, "classes");
    expect(mocks.build).toHaveBeenCalledTimes(1);
  });
});

const boot = {
  id: "boot1",
  status: "running",
  config: { id: "boot", kind: "spring-boot", args: ["-cp", "${classpath}", "a.Main"] },
} as RunSession;
describe("Spring Boot application updates", () => {
  it("processes resources and publishes them to the resolved runtime output", async () => {
    await updateTomcat(boot, "resources");
    expect(mocks.resolve).toHaveBeenCalledWith("app", false, "noBuild", 1, true, false, expect.anything());
    expect(mocks.runBuild).toHaveBeenCalledWith({ id: "build" });
    expect(mocks.publish).toHaveBeenCalledWith(boot.config, ["/p/app/bin/main"], "a.Main");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.action).not.toHaveBeenCalled();
  });
  it("compiles and invokes the existing scoped HotSwap action in debug", async () => {
    await updateTomcat(boot, "classes");
    expect(mocks.resolve).toHaveBeenCalledWith("app", false, "make", 1, true, false, expect.anything());
    expect(mocks.action).toHaveBeenCalledWith("debug.reloadChangedClasses", {
      configId: "boot",
      built: true,
      classFiles: [],
      outputDirs: ["/p/app/bin/main"],
      updated: "notify",
    });
  });
  it("explains compiled classes require restart without a debugger", async () => {
    mocks.debug = false;
    await updateTomcat(boot, "classes");
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("Restart the application") }),
    );
  });
  it("explains the restart requirement if the attached debugger cannot dispatch HotSwap", async () => {
    mocks.action.mockResolvedValueOnce(false);
    await updateTomcat(boot, "classes");
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("Restart the application") }),
    );
  });
  it("names the compile errors when the update's Java build fails", async () => {
    mocks.resolve.mockResolvedValueOnce({
      status: "ok",
      data: {
        build: "withErrors",
        classPaths: [],
        pathListSeparator: ":",
        errors: [{ path: "/p/app/src/A.java", line: 1, column: 1, message: "illegal character: '\\ufeff'" }],
        errorCount: 1,
        hints: [],
      },
    } as never);
    await updateTomcat(boot, "classes");
    expect(mocks.runBuild).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        body: "Application update build failed\n/p/app/src/A.java:1:1: error: illegal character: '\\ufeff'",
      }),
    );
  });
  it("never publishes resources after a failed build", async () => {
    mocks.runBuild.mockRejectedValueOnce(new Error("failed"));
    await updateTomcat(boot, "resources");
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
  });
  it("does not overlap updates of a session", async () => {
    let finish!: () => void;
    mocks.runBuild.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = updateTomcat(boot, "resources");
    await vi.waitFor(() => expect(mocks.runBuild).toHaveBeenCalled());
    await updateTomcat(boot, "resources");
    expect(mocks.runBuild).toHaveBeenCalledTimes(1);
    finish();
    await first;
    expect(useApplicationUpdates.getState().ids.size).toBe(0);
  });
  it("retains the chooser by default and never offers redeploy", () => {
    mocks.state.sessions = [boot];
    showApplicationUpdate();
    const items = mocks.menu.mock.calls[0]![1];
    expect(items.map((i: { label: string }) => i.label)).toEqual([
      "Update Application",
      "Update resources",
      "Update classes and resources",
      "Restart",
    ]);
  });
  it("opens the chooser under the button that asked, or in the middle of the window from the action (#11279)", () => {
    mocks.state.sessions = [boot];
    const button = document.createElement("button");
    button.getBoundingClientRect = () => ({ left: 640, bottom: 512 }) as DOMRect;
    showApplicationUpdate(boot.id, button);
    expect(mocks.menu.mock.calls[0]![0]).toEqual({ x: 640, y: 512 });
    expect(mocks.menu.mock.calls[0]![2]).toEqual({ owner: button });
    showApplicationUpdate(boot.id);
    expect(mocks.menu.mock.calls[1]![0]).toBe("center");
  });
  it("updates the configuration a debug toolbar contribution names", () => {
    mocks.state.sessions = [boot];
    // The slot item's defaultArg is the JSON payload ContributedToolbar passes to the action.
    const payload = JSON.stringify({
      id: "7",
      configId: boot.config.id,
      kind: "spring-boot",
      running: true,
      debug: true,
    });
    showApplicationUpdate(updateTargetConfigId(payload));
    expect(mocks.menu).toHaveBeenCalledTimes(1);
    expect(updateTargetConfigId(payload)).toBe("boot");
    expect(updateTargetConfigId({ configId: "tomcat:one" })).toBe("tomcat:one");
    expect(updateTargetConfigId("not json")).toBeUndefined();
    expect(updateTargetConfigId(undefined)).toBeUndefined();
  });
  it("uses current saved policies and defaults deactivation to doing nothing", async () => {
    mocks.state.sessions = [boot];
    updateOnDeactivation();
    expect(mocks.resolve).not.toHaveBeenCalled();
    mocks.state.configs = [{ ...boot.config, params: { onUpdate: "resources", onDeactivation: "resources" } }];
    showApplicationUpdate(boot.id);
    expect(mocks.menu).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(useApplicationUpdates.getState().ids.size).toBe(0));
    updateOnDeactivation();
    await vi.waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(2));
  });
  it("enables only running, local application sessions", () => {
    mocks.state.sessions = [
      boot,
      { ...boot, id: "done", status: "finished" },
      { ...boot, id: "goal", config: { ...boot.config, kind: "maven" } },
      { ...boot, id: "remote", config: { ...boot.config, target: "ssh" } },
    ];
    expect(updatableSessions().map((s) => s.id)).toEqual([boot.id]);
  });

  it("syncs exploded Tomcat artifact deployments after user Java builds without redundant notifications while debugging", async () => {
    const tomcatSession = {
      id: "run-tomcat",
      status: "running",
      config: { id: "tomcat:one", kind: "tomcat", params: { deployment: "artifact" } },
    } as unknown as RunSession;
    const warSession = {
      id: "run-war",
      status: "running",
      config: { id: "tomcat:war", kind: "tomcat", params: { deployment: "war" } },
    } as unknown as RunSession;
    mocks.state.sessions = [tomcatSession, warSession];
    mocks.sync.mockResolvedValue(outputs);

    // Non-debugged running Tomcat notifies that outputs were synced; WAR deployments are untouched.
    mocks.debug = false;
    const off = installBuildTomcatSync();
    try {
      for (const listener of mocks.buildListeners) {
        listener({ kind: "compileFile", file: "/p/app/src/A.java", system: "maven", userInitiated: true });
      }
      await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
      expect(mocks.sync).toHaveBeenCalledWith(tomcatSession.config, false, "noBuild");
      expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Tomcat classes updated" }));

      // Debugged Tomcat syncs silently so HotSwap owns the notification; non-user or non-Java builds skip sync.
      mocks.notify.mockClear();
      mocks.debug = true;
      await syncTomcatOnBuildCompleted({ kind: "build", file: null, system: "gradle", userInitiated: true });
      expect(mocks.sync).toHaveBeenCalledTimes(2);
      expect(mocks.notify).not.toHaveBeenCalled();

      await syncTomcatOnBuildCompleted({ kind: "build", file: null, system: "maven", userInitiated: false });
      await syncTomcatOnBuildCompleted({ kind: "build", file: null, system: "cargo", userInitiated: true });
      expect(mocks.sync).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });
});
