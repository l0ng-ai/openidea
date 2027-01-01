import { beforeEach, describe, expect, test, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const { startRun, executeAction, buildTask, notify, runDotnetResolve, prepareDotnetTest, sessions } = vi.hoisted(
  () => ({
    startRun: vi.fn(),
    executeAction: vi.fn(),
    buildTask: vi.fn(),
    notify: vi.fn(),
    runDotnetResolve: vi.fn(),
    prepareDotnetTest: vi.fn(),
    sessions: [] as { id: string; runId: number | null; status: string; stopped?: boolean }[],
  }),
);

vi.mock("./store", () => ({
  startRun,
  useRun: { getState: () => ({ sessions }) },
}));
vi.mock("./buildTask", () => ({ buildTask }));
vi.mock("@/platform/actions", () => ({ executeAction }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify }) }));
vi.mock("@/platform/project", () => ({
  useProject: { getState: () => ({ project: { root: "/repo" } }), subscribe: vi.fn() },
}));
vi.mock("@/platform/dotnet", () => ({ prepareDotnetTest }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, runDotnetResolve } };
});

import { debugDotnetTest, dotnetTestHostPid, mtpDebugArgs } from "./dotnetDebug";

const baseConfig = {
  id: "dotnet:Tests/Tests.csproj:test:",
  name: "dotnet test (Tests)",
  kind: "dotnet-test",
  command: "dotnet",
  args: ["test", "Tests/Tests.csproj"],
  cwd: null,
  env: { EXISTING: "1" },
  detected: true,
  isTest: true,
  debugAdapter: "netcoredbg",
  params: { project: "Tests/Tests.csproj", framework: "net10.0" },
} as unknown as RunConfig;

beforeEach(() => {
  startRun.mockReset();
  executeAction.mockReset();
  buildTask.mockReset();
  notify.mockReset();
  runDotnetResolve.mockReset();
  prepareDotnetTest.mockReset();
  sessions.length = 0;
});

describe("dotnetTestHostPid", () => {
  test("parses VSTest and Microsoft.Testing.Platform host pid lines and rejects invalid pids", () => {
    expect(dotnetTestHostPid("Process Id: 17915, Name: dotnet")).toBe(17915);
    expect(dotnetTestHostPid("Process Id: 4321, Name: testhost.exe\r\n")).toBe(4321);
    expect(dotnetTestHostPid("Waiting for debugger to attach... Process Id: 19567, Name: dotnet")).toBe(19567);
    expect(dotnetTestHostPid("\x1b[32mProcess Id: 8888, Name: dotnet\x1b[0m")).toBe(8888);
    expect(dotnetTestHostPid("Process Id: 0, Name: dotnet")).toBeNull();
    expect(
      dotnetTestHostPid("Host debugging is enabled. Please attach debugger to testhost process to continue."),
    ).toBeNull();
    expect(dotnetTestHostPid("Failed to connect to Process Id: 42")).toBeNull();
  });
});

describe("mtpDebugArgs", () => {
  test("prepends --debug, keeps xUnit method filters and drops space- and equals-form MSBuild options", () => {
    expect(
      mtpDebugArgs({
        adapter: "xunit",
        testMethods: JSON.stringify(["Calc.AddTests.Adds"]),
        programArgs: "--no-build --nologo -c=Debug --framework=net10.0 --filter-method=Old.Test --stop-on-fail on",
      }),
    ).toEqual(["--debug", "--stop-on-fail", "on", "--filter-method", "Calc.AddTests.Adds"]);
  });

  test("takes runner arguments after --, deduplicates --debug, and tolerates malformed or empty testMethods", () => {
    expect(
      mtpDebugArgs({
        adapter: "mstest",
        testMethods: JSON.stringify(["Suite.Works"]),
        programArgs: "--verbosity quiet -- --debug --timeout 30s",
      }),
    ).toEqual(["--debug", "--timeout", "30s", "--filter", "FullyQualifiedName=Suite.Works"]);
    expect(mtpDebugArgs({ adapter: "mstest", testMethods: "not-json" })).toEqual(["--debug"]);
    expect(mtpDebugArgs({ adapter: "mstest", testMethods: "[]" })).toEqual(["--debug"]);
  });
});

describe("debugDotnetTest", () => {
  test("sets VSTEST_HOST_DEBUG=1 and DOTNET_CLI_UI_LANGUAGE=en and attaches netcoredbg to each unique pid", async () => {
    runDotnetResolve.mockResolvedValue({ status: "ok", data: baseConfig });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "vstest" },
    }));
    let emitLine: ((line: string) => void) | undefined;
    startRun.mockImplementation(async (_c, _r, _b, options) => {
      emitLine = options.onLine;
      options.onLine("Host debugging is enabled. Please attach debugger to testhost process to continue.");
      options.onLine("Process Id: 17915, Name: dotnet");
      options.onLine("Process Id: 17915, Name: dotnet");
      sessions.push({ id: "sess-1", runId: 42, status: "running" });
      return { id: "sess-1", runId: 42, status: "running" };
    });

    await debugDotnetTest(baseConfig, false);
    emitLine?.("Process Id: 17999, Name: dotnet");

    const [, , , options] = startRun.mock.calls[0]!;
    expect(options.typePrepared).toBe(true);
    expect(options.launch.env).toEqual({
      EXISTING: "1",
      DOTNET_CLI_UI_LANGUAGE: "en",
      VSTEST_HOST_DEBUG: "1",
    });
    expect(executeAction).toHaveBeenCalledTimes(2);
    expect(executeAction).toHaveBeenNthCalledWith(1, "debug.attach", {
      attachable: {
        pid: 17915,
        name: "dotnet test (Tests)",
        commandLine: "",
        kind: "dotnet",
        adapter: "netcoredbg",
        host: null,
        port: null,
      },
      process: 42,
      runConfig: baseConfig,
      show: false,
      retry: expect.any(Function),
    });
    // Retry routes back through run.debugConfig so single-instance and beforeLaunch still apply.
    const retry = executeAction.mock.calls[0]![1].retry as () => void;
    retry();
    expect(executeAction).toHaveBeenLastCalledWith("run.debugConfig", { config: baseConfig, show: false });
  });

  test("ignores buffered and late pids when startRun fails or the run was stopped", async () => {
    runDotnetResolve.mockResolvedValue({ status: "ok", data: baseConfig });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "vstest" },
    }));
    let emitLine: ((line: string) => void) | undefined;
    startRun.mockImplementationOnce(async (_c, _r, _b, options) => {
      options.onLine("Process Id: 11111, Name: dotnet");
      sessions.push({ id: "sess-fail", runId: null, status: "failed" });
      return { id: "sess-fail", runId: null, status: "failed" };
    });
    await debugDotnetTest(baseConfig);
    expect(executeAction).not.toHaveBeenCalled();

    startRun.mockImplementationOnce(async (_c, _r, _b, options) => {
      emitLine = options.onLine;
      sessions.push({ id: "sess-stop", runId: 55, status: "running", stopped: false });
      return { id: "sess-stop", runId: 55, status: "running", stopped: false };
    });
    await debugDotnetTest(baseConfig);
    sessions[1]!.stopped = true;
    emitLine?.("Process Id: 22222, Name: dotnet");
    expect(executeAction).not.toHaveBeenCalled();
  });

  test("builds and launches MTP test assembly with --debug and attaches on Waiting line", async () => {
    const mtpConfig: RunConfig = {
      ...baseConfig,
      params: {
        project: "mtp/Mtp.Tests.csproj",
        frameworks: "net10.0;net9.0",
        testMethods: JSON.stringify(["Mtp.Tests.Add"]),
      },
    };
    runDotnetResolve.mockResolvedValueOnce({ status: "ok", data: mtpConfig }).mockResolvedValueOnce({
      status: "ok",
      data: {
        ...mtpConfig,
        params: { ...mtpConfig.params, framework: "net10.0", targetPath: "/repo/mtp/bin/Debug/net10.0/Mtp.Tests.dll" },
      },
    });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "mtp", adapter: "xunit", trx: "true" },
    }));
    buildTask.mockResolvedValue(null);
    startRun.mockImplementation(async (_c, _r, _b, options) => {
      options.onLine("Waiting for debugger to attach... Process Id: 19567, Name: dotnet");
      sessions.push({ id: "sess-mtp", runId: 99, status: "running" });
      return { id: "sess-mtp", runId: 99, status: "running" };
    });

    await debugDotnetTest(mtpConfig, true);

    expect(buildTask).toHaveBeenCalledWith("build.buildModule", {
      target: "/repo/mtp/Mtp.Tests.csproj",
      activate: false,
      wait: true,
    });
    // Multi-TFM MTP without an explicit framework picks the first TFM for targetPath resolution.
    expect(runDotnetResolve).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ params: expect.objectContaining({ framework: "net10.0" }) }),
      true,
    );
    const [, , , options] = startRun.mock.calls[0]!;
    expect(options.launch.command).toBe("dotnet");
    expect(options.launch.env).toMatchObject({ DOTNET_CLI_UI_LANGUAGE: "en" });
    expect(options.launch.args).toEqual([
      "/repo/mtp/bin/Debug/net10.0/Mtp.Tests.dll",
      "--debug",
      "--filter-method",
      "Mtp.Tests.Add",
    ]);
    expect(options.launch.params.runner).toBe("mtp");
    expect(executeAction).toHaveBeenCalledWith(
      "debug.attach",
      expect.objectContaining({
        attachable: expect.objectContaining({ pid: 19567, kind: "dotnet", adapter: "netcoredbg" }),
        process: 99,
        show: true,
      }),
    );
  });

  test("skips redundant buildTask for MTP when beforeLaunch already builds", async () => {
    const prebuiltConfig: RunConfig = {
      ...baseConfig,
      beforeLaunch: [{ kind: "dotnetBuild", target: "" }],
    };
    runDotnetResolve.mockResolvedValueOnce({ status: "ok", data: prebuiltConfig }).mockResolvedValueOnce({
      status: "ok",
      data: { ...prebuiltConfig, params: { ...prebuiltConfig.params, targetPath: "/repo/Tests/Tests.dll" } },
    });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "mtp" },
    }));
    startRun.mockResolvedValue({ id: "sess-pre", runId: 77, status: "running" });

    await debugDotnetTest(prebuiltConfig);

    expect(buildTask).not.toHaveBeenCalled();
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  test("aborts MTP debug cleanly when the build fails", async () => {
    runDotnetResolve.mockResolvedValue({ status: "ok", data: baseConfig });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "mtp" },
    }));
    buildTask.mockResolvedValue("Build failed");

    await debugDotnetTest(baseConfig);

    expect(startRun).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ group: "run", level: "error", body: "Build failed" }),
    );
  });

  test("notifies when trying to debug an MTP solution instead of a single project", async () => {
    const slnConfig: RunConfig = { ...baseConfig, params: { project: "Calc.slnx" } };
    runDotnetResolve.mockResolvedValue({ status: "ok", data: slnConfig });
    prepareDotnetTest.mockImplementation(async (c: RunConfig) => ({
      ...c,
      params: { ...c.params, runner: "mtp" },
    }));

    await debugDotnetTest(slnConfig);

    expect(buildTask).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ group: "run", level: "error" }));
  });
});
