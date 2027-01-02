import { afterEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { registerBuildToolLaunch } from "@/platform/buildModel";
import { commands, type BuildTool, type RunConfig } from "@/platform/ipc";
import { runBeforeLaunch } from "./beforeLaunch";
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

it("builds the project an Unreal Engine configuration opens, and a failed build stops the launch", async () => {
  const run = vi.fn((_arg: unknown) => setContext("build.lastStatus", "failed"));
  const dispose = registerActions([{ id: "build.buildModule", title: "Build Module", run: ({ arg }) => run(arg) }]);
  try {
    const game = { ...config, kind: "unreal", args: ["/p/Game.uproject", "-game"] };
    const ok = await runBeforeLaunch({ ...game, beforeLaunch: [{ kind: "unrealBuild" }] }, [game.id], false);
    expect(run).toHaveBeenCalledWith({ target: "/p/Game.uproject", activate: false, wait: true });
    expect(ok).toBe(false);
  } finally {
    dispose();
  }
});

it("builds the target of an Unreal Engine program, then cooks its content", async () => {
  const run = vi.fn((_id: string, _arg: unknown) => setContext("build.lastStatus", "success"));
  const dispose = registerActions(
    ["build.buildModule", "build.buildArtifacts"].map((id) => ({ id, title: id, run: ({ arg }) => run(id, arg) })),
  );
  try {
    const params = { project: "C:\\p\\Game.uproject", target: "GameServer" };
    const beforeLaunch = ["unrealBuild", "unrealCook"].map((kind) => ({ kind, target: "GameServer" }));
    const server = { ...config, kind: "unreal-program", params, beforeLaunch };
    expect(await runBeforeLaunch(server, [server.id], false)).toBe(true);
    const target = "C:/p/Source/GameServer.Target.cs";
    expect(run.mock.calls).toEqual([
      ["build.buildModule", { target, activate: false, wait: true }],
      ["build.buildArtifacts", { target, title: "Cook Content", activate: false, wait: true }],
    ]);
  } finally {
    dispose();
  }
});
