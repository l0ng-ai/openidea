import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executeAction = vi.hoisted(() => vi.fn());
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction,
}));

const ipc = vi.hoisted(() => {
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ok,
    cancelRequest: vi.fn((_request: number) => Promise.resolve()),
    javaBuildWorkspace: vi.fn((_module: string, _request?: number) => ok("succeeded" as string)),
    debugStart: vi.fn(() => ok(7)),
    debugRedefineClasses: vi.fn(() =>
      ok({ changedClasses: ["com.x.A", "com.x.B"], errorMessage: null as string | null }),
    ),
  };
});

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const { ok: _ok, ...cmds } = ipc;
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...cmds } };
});

const resolveJavaLaunch = vi.hoisted(() => vi.fn());
vi.mock("@/platform/javaLaunch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/javaLaunch")>()),
  resolveJavaLaunch,
}));

const saveAll = vi.hoisted(() => vi.fn(async () => {}));
const expire = vi.hoisted(() => vi.fn());
const notes = vi.hoisted(
  () => [] as Array<{ level: string; title: string; body?: unknown; actions?: { label: string; run: () => void }[] }>,
);
vi.mock("@/workbench/contributions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    notifications: () => ({ notify: (n: (typeof notes)[number]) => void notes.push(n), expire }),
    maybeEditorService: () => ({ saveAll }),
  };
});

import { IpcError, type DebugCapabilities, type DebugSessionId } from "@/platform/ipc";
import { getContext, setContext } from "@/platform/context";
import { _emitEditorEvent } from "@/editor/api";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import {
  notifyBuildCompleted,
  onJavaClassesRedefined,
  type AttachedModule,
  type BuildCompletedEvent,
  type JavaClassesRedefinedEvent,
} from "@/workbench/contributions";
import {
  cancelHotSwapBuild,
  hotSwapMenuItems,
  hotSwapMessage,
  installSaveHotSwap,
  installBuildHotSwap,
  onHotCodeReplace,
  onJavaBuildCompleted,
  reloadChangedClasses,
} from "../hotswap";
import { publishContext, startSession, useDebug, type DebugSession } from "../state";

function session(id: number, hotCodeReplace: boolean): DebugSession {
  return {
    id: id as DebugSessionId,
    name: "App",
    adapter: hotCodeReplace ? "java-debug" : "debugpy",
    parent: null,
    launch: {
      name: "App",
      adapter: "java-debug",
      request: "launch",
      program: null,
      args: [],
      cwd: "/p/app",
      env: {},
      extraJson: null,
    },
    process: null,
    status: "running",
    stoppedThread: null,
    stopReason: null,
    stopDescription: null,
    threads: [],
    selectedThread: null,
    frames: [],
    selectedFrame: null,
    hits: 0,
    stops: 0,
    exitCode: null,
    caps: { hotCodeReplace } as DebugCapabilities,
  };
}

describe("HotSwap", () => {
  beforeEach(() => {
    notes.length = 0;
    useProject.setState({ project: null, settings: undefined });
    saveAll.mockClear();
    executeAction.mockClear();
    ipc.cancelRequest.mockClear();
    ipc.javaBuildWorkspace.mockClear();
    ipc.debugRedefineClasses.mockReset();
    ipc.debugRedefineClasses.mockImplementation(() =>
      ipc.ok({ changedClasses: ["com.x.A", "com.x.B"], errorMessage: null }),
    );
    resolveJavaLaunch.mockReset();
    resolveJavaLaunch.mockImplementation(() =>
      Promise.resolve({ build: "succeeded", outputDirs: ["/p/app/target/classes"], writtenClasses: [] }),
    );
    useDebug.setState({ sessions: { 1: session(1, true), 2: session(2, false) }, active: 1 });
    publishContext();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is enabled only with a session whose adapter can redefine classes", () => {
    expect(getContext().debugCanHotSwap).toBe(true);
    useDebug.setState({ sessions: { 2: session(2, false) }, active: 2 });
    publishContext();
    expect(getContext().debugCanHotSwap).toBe(false);
  });

  it("offers the reload in the editor menu of a Java file while a session can reload classes", () => {
    expect(hotSwapMenuItems(["/p/app/src/A.java"])).toEqual([{ kind: "action", action: "debug.reloadChangedClasses" }]);
    expect(hotSwapMenuItems(["/p/app/pom.xml"])).toEqual([]);
    useDebug.setState({ sessions: { 2: session(2, false) }, active: 2 });
    expect(hotSwapMenuItems(["/p/app/src/A.java"])).toEqual([]);
  });

  it("builds, reloads in Java sessions and reports the count", async () => {
    await reloadChangedClasses();
    expect(ipc.javaBuildWorkspace).toHaveBeenCalledWith("/p/app", expect.any(Number));
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(1);
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, null, null);
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "2 classes reloaded" });
  });

  function analyzerSession(): DebugSession {
    const s = session(1, true);
    return {
      ...s,
      adapter: "java-analyzer",
      launch: { ...s.launch!, adapter: "java-analyzer", extraJson: JSON.stringify({ projectRoot: "/p/app" }) },
      runConfig: {
        id: "boot",
        kind: "spring-boot",
        args: ["-cp", "${classpath}", "com.x.App"],
        params: { module: "app" },
      } as unknown as NonNullable<DebugSession["runConfig"]>,
    };
  }

  it("builds a java-analyzer session's module and reloads its compiled outputs", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    await reloadChangedClasses();
    // java-analyzer has no build of its own: the IDE's Java build compiles the module.
    expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
    expect(resolveJavaLaunch).toHaveBeenCalledWith(
      "/p/app",
      false,
      "make",
      expect.any(Number),
      expect.anything(),
      false,
      undefined,
    );
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, ["/p/app/target/classes"], null);
  });

  it("reuses the outputs a build that just finished wrote, without building again", async () => {
    const s = analyzerSession();
    s.launch = {
      ...s.launch!,
      extraJson: JSON.stringify({ projectRoot: "/p/app", outputDirs: ["/p/app/target/classes"] }),
    };
    useDebug.setState({ sessions: { 1: s }, active: 1 });
    await reloadChangedClasses(true, { built: true });
    expect(resolveJavaLaunch).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, ["/p/app/target/classes"], null);
  });

  it("reloads the class files a build reported, without scanning its outputs", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    await reloadChangedClasses(true, { built: true, classFiles: ["/p/app/out/A.class"] });
    expect(resolveJavaLaunch).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, [], ["/p/app/out/A.class"]);
  });

  it("reloads the application instead of redefining more classes than the adapter can answer for", async () => {
    const s = analyzerSession();
    s.launch = null;
    s.runConfig = { ...s.runConfig!, kind: "tomcat", id: "tc" };
    useDebug.setState({ sessions: { 1: s }, active: 1 });
    const onStructuralChange = vi.fn(async () => {});
    const classFiles = Array.from({ length: 201 }, (_, i) => `/out/C${i}.class`);
    await reloadChangedClasses(true, {
      configId: "tc",
      built: true,
      outputDirs: ["/out"],
      classFiles,
      onStructuralChange,
    });
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(onStructuralChange).toHaveBeenCalledTimes(1);
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Tomcat application reload requested" });
  });

  it("warns instead of waiting for a timeout when too many classes changed without a reload", async () => {
    const s = analyzerSession();
    s.launch = null;
    s.runConfig = { ...s.runConfig!, kind: "tomcat", id: "tc" };
    useDebug.setState({ sessions: { 1: s }, active: 1 });
    const classFiles = Array.from({ length: 201 }, (_, i) => `/out/C${i}.class`);
    await reloadChangedClasses(true, { configId: "tc", built: true, outputDirs: ["/out"], classFiles });
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "warning", title: "Too many classes changed for Hot Swap" });
  });

  it("reports an applied update instead of nothing to reload when only resources changed", async () => {
    const s = analyzerSession();
    s.launch = {
      ...s.launch!,
      extraJson: JSON.stringify({ projectRoot: "/p/app", outputDirs: ["/p/app/target/classes"] }),
    };
    useDebug.setState({ sessions: { 1: s }, active: 1 });
    ipc.debugRedefineClasses.mockImplementation(() => ipc.ok({ changedClasses: [], errorMessage: null }));
    await reloadChangedClasses(true, { built: true, updated: "notify" });
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Application updated" });
    notes.length = 0;
    await reloadChangedClasses(true, { built: true, updated: "silent" });
    expect(notes).toEqual([]);

    // Without the outputs of the update it compiles: its progress doesn't stay.
    s.launch = { ...s.launch!, extraJson: JSON.stringify({ projectRoot: "/p/app", outputDirs: [] }) };
    useDebug.setState({ sessions: { 1: s }, active: 1 });
    expire.mockClear();
    await reloadChangedClasses(true, { built: true, updated: "silent" });
    const progress = notes.at(-1) as { title: string; key?: string };
    expect(progress.title).toBe("Compiling changed classes…");
    expect(expire).toHaveBeenCalledExactlyOnceWith(progress.key);
  });

  it("reuses the synced files in an attached Tomcat session and hands a structural refusal back once", async () => {
    const s = analyzerSession();
    s.launch = null;
    s.runConfig = { ...s.runConfig!, kind: "tomcat", id: "tc" };
    useDebug.setState({ sessions: { 1: s, 2: session(2, true) } });
    const outputs = { configId: "tc", built: true, outputDirs: ["/out"], classFiles: ["/out/A.class"] };
    ipc.debugRedefineClasses.mockImplementationOnce(() =>
      ipc.ok({ changedClasses: [], errorMessage: "JDWP error 64 (SCHEMA_CHANGE_NOT_IMPLEMENTED)" }),
    );
    // Automatic updates must leave a refusal pending for the next explicit update.
    await reloadChangedClasses(true, outputs);
    expect(saveAll).not.toHaveBeenCalled();
    expect(notes.at(-1)?.level).toBe("error");
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, outputs.outputDirs, outputs.classFiles);
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(1);
    const onStructuralChange = vi.fn(async () => {});
    ipc.debugRedefineClasses.mockImplementation(() => ipc.ok({ changedClasses: [], errorMessage: null }));
    const manual = { ...outputs, classFiles: [], onStructuralChange };
    await reloadChangedClasses(true, manual);
    expect(onStructuralChange).toHaveBeenCalledTimes(1);
    await reloadChangedClasses(true, manual);
    expect(onStructuralChange).toHaveBeenCalledTimes(1);
    expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
    expect(resolveJavaLaunch).not.toHaveBeenCalled();
    expect(notes.at(-1)?.level).toBe("info");
  });

  it("updates a Tomcat deployment instead of redefining its classes only, and still reloads other sessions", async () => {
    const tomcat = { ...analyzerSession(), launch: null, attached: () => ({ module: "/p/web", test: false }) };
    tomcat.runConfig = { ...tomcat.runConfig!, kind: "tomcat", id: "tc", params: { deployment: "artifact" } };
    executeAction.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    useDebug.setState({ sessions: { 1: tomcat } });
    await reloadChangedClasses();
    expect(executeAction).toHaveBeenCalledWith("run.updateClasses", { configId: "tc" });
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();

    useDebug.setState({ sessions: { 1: tomcat, 2: session(2, true) } });
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(1);
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(2, null, null);

    // The update's own reload names the configuration; a WAR file has no classes to update.
    executeAction.mockClear();
    useDebug.setState({ sessions: { 1: tomcat } });
    await reloadChangedClasses(true, { configId: "tc" });
    tomcat.runConfig = { ...tomcat.runConfig, params: { deployment: "war" } };
    useDebug.setState({ sessions: { 1: tomcat } });
    await reloadChangedClasses();
    expect(executeAction).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(3);
  });

  /** Attaches java-analyzer to a JVM a build tool started, as `debug.attach` does. */
  async function attach(attached?: AttachedModule) {
    useDebug.setState({ sessions: {}, active: null });
    const launch = {
      name: "app",
      adapter: "java-analyzer",
      request: "attach",
      program: null,
      args: [],
      cwd: "/p",
      env: {},
      extraJson: JSON.stringify({ projectRoot: "/p", hostName: "127.0.0.1", port: 5005 }),
    };
    const id = await startSession(launch, { rerunnable: false, attached: attached && (() => attached) });
    useDebug.setState((s) => ({
      sessions: { [id!]: { ...s.sessions[id!]!, caps: { hotCodeReplace: true } as DebugCapabilities } },
    }));
  }

  it("builds the module of a JVM that Gradle started, and never asks jdtls", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    await attach({ module: "/p/app", test: true, gradle: true });
    await reloadChangedClasses();
    const [any, follower] = [expect.any(Number), expect.anything()];
    expect(resolveJavaLaunch).toHaveBeenCalledWith("/p/app", true, "make", any, follower, false, true);
    expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(7, ["/p/app/target/classes"], null);

    // Attached by hand to a project with one module.
    await attach();
    await reloadChangedClasses();
    expect(resolveJavaLaunch).toHaveBeenLastCalledWith(
      "/p",
      false,
      "make",
      expect.any(Number),
      expect.anything(),
      false,
      undefined,
    );
  });

  describe("when the JVM attached to can run any module of a build", () => {
    beforeEach(() => {
      const gradle = [
        { dir: "a", projects: [{ dir: "a" }] },
        { dir: "b", projects: [{ dir: "b" }, { dir: "b/app" }] },
      ];
      useProject.setState({ project: { root: "/p" } as never });
      useBuildModel.setState({ model: { gradle, maven: { projects: [{ dir: "/w/lib" }] } } as never });
    });
    afterEach(() => useBuildModel.setState({ model: null }));

    const completed = (file: string | null, outputDirs: string[] = [], userInitiated = false): BuildCompletedEvent => ({
      kind: "build",
      file,
      system: "javac",
      userInitiated,
      outputDirs,
    });
    const builds = (file: string | null, outputDirs?: string[]) =>
      executeAction.mockImplementationOnce(async () => {
        notifyBuildCompleted(completed(file, outputDirs));
        return true;
      });
    const buildOfB = ["build.buildModule", { target: "/p/b", activate: false, wait: true }] as const;

    it("builds that build and reloads from all its modules", async () => {
      await attach({ module: "/p/b", nested: true, test: true, gradle: true });
      builds("/p/b");
      await reloadChangedClasses();
      expect(executeAction).toHaveBeenCalledWith(...buildOfB);
      expect(resolveJavaLaunch).not.toHaveBeenCalled();
      const dirs = ["/p/b/build/classes", "/p/b/app/build/classes"];
      expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(7, dirs, null);

      // The build reports its own failure.
      ipc.debugRedefineClasses.mockClear();
      await reloadChangedClasses();
      expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    });

    it("builds the project when the JVM was attached to by hand, even before the build model loaded", async () => {
      const { model } = useBuildModel.getState();
      useBuildModel.setState({ model: null });
      await attach();
      useBuildModel.setState({ model });
      builds(null);
      await reloadChangedClasses();
      expect(executeAction).toHaveBeenCalledWith("build.buildProject", { activate: false });
      const lib = ["/w/lib/target/classes", "/w/lib/target/test-classes"];
      const dirs = [...lib, "/p/a/build/classes", "/p/b/build/classes", "/p/b/app/build/classes"];
      expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(7, dirs, null);
    });

    it("reloads only from its own build after the user built other modules", async () => {
      await attach({ module: "/p/b", nested: true, test: false });
      useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "always" } } as never });
      builds("/p/b", ["/cache/b/app"]);
      setContext("build.running", true);
      onJavaBuildCompleted(completed("/p/a", ["/cache/a"], true));
      setContext("build.running", false);
      await vi.waitFor(() => expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(7, ["/cache/b/app"], null));
      expect(executeAction).toHaveBeenCalledWith(...buildOfB);
    });

    it("says so when a build is already running", async () => {
      await attach({ module: "/p/b", nested: true, test: false });
      setContext("build.running", true);
      try {
        await reloadChangedClasses();
      } finally {
        setContext("build.running", false);
      }
      expect(notes.at(-1)).toMatchObject({ title: "A build is running" });
      expect(executeAction).not.toHaveBeenCalled();
      expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    });
  });

  it.each(["timeout", "redefineClasses not implemented", "ADD_METHOD_NOT_IMPLEMENTED\nother error"])(
    "keeps ordinary adapter errors visible when building the attached module: %s",
    async (errorMessage) => {
      const s = { ...analyzerSession(), launch: null, attached: () => ({ module: "/p/web", test: false }) };
      s.runConfig = { ...s.runConfig!, kind: "tomcat", id: "tc" };
      useDebug.setState({ sessions: { 1: s } });
      const onStructuralChange = vi.fn(async () => {});
      ipc.debugRedefineClasses.mockImplementationOnce(() => ipc.ok({ changedClasses: [], errorMessage }));
      await reloadChangedClasses(true, { configId: "tc", onStructuralChange });
      expect(resolveJavaLaunch).toHaveBeenCalledWith(
        "/p/web",
        false,
        "make",
        expect.any(Number),
        expect.anything(),
        false,
        undefined,
      );
      expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
      expect(onStructuralChange).not.toHaveBeenCalled();
      expect(notes.at(-1)).toMatchObject({ level: "error", body: expect.stringContaining(errorMessage) });
    },
  );

  it("replaces the build's progress when the web application reloads instead", async () => {
    const s = { ...analyzerSession(), launch: null, attached: () => ({ module: "/p/web", test: false }) };
    s.runConfig = { ...s.runConfig!, kind: "tomcat", id: "tc" };
    useDebug.setState({ sessions: { 1: s } });
    ipc.debugRedefineClasses.mockImplementationOnce(() =>
      ipc.ok({ changedClasses: [], errorMessage: "schema change not implemented" }),
    );
    const onStructuralChange = vi.fn(async () => {});
    await reloadChangedClasses(true, { configId: "tc", onStructuralChange });
    expect(onStructuralChange).toHaveBeenCalledTimes(1);
    const progress = notes.find((n) => n.title === "Compiling changed classes…") as { key?: string };
    expect(notes.at(-1)).toMatchObject({ title: "Tomcat application reload requested", key: progress.key });
  });

  /** A java-debug session launched from the outputs of the IDE's build. */
  function builtSession(): DebugSession {
    const s = session(1, true);
    const extra = { projectRoot: "/p/app", outputDirs: ["/p/app/out"] };
    return { ...s, launch: { ...s.launch!, extraJson: JSON.stringify(extra) } };
  }

  it("builds a java-debug session's module as its launch did, instead of the jdtls workspace", async () => {
    useDebug.setState({ sessions: { 1: builtSession() }, active: 1 });
    await reloadChangedClasses();
    expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
    expect(resolveJavaLaunch).toHaveBeenCalledWith(
      "/p/app",
      false,
      "make",
      expect.any(Number),
      expect.anything(),
      false,
      undefined,
    );
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, ["/p/app/target/classes"], null);

    // A finished user build wrote the outputs already.
    resolveJavaLaunch.mockClear();
    await reloadChangedClasses(true, { built: true });
    expect(resolveJavaLaunch).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenLastCalledWith(1, ["/p/app/out"], null);
  });

  it("reloads after a cancelled build of a java-debug session's own module", async () => {
    useDebug.setState({ sessions: { 1: builtSession() }, active: 1 });
    resolveJavaLaunch.mockRejectedValueOnce(new IpcError({ kind: "cancelled", message: "cancelled" }));
    await reloadChangedClasses();
    expect(notes.at(-1)).toMatchObject({ title: "Hot Swap cancelled" });
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(1);
  });

  it("offers a reload on save, not after jdtls' builds, when jdtls did not compile the program", async () => {
    useDebug.setState({ sessions: { 1: builtSession() }, active: 1 });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    const off = installSaveHotSwap();
    try {
      onHotCodeReplace(1 as DebugSessionId, { kind: "hotCodeReplace", changeType: "BUILD_COMPLETE", message: "" });
      expect(notes).toEqual([]);
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      await vi.waitFor(() => expect(notes.at(-1)?.title).toBe("Classes changed"), { timeout: 3_000 });
      expect(resolveJavaLaunch).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("offers a reload after saving a Java file in a java-analyzer session", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "ask" } } as never });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    const off = installSaveHotSwap();
    try {
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      await vi.waitFor(() => expect(notes.at(-1)?.title).toBe("Classes changed"), { timeout: 3_000 });
      expect(notes.at(-1)).toMatchObject({
        level: "info",
        body: "Reload 'Main.java' into the running debug session?",
      });
      // Plan A: the module is compiled only when the user accepts.
      expect(resolveJavaLaunch).not.toHaveBeenCalled();
      notes.at(-1)!.actions![0]!.run();
      await vi.waitFor(
        () => expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, ["/p/app/target/classes"], null),
        { timeout: 3_000 },
      );
      expect(resolveJavaLaunch).toHaveBeenCalledWith(
        "/p/app",
        false,
        "make",
        expect.any(Number),
        expect.anything(),
        false,
        undefined,
      );
      expect(notes.at(-1)).toMatchObject({ level: "info", title: "2 classes reloaded" });
    } finally {
      off();
    }
  });

  it("reloads on save without asking when the policy is always", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "always" } } as never });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 240_000);
    const off = installSaveHotSwap();
    try {
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      await vi.waitFor(
        () => expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, ["/p/app/target/classes"], null),
        { timeout: 3_000 },
      );
      expect(notes.some((n) => n.title === "Classes changed")).toBe(false);
    } finally {
      off();
    }
  });

  it("leaves saves to jdtls when it compiled what the java-debug session runs", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 360_000);
    const off = installSaveHotSwap();
    try {
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(notes).toEqual([]);
      expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("drops a pending save prompt when the project changes before it fires", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    useProject.setState({
      project: { root: "/p/app" } as never,
      settings: { debugger: { hotSwapAfterCompile: "ask" } } as never,
    });
    // Past the quiet window an earlier test's reload left behind, so the debounce actually runs.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000_000);
    const off = installSaveHotSwap();
    try {
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      useProject.setState({ project: { root: "/p/other" } as never });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(notes).toEqual([]);
    } finally {
      off();
      useProject.setState({ project: null });
    }
  });

  it("offers a save made while a reload is running once the reload finishes", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "ask" } } as never });
    // Real elapsed time, far past any quiet window an earlier test left behind.
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + 1_000_000);
    const off = installSaveHotSwap();
    let finish!: () => void;
    resolveJavaLaunch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ build: "succeeded", outputDirs: [], writtenClasses: [] });
        }),
    );
    try {
      const reload = reloadChangedClasses(true);
      await vi.waitFor(() => expect(resolveJavaLaunch).toHaveBeenCalled(), { timeout: 3_000 });
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      finish();
      await reload;
      await vi.waitFor(() => expect(notes.at(-1)?.title).toBe("Classes changed"), { timeout: 5_000 });
      expect(notes.at(-1)).toMatchObject({ body: "Reload 'Main.java' into the running debug session?" });
    } finally {
      off();
    }
  });

  it("offers a save made while a build runs after the build ends", async () => {
    useDebug.setState({ sessions: { 1: analyzerSession() }, active: 1 });
    useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "ask" } } as never });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000_000);
    const off = installSaveHotSwap();
    try {
      setContext("build.running", true);
      _emitEditorEvent({ type: "docSaved", doc: 1, path: "/p/app/src/Main.java" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(notes).toEqual([]);
      setContext("build.running", false);
      await vi.waitFor(() => expect(notes.at(-1)?.title).toBe("Classes changed"), { timeout: 3_000 });
    } finally {
      off();
      setContext("build.running", false);
    }
  });

  it("limits a configuration update to that configuration's debug session", async () => {
    const one = { ...session(1, true), runConfig: { id: "tomcat:one" } as NonNullable<DebugSession["runConfig"]> };
    const two = { ...session(2, true), runConfig: { id: "tomcat:two" } as NonNullable<DebugSession["runConfig"]> };
    useDebug.setState({ sessions: { 1: one, 2: two } });
    await reloadChangedClasses(false, { configId: "tomcat:two" });
    expect(ipc.javaBuildWorkspace).not.toHaveBeenCalled();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledTimes(1);
    expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(2, null, null);
  });

  it("does not reload after a cancelled build", async () => {
    ipc.javaBuildWorkspace.mockImplementationOnce(() => ipc.ok("cancelled"));
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Hot Swap cancelled" });
  });

  it("treats a cancellation error as cancellation and requires a restart before reloading", async () => {
    ipc.javaBuildWorkspace.mockRejectedValueOnce(new IpcError({ kind: "cancelled", message: "cancelled" }));
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Hot Swap cancelled" });
    expect(getContext().debugHotSwapBuilding).toBe(false);
    cancelHotSwapBuild();
    expect(ipc.cancelRequest).not.toHaveBeenCalled();
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({
      level: "error",
      title: "Hot Swap failed",
      body: expect.stringContaining("Restart"),
    });
    useDebug.setState({ sessions: { 1: session(1, true) } });
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).toHaveBeenCalledExactlyOnceWith(1, null, null);
  });

  it("keeps the first request when reloads overlap and stops at the cancelled module", async () => {
    const two = session(3, true);
    two.launch = { ...two.launch!, cwd: "/p/other" };
    useDebug.setState({ sessions: { 1: session(1, true), 3: two } });
    let finish!: (result: { status: "ok"; data: string }) => void;
    ipc.javaBuildWorkspace.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const pending = reloadChangedClasses();
    await vi.waitFor(() => expect(ipc.javaBuildWorkspace).toHaveBeenCalledTimes(1));
    const request = ipc.javaBuildWorkspace.mock.calls[0]![1];
    expect(getContext().debugHotSwapBuilding).toBe(true);
    expect(notes.at(-1)).toMatchObject({ title: "Compiling changed classes…", actions: [expect.any(Object)] });
    await reloadChangedClasses();
    await reloadChangedClasses(false);
    expect(ipc.javaBuildWorkspace).toHaveBeenCalledTimes(1);
    cancelHotSwapBuild();
    cancelHotSwapBuild();
    expect(ipc.cancelRequest).toHaveBeenCalledExactlyOnceWith(request);
    // A success response racing the cancel must not reload partially compiled classes.
    finish({ status: "ok", data: "succeeded" });
    await pending;
    expect(ipc.javaBuildWorkspace).toHaveBeenCalledTimes(1);
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "info", title: "Hot Swap cancelled" });
    expect(getContext().debugHotSwapBuilding).toBe(false);
    cancelHotSwapBuild();
    expect(ipc.cancelRequest).toHaveBeenCalledTimes(1);
    await reloadChangedClasses();
    expect(ipc.javaBuildWorkspace).toHaveBeenCalledTimes(3);
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(useDebug.getState().sessions[3]?.hotSwapNeedsRestart).toBe(true);
  });

  it("does not report a partial reload after edit, cancel, edit, cancel, reload", async () => {
    // The cancelled builds wrote OrderBook.class, but the next build only reports OrderBookTest.
    ipc.javaBuildWorkspace.mockResolvedValueOnce({ status: "ok", data: "cancelled" });
    await reloadChangedClasses();
    ipc.javaBuildWorkspace.mockResolvedValueOnce({ status: "ok", data: "cancelled" });
    await reloadChangedClasses();
    ipc.debugRedefineClasses.mockResolvedValueOnce({
      status: "ok",
      data: { changedClasses: ["com.example.orders.OrderBookTest"], errorMessage: null },
    });
    await reloadChangedClasses();
    await reloadChangedClasses(false);
    expect(ipc.javaBuildWorkspace).toHaveBeenCalledTimes(3);
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.slice(-2)).toEqual([
      expect.objectContaining({ level: "error", title: "Hot Swap failed", body: expect.stringContaining("Restart") }),
      expect.objectContaining({ level: "error", title: "Hot Swap failed", body: expect.stringContaining("Restart") }),
    ]);
  });

  it("invalidates all live Java sessions when a configuration's workspace build is cancelled", async () => {
    const one = { ...session(1, true), runConfig: { id: "one" } as NonNullable<DebugSession["runConfig"]> };
    const two = { ...session(3, true), runConfig: { id: "two" } as NonNullable<DebugSession["runConfig"]> };
    useDebug.setState({ sessions: { 1: one, 2: session(2, false), 3: two } });
    ipc.javaBuildWorkspace.mockResolvedValueOnce({ status: "ok", data: "cancelled" });
    await reloadChangedClasses(true, { configId: "one" });
    await reloadChangedClasses(false, { configId: "two" });
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(useDebug.getState().sessions[2]?.hotSwapNeedsRestart).toBeUndefined();
    useDebug.setState((state) => ({ sessions: { ...state.sessions, 4: session(4, true) } }));
    await reloadChangedClasses(false);
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    useDebug.setState({ sessions: { 4: session(4, true) } });
    await reloadChangedClasses(false);
    expect(ipc.debugRedefineClasses).toHaveBeenCalledExactlyOnceWith(4, null, null);
  });

  it("does not reload after a failed build", async () => {
    ipc.javaBuildWorkspace.mockImplementationOnce(() => ipc.ok("failed"));
    await reloadChangedClasses();
    expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "error", title: "Hot Swap failed" });
  });

  it("words results like IDEA", () => {
    expect(hotSwapMessage(0, []).title).toBe("Loaded classes are up to date. Nothing to reload.");
    expect(hotSwapMessage(1, []).title).toBe("1 class reloaded");
    expect(hotSwapMessage(3, []).title).toBe("3 classes reloaded");
    expect(hotSwapMessage(3, ["boom"])).toMatchObject({ level: "error", body: "boom" });
  });

  it("reports what a reload redefined to java-classes-redefined listeners", async () => {
    const seen: JavaClassesRedefinedEvent[] = [];
    const off = onJavaClassesRedefined((e) => seen.push(e));
    try {
      await reloadChangedClasses();
      expect(seen).toEqual([{ session: "1", config: null, classes: ["com.x.A", "com.x.B"], error: null }]);

      const refused = "Failed to redefine classes: add method not implemented";
      ipc.debugRedefineClasses.mockImplementation(() => ipc.ok({ changedClasses: [], errorMessage: refused }));
      await reloadChangedClasses(false);
      expect(seen.at(-1)).toEqual({ session: "1", config: null, classes: [], error: refused });

      // Nothing new, but the refused change is still not in the JVM: reported again, as to the user.
      ipc.debugRedefineClasses.mockImplementation(() => ipc.ok({ changedClasses: [], errorMessage: null }));
      await reloadChangedClasses(false);
      expect(seen).toHaveLength(3);
      expect(seen.at(-1)).toEqual({ session: "1", config: null, classes: [], error: refused });
    } finally {
      off();
    }

    // A failed build reloads nothing and tells plugins nothing.
    ipc.javaBuildWorkspace.mockResolvedValueOnce({ status: "ok", data: "failed" });
    await reloadChangedClasses();
    expect(seen).toHaveLength(3);
  });

  it("reports each debug session's reload on its own, with its run configuration", async () => {
    const seen: JavaClassesRedefinedEvent[] = [];
    const off = onJavaClassesRedefined((e) => seen.push(e));
    const withConfig = (id: number, config: string): DebugSession => ({
      ...session(id, true),
      runConfig: { id: config } as DebugSession["runConfig"],
    });
    useDebug.setState({ sessions: { 1: withConfig(1, "orders"), 3: withConfig(3, "billing") }, active: 1 });
    ipc.debugRedefineClasses
      .mockImplementationOnce(() => ipc.ok({ changedClasses: ["com.orders.A"], errorMessage: null }))
      .mockImplementationOnce(() => ipc.ok({ changedClasses: ["com.billing.B"], errorMessage: null }));
    try {
      await reloadChangedClasses(false);
      expect(seen).toEqual([
        { session: "1", config: "orders", classes: ["com.orders.A"], error: null },
        { session: "3", config: "billing", classes: ["com.billing.B"], error: null },
      ]);
    } finally {
      off();
    }
  });

  it.each([0, 1, 3])("reports obsolete methods as a reload warning even with %s returned classes", (changed) => {
    expect(hotSwapMessage(changed, ["JVM contains obsolete methods"])).toMatchObject({
      level: "warning",
      title: "Classes reloaded",
      body: expect.stringContaining("Active frames keep running the old code"),
    });
    expect(hotSwapMessage(changed, ["JVM contains obsolete methods"], true).body).toContain(
      "bottom frame cannot be reset",
    );
  });

  it.each([
    "Failed to redefine classes: add method not implemented",
    "Failed to redefine classes: schema change not implemented",
    "Failed to redefine classes: JVM contains obsolete methods",
  ])("keeps a real failure even alongside obsolete methods: %s", (failure) => {
    for (const errors of [[failure], ["JVM contains obsolete methods", failure]]) {
      expect(hotSwapMessage(1, errors)).toMatchObject({ level: "error", title: "Hot Swap failed" });
    }
  });

  it("reports a refused redefine again on reloads that find the classes dropped", async () => {
    const refused = "redefineClasses failed: Failed to redefine classes: add method not implemented";
    const refuse = () => Promise.reject(new IpcError({ kind: "invalidInput", message: refused }));
    const empty = () => ipc.ok({ changedClasses: [], errorMessage: null });
    const upToDate = { level: "info", title: "Loaded classes are up to date. Nothing to reload." };
    // Maven, Gradle and Tomcat sessions attach: no launch to rerun.
    const live = { ...session(1, true), launch: null };
    useDebug.setState({ sessions: { 1: live }, active: 1 });
    ipc.debugRedefineClasses.mockImplementation(empty);

    ipc.debugRedefineClasses.mockImplementationOnce(refuse);
    await reloadChangedClasses(false);
    expect(notes.at(-1)).toMatchObject({ level: "error", title: "Hot Swap failed", body: refused });
    // An Update Application's reload right after it: java-debug dropped the refused classes.
    await reloadChangedClasses(false);
    await reloadChangedClasses(true, { built: true });
    expect(notes.at(-1)).toMatchObject({ level: "error", title: "Hot Swap failed", body: refused });

    // Classes reloaded since: the refusal is over.
    ipc.debugRedefineClasses.mockImplementationOnce(() => ipc.ok({ changedClasses: ["com.x.A"], errorMessage: null }));
    await reloadChangedClasses(false);
    await reloadChangedClasses(false);
    expect(notes.at(-1)).toMatchObject(upToDate);

    // A timeout leaves the outcome unknown.
    ipc.debugRedefineClasses.mockImplementationOnce(() =>
      Promise.reject(
        new IpcError({ kind: "protocol", message: "debug adapter did not answer `redefineClasses` in time" }),
      ),
    );
    await reloadChangedClasses(false);
    await reloadChangedClasses(false);
    expect(notes.at(-1)).toMatchObject(upToDate);

    // Another backend's session that got the same id: the old one went with the reset.
    ipc.debugRedefineClasses.mockImplementationOnce(refuse);
    await reloadChangedClasses(false);
    useDebug.setState({ sessions: {}, active: null });
    useDebug.setState({ sessions: { 1: { ...live } }, active: 1 });
    await reloadChangedClasses(false);
    expect(notes.at(-1)).toMatchObject(upToDate);

    // Its refusal arrives only after the switch.
    ipc.debugRedefineClasses.mockImplementationOnce(async () => {
      useDebug.setState({ sessions: {}, active: null });
      useDebug.setState({ sessions: { 1: { ...live } }, active: 1 });
      return refuse();
    });
    await reloadChangedClasses(false);
    await reloadChangedClasses(false);
    expect(notes.at(-1)).toMatchObject(upToDate);
  });

  it("points a refused structural change to Enhanced class redefinition when the configuration has it off", async () => {
    const refused = "Failed to redefine classes: add method not implemented";
    const hint = "turn on Enhanced class redefinition in the run configuration";
    expect(hotSwapMessage(0, [refused], false, true).body).toContain(hint);
    expect(hotSwapMessage(0, [refused], false, false).body).toBe(refused);
    expect(hotSwapMessage(0, ["boom"], false, true).body).toBe("boom");

    const withConfig = (kind: string, params: Record<string, string>) => ({
      ...session(1, true),
      runConfig: { id: kind, kind, params } as unknown as NonNullable<DebugSession["runConfig"]>,
    });
    ipc.debugRedefineClasses.mockImplementation(() => ipc.ok({ changedClasses: [], errorMessage: refused }));
    for (const [s, shown] of [
      [withConfig("application", {}), true],
      [withConfig("spring-boot", {}), true],
      [withConfig("application", { enhancedClassRedefinition: "true" }), false],
      [withConfig("tomcat", {}), true],
      [withConfig("tomcat", { enhancedClassRedefinition: "true" }), false],
      [withConfig("maven", {}), false],
      [session(1, true), false],
    ] as const) {
      useDebug.setState({ sessions: { 1: s } });
      // oxlint-disable-next-line no-await-in-loop -- one reload per session shape; each assertion reads its notification
      await reloadChangedClasses(false);
      expect(notes.at(-1)).toMatchObject({ level: "error", title: "Hot Swap failed" });
      expect(String(notes.at(-1)!.body).includes(hint)).toBe(shown);
    }

    useDebug.setState({ sessions: { 1: withConfig("application", {}) } });
    onHotCodeReplace(1 as DebugSessionId, { kind: "hotCodeReplace", changeType: "ERROR", message: refused });
    expect(notes.at(-1)).toMatchObject({ title: "Hot Swap", body: expect.stringContaining(hint) });
  });

  function pausedFrames(names: string[], restartFrame = true): DebugSession {
    return {
      ...session(1, true),
      status: "paused",
      caps: { hotCodeReplace: true, restartFrame } as DebugCapabilities,
      selectedThread: 1,
      selectedFrame: 11,
      frames: names.map((name, i) => ({
        id: 11 + i,
        name,
        path: "/p/App.java",
        line: 11,
        column: 0,
        presentationHint: null,
      })),
    };
  }

  it.each([
    [true, ["App.main(String[])"], false],
    [false, ["OrderBook.place()", "App.main(String[])"], false],
    [true, ["OrderBook.place()", "Native.call()[native method]"], false],
    [true, ["Native.call()[native method]", "App.main(String[])"], false],
    [true, ["OrderBook.place()", "App.main(String[])"], true],
  ])("offers Reset Frame only when supported and droppable (%s, %j)", async (supported, names, offered) => {
    useDebug.setState({ sessions: { 1: pausedFrames(names, supported) } });
    ipc.debugRedefineClasses.mockImplementationOnce(() =>
      ipc.ok({ changedClasses: [], errorMessage: "JVM contains obsolete methods" }),
    );
    await reloadChangedClasses(false);
    const note = notes.at(-1)!;
    expect(note).toMatchObject({ level: "warning", title: "Classes reloaded" });
    expect(note.actions).toHaveLength(offered ? 1 : 0);
    if (offered) {
      useDebug.setState({ active: 2 });
      note.actions![0]!.run();
      expect(executeAction).toHaveBeenCalledWith("debug.resetFrame");
      expect(useDebug.getState().active).toBe(1);
      expect(useDebug.getState().sessions[1]?.selectedFrame).toBe(11);
    }
  });

  it("does not reset a stale frame from an earlier suspension", async () => {
    const s = pausedFrames(["OrderBook.place()", "App.main(String[])"]);
    useDebug.setState({ sessions: { 1: s } });
    ipc.debugRedefineClasses.mockImplementationOnce(() =>
      ipc.ok({ changedClasses: [], errorMessage: "JVM contains obsolete methods" }),
    );
    await reloadChangedClasses(false);
    useDebug.setState({ sessions: { 1: { ...s, frames: [...s.frames] } } });
    notes.at(-1)!.actions![0]!.run();
    expect(executeAction).not.toHaveBeenCalled();
  });

  it("maps java-debug's obsolete-method ERROR event to the same warning", () => {
    useDebug.setState({ sessions: { 1: pausedFrames(["App.main(String[])"]) } });
    onHotCodeReplace(1 as DebugSessionId, {
      kind: "hotCodeReplace",
      changeType: "ERROR",
      message: "JVM contains obsolete methods",
    });
    expect(notes.at(-1)).toMatchObject({
      level: "warning",
      title: "Classes reloaded",
      body: expect.stringContaining("bottom frame cannot be reset"),
      actions: [],
    });
  });

  it("does not let the obsolete-method event replace the response's real failure", async () => {
    ipc.debugRedefineClasses.mockImplementationOnce(async () => {
      onHotCodeReplace(1 as DebugSessionId, {
        kind: "hotCodeReplace",
        changeType: "ERROR",
        message: "JVM contains obsolete methods",
      });
      return ipc.ok({ changedClasses: [], errorMessage: "Failed to redefine classes: add method not implemented" });
    });
    await reloadChangedClasses(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ level: "error", title: "Hot Swap failed" });
  });

  it("translates the reload count with the sentence", async () => {
    await setLocale("zh");
    try {
      expect(hotSwapMessage(3, []).title).toBe("已重新加载 3 个类");
    } finally {
      _resetI18nForTests();
    }
  });

  it("offers a reload when java-debug reports a finished build", () => {
    // Past the quiet period after the reloads above (their own builds raise no prompt).
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    onHotCodeReplace(1 as DebugSessionId, { kind: "hotCodeReplace", changeType: "BUILD_COMPLETE", message: "" });
    expect(notes.at(-1)).toMatchObject({ title: "Classes changed" });
    expect(notes.at(-1)!.actions).toHaveLength(1);
    onHotCodeReplace(1 as DebugSessionId, { kind: "hotCodeReplace", changeType: "ERROR", message: "schema change" });
    expect(notes.at(-1)).toMatchObject({ level: "error", body: "schema change" });
    const before = notes.length;
    onHotCodeReplace(99 as DebugSessionId, { kind: "hotCodeReplace", changeType: "ERROR", message: "not ours" });
    expect(notes.length).toBe(before);
  });

  it("asks or auto-reloads after Recompile or Java build according to debugger.hotSwapAfterCompile", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 240_000);
    const off = installBuildHotSwap();
    try {
      // Never policy stays silent on both user builds and JDT BUILD_COMPLETE events.
      useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "never" } } as never });
      notifyBuildCompleted({ kind: "compileFile", file: "/p/app/src/Main.java", system: "javac", userInitiated: true });
      onHotCodeReplace(1 as DebugSessionId, { kind: "hotCodeReplace", changeType: "BUILD_COMPLETE", message: "" });
      expect(notes).toEqual([]);
      expect(ipc.debugRedefineClasses).not.toHaveBeenCalled();

      // Ask policy prompts with the recompiled filename and allows redefineClasses even if JDT sees a sibling error.
      useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "ask" } } as never });
      notifyBuildCompleted({ kind: "compileFile", file: "/p/app/src/Main.java", system: "maven", userInitiated: true });
      expect(notes.at(-1)).toMatchObject({
        level: "info",
        title: "Classes changed",
        body: "Reload 'Main.java' into the running debug session?",
      });
      ipc.javaBuildWorkspace.mockImplementationOnce(() => ipc.ok("withErrors"));
      notes.at(-1)!.actions![0]!.run();
      await vi.waitFor(() => expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, null, null));
      expect(notes.at(-1)).toMatchObject({ level: "info", title: "2 classes reloaded" });

      // Non-user-initiated or non-Java builds do not prompt.
      const before = notes.length;
      onJavaBuildCompleted({ kind: "build", file: null, system: "maven", userInitiated: false });
      onJavaBuildCompleted({ kind: "build", file: null, system: "cargo", userInitiated: true });
      expect(notes.length).toBe(before);

      // Always policy reloads immediately without a confirmation prompt.
      useProject.setState({ settings: { debugger: { hotSwapAfterCompile: "always" } } as never });
      ipc.javaBuildWorkspace.mockClear();
      ipc.debugRedefineClasses.mockClear();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 360_000);
      notifyBuildCompleted({ kind: "build", file: null, system: "gradle", userInitiated: true });
      await vi.waitFor(() => expect(ipc.debugRedefineClasses).toHaveBeenCalledWith(1, null, null));
      expect(notes.at(-1)).toMatchObject({ level: "info", title: "2 classes reloaded" });
    } finally {
      off();
    }
  });
});
