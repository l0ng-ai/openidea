import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBuildToolLaunch } from "@/platform/buildModel";
import { commands, type BuildTool, type RunConfig } from "@/platform/ipc";
import { runBeforeLaunch } from "./beforeLaunch";
import { buildTask } from "./buildTask";
import { prepareLaunch, setBeforeLaunchRunner, startRun } from "./store";
import { TOMCAT_BUILD_TASK, tomcatType } from "./tomcat";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = null;
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const ipc = await original<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    commands: {
      ...ipc.commands,
      runTomcatHome: vi.fn(async () => ({ status: "ok", data: { version: "Tomcat", libraries: [] } })),
      runTomcatBuild: vi.fn(async () => ({ status: "ok", data: null })),
    },
  };
});
vi.mock("./buildTask", () => ({ buildTask: vi.fn(async () => null) }));

vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  startRun: vi.fn(),
}));

const config: RunConfig = {
  id: "app",
  name: "Application",
  kind: "shell",
  command: "start",
  args: [],
  env: {},
  cwd: null,
  detected: false,
  isTest: false,
  debugAdapter: null,
};

function buildProvider(tool: BuildTool) {
  return vi.fn(() => ({ ...config, id: tool, kind: tool, command: tool, cwd: "web" }));
}

const start = vi.mocked(startRun);
const build = vi.mocked(commands.runTomcatBuild);
afterEach(() => {
  setBeforeLaunchRunner(null);
  start.mockReset();
  build.mockClear();
});

describe("before-launch build tool tasks", () => {
  it.each(["maven", "gradle"] as const)("waits for %s to exit before starting the next task", async (tool) => {
    const provider = buildProvider(tool);
    const dispose = registerBuildToolLaunch(provider);
    try {
      start.mockResolvedValue({ status: "running" } as never);
      const done = runBeforeLaunch(
        {
          ...config,
          beforeLaunch: [
            { kind: tool, target: "clean test", projectDir: "web" },
            { kind: "command", target: "echo next" },
          ],
        },
        [config.id],
        false,
      );
      expect(provider).toHaveBeenCalledWith(tool, "clean test", "web");
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: tool, command: tool, cwd: "web", id: `${tool}:before:app` }),
        undefined,
        undefined,
        expect.objectContaining({ chain: [config.id], show: false }),
      );
      start.mock.calls[0]![3]!.onExit!(0, false);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      expect(start.mock.calls[1]![0].command).toBe("echo next");
      start.mock.calls[1]![3]!.onExit!(0, false);
      await expect(done).resolves.toBe(true);
    } finally {
      dispose();
    }
  });

  it.each(["maven", "gradle"] as const)("aborts the launch after a non-zero exit from %s", async (tool) => {
    const dispose = registerBuildToolLaunch(buildProvider(tool));
    try {
      start.mockResolvedValue({ status: "running" } as never);
      const done = runBeforeLaunch(
        {
          ...config,
          beforeLaunch: [
            { kind: tool, target: "test", projectDir: "web" },
            { kind: "command", target: "echo next" },
          ],
        },
        [config.id],
      );
      start.mock.calls[0]![3]!.onExit!(1, false);
      await expect(done).resolves.toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("aborts when the selected build project is no longer available", async () => {
    const dispose = registerBuildToolLaunch(() => null);
    try {
      await expect(
        runBeforeLaunch({ ...config, beforeLaunch: [{ kind: "maven", target: "verify", projectDir: "removed" }] }, []),
      ).resolves.toBe(false);
      expect(start).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});

describe("builds of configurations started together", () => {
  it("queue instead of failing with 'A build is already running' (#8956)", async () => {
    const task = vi.mocked(buildTask);
    let release!: (value: string | null) => void;
    task.mockReset();
    task.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    task.mockResolvedValue(null);
    const first = runBeforeLaunch({ ...config, id: "a", beforeLaunch: [{ kind: "build" }] }, ["a"], false);
    const second = runBeforeLaunch({ ...config, id: "b", beforeLaunch: [{ kind: "build" }] }, ["b"], false);
    await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(1));
    // The second member waits for the build the first one started.
    expect(task).toHaveBeenCalledTimes(1);
    release(null);
    await first;
    await second;
    expect(task).toHaveBeenCalledTimes(2);
  });
});

describe("Tomcat artifact build", () => {
  it.each([false, true])("runs other tasks before the artifact build, only once (ordered: %s)", async (ordered) => {
    setBeforeLaunchRunner(runBeforeLaunch);
    start.mockResolvedValue({ status: "running" } as never);
    const tomcat: RunConfig = {
      ...config,
      kind: "tomcat",
      params: { deployment: "artifact", artifact: "maven:app/pom.xml", buildArtifact: "true" },
      beforeLaunch: [{ kind: "command", target: "echo prepare" }, ...(ordered ? [{ kind: TOMCAT_BUILD_TASK }] : [])],
    };
    const ready = prepareLaunch(tomcat);
    expect(build).not.toHaveBeenCalled();
    start.mock.calls[0]![3]!.onExit!(0, false);
    await expect(ready).resolves.toBe(true);
    expect(build).toHaveBeenCalledTimes(ordered ? 1 : 0);
    await tomcatType.prepareLaunch!(tomcat);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
