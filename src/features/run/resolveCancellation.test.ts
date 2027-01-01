import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GradleModel, JavaLaunchInfo, ProjectInfo, RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  javaResolveLaunch: vi.fn(),
  cancelRequest: vi.fn(async () => undefined),
  runStart: vi.fn(),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
  runTomcatHome: vi.fn(),
  runTomcatBuild: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { provideNotificationService, registerRunConfigType } from "@/workbench/contributions";
import { resetRuns, runtime, startRun, stopSession, useRun } from "./store";
import { tomcatType } from "./tomcat";

const config: RunConfig = {
  id: "application:Main",
  name: "Main",
  kind: "application",
  command: "java",
  args: ["-cp", "${classpath}", "Main"],
  cwd: null,
  module: "",
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
};
const info: JavaLaunchInfo = {
  build: "succeeded",
  projectRoot: "/p",
  classPaths: ["/p/target/classes"],
  modulePaths: [],
  outputDirs: [],
  writtenClasses: [],
  pathListSeparator: ":",
  javaHome: null,
  javaExec: "java",
  shortenCommandLine: null,
  errors: [],
  errorCount: 0,
  hints: [],
};
const notify = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  provideNotificationService({ notify });
});
afterEach(() => {
  resetRuns();
  vi.restoreAllMocks();
});

describe("Stop during Java launch resolution", () => {
  it.each(["cancelled", "success"])("cancels the request and ignores a late %s response", async (response) => {
    type Result = Awaited<ReturnType<typeof import("@/platform/ipc").commands.javaResolveLaunch>>;
    let resolve!: (result: Result) => void;
    const pending = new Promise<Result>((done) => {
      resolve = done;
    });
    ipc.javaResolveLaunch.mockReturnValue(pending);
    const launch = startRun(config);
    await vi.waitFor(() => expect(ipc.javaResolveLaunch).toHaveBeenCalledOnce());
    const session = useRun.getState().sessions[0]!;
    expect(session.status).toBe("starting");
    const request = ipc.javaResolveLaunch.mock.calls[0]![3];
    expect(request).toEqual(expect.any(Number));
    await stopSession(session.id);
    expect(ipc.cancelRequest).toHaveBeenCalledExactlyOnceWith(request);
    expect(useRun.getState().sessions[0]?.status).toBe("finished");
    resolve(
      response === "cancelled"
        ? { status: "error", error: { kind: "cancelled", message: "request cancelled" } }
        : { status: "ok", data: info },
    );
    await launch;
    expect(ipc.runStart).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(runtime(session.id)!.console.lines.some((line) => line.kind === "stderr")).toBe(false);
    expect(useRun.getState().sessions[0]).toMatchObject({ stopped: true, status: "finished", runId: null });
    expect(runtime(session.id)!.resolveRequest).toBeUndefined();
  });
});

describe("Stop during a Tomcat artifact build", () => {
  const tomcat: RunConfig = {
    ...config,
    id: "tomcat:web",
    name: "Tomcat 9.0.120",
    kind: "tomcat",
    command: "catalina",
    args: ["run"],
    params: { tomcatHome: "/tomcat", deployment: "artifact", artifact: "project:web", buildArtifact: "true" },
  };
  let disposeType: () => void;
  beforeEach(() => {
    disposeType = registerRunConfigType(tomcatType);
  });
  afterEach(() => disposeType());

  it.each(["cancelled", "success"])("cancels the build and handles a late %s response", async (response) => {
    type Result = Awaited<ReturnType<typeof import("@/platform/ipc").commands.runTomcatBuild>>;
    let resolve!: (result: Result) => void;
    ipc.runTomcatHome.mockResolvedValue({ status: "ok", data: {} });
    ipc.runTomcatBuild.mockReturnValue(
      new Promise<Result>((done) => {
        resolve = done;
      }),
    );
    const launch = startRun(tomcat);
    await vi.waitFor(() => expect(ipc.runTomcatBuild).toHaveBeenCalledOnce());
    const session = useRun.getState().sessions[0]!;
    expect(session.status).toBe("starting");
    const request = ipc.runTomcatBuild.mock.calls[0]![1];
    await stopSession(session.id);
    expect(ipc.cancelRequest).toHaveBeenCalledWith(request);
    expect(useRun.getState().sessions[0]?.status).toBe("finished");
    resolve(
      response === "cancelled"
        ? { status: "error", error: { kind: "cancelled", message: "request cancelled" } }
        : { status: "ok", data: null },
    );
    await launch;
    expect(ipc.runStart).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(useRun.getState().sessions[0]).toMatchObject({ stopped: true, status: "finished", runId: null });
    expect(runtime(session.id)!.resolveRequest).toBeUndefined();
  });
});

describe("Java run host separator", () => {
  it.each([
    { client: "Win32", separator: ":", paths: ["/p/classes", "/lib/a.jar"] },
    { client: "MacIntel", separator: ";", paths: ["C:\\p\\classes", "D:\\lib\\a.jar"] },
    { client: "MacIntel", separator: ":", paths: ["/p/classes", "/lib/a.jar"] },
  ])("uses $separator from the host on $client", async ({ client, separator, paths }) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(client);
    ipc.javaResolveLaunch.mockResolvedValue({
      status: "ok",
      data: { ...info, classPaths: paths, modulePaths: paths, pathListSeparator: separator },
    });
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    await startRun(config);
    expect(ipc.runStart.mock.calls[0]![0].args).toEqual([
      "--module-path",
      paths.join(separator),
      "-cp",
      paths.join(separator),
      "Main",
    ]);
  });
});

describe("an executor's resolved hook", () => {
  const start = (resolved: (launch: RunConfig) => Promise<RunConfig>) =>
    startRun(config, undefined, undefined, { launch: config, resolved });

  it("gets the resolved command and gives the one to start", async () => {
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    const resolved = vi.fn(async (launch: RunConfig) => ({ ...launch, args: ["-javaagent:a.jar", ...launch.args] }));
    await start(resolved);
    expect(resolved.mock.calls[0]![0].args).toEqual(["-cp", "/p/target/classes", "Main"]);
    expect(ipc.runStart.mock.calls[0]![0].args).toEqual(["-javaagent:a.jar", "-cp", "/p/target/classes", "Main"]);
  });

  it("gets the command of a JAR Application, which has nothing to resolve", async () => {
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    const jar = { ...config, kind: "jar-application", args: ["-jar", "app.jar"] };
    const resolved = async (launch: RunConfig) => ({ ...launch, args: ["-javaagent:a.jar", ...launch.args] });
    await startRun(jar, undefined, undefined, { launch: jar, resolved });
    expect(ipc.javaResolveLaunch).not.toHaveBeenCalled();
    expect(ipc.runStart.mock.calls[0]![0].args).toEqual(["-javaagent:a.jar", "-jar", "app.jar"]);
  });

  it("keeps a Gradle module's application out of Gradle", async () => {
    const projects = [{ path: ":", name: "app", dir: "", buildFile: null, tasks: [] }];
    const gradle = { dir: "", projects, command: "/p/gradlew", env: {} } as unknown as GradleModel;
    useProject.setState({ project: { root: "/p" } as ProjectInfo, settings: null });
    useBuildModel.setState({ root: "/p", model: { maven: null, gradle: [gradle] } });
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    await start(async (launch) => launch);
    expect(ipc.runStart.mock.calls[0]![0]).toMatchObject({ kind: "application", command: "java" });
    useProject.setState({ project: null });
    useBuildModel.setState({ root: null, model: null });
  });

  it("stops the launch with its message when it throws", async () => {
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    await start(() => Promise.reject(new Error("no classes")));
    expect(ipc.runStart).not.toHaveBeenCalled();
    expect(useRun.getState().sessions[0]?.status).toBe("failed");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "no classes" }));
  });

  it("gets the working directory with its macros expanded", async () => {
    useProject.setState({ project: { root: "/p" } as ProjectInfo, settings: null });
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    const macro = { ...config, cwd: "$PROJECT_DIR$/work" };
    await startRun(macro, undefined, undefined, { launch: macro, resolved: async (launch) => launch });
    expect(ipc.runStart.mock.calls[0]![0].cwd).toBe("/p/work");
    useProject.setState({ project: null });
  });

  it("keeps its late failure out of a newer run in the tab", async () => {
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    ipc.runStart.mockResolvedValue({ status: "ok", data: 42 });
    let fail!: (error: Error) => void;
    const hook = vi.fn(() => new Promise<RunConfig>((_, reject) => (fail = reject)));
    const launch = start(hook);
    await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce());
    const { id } = useRun.getState().sessions[0]!;
    await stopSession(id);
    await startRun(config, id);
    fail(new Error("timed out"));
    await launch;
    expect(useRun.getState().sessions).toHaveLength(1);
    expect(useRun.getState().sessions[0]?.status).toBe("running");
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not start a run stopped while it is pending", async () => {
    ipc.javaResolveLaunch.mockResolvedValue({ status: "ok", data: info });
    let done!: (launch: RunConfig) => void;
    const hook = vi.fn(() => new Promise<RunConfig>((resolve) => (done = resolve)));
    const launch = start(hook);
    await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce());
    await stopSession(useRun.getState().sessions[0]!.id);
    done(config);
    await launch;
    expect(ipc.runStart).not.toHaveBeenCalled();
    expect(useRun.getState().sessions[0]).toMatchObject({ stopped: true, status: "finished" });
  });
});

describe("Stop during target validation", () => {
  it.each(["cancelled", "success"])("cancels startup and handles a late %s response", async (response) => {
    let resolve!: (value: unknown) => void;
    ipc.runStart.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const launch = startRun({
      ...config,
      kind: "shell",
      command: "composer",
      args: ["install"],
      target: "plugin-target:fixture",
    });
    await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledOnce());
    const session = useRun.getState().sessions[0]!;
    const request = ipc.runStart.mock.calls[0]![2];
    expect(request).toEqual(expect.any(Number));
    await stopSession(session.id);
    expect(ipc.cancelRequest).toHaveBeenCalledExactlyOnceWith(request);
    resolve(
      response === "cancelled"
        ? { status: "error", error: { kind: "cancelled", message: "cancelled" } }
        : { status: "ok", data: { id: 42 } },
    );
    await launch;
    if (response === "success") expect(ipc.runStop).toHaveBeenCalledWith(42);
    expect(useRun.getState().sessions[0]).toMatchObject({ stopped: true, status: "finished", runId: null });
    expect(runtime(session.id)!.resolveRequest).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  });
});
