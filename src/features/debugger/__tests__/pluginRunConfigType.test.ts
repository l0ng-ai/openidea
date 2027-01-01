import { beforeEach, expect, it, vi } from "vitest";
import { executeAction, registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import {
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type ToolWindowService,
} from "@/workbench/contributions";
import type { RunConfig } from "@/platform/ipc";
import { registerDebugActions } from "../actions";
import { resetSessions, useDebug } from "../state";

const ipc = vi.hoisted(() => ({
  pluginPrepareDebugRun: vi.fn(),
  debugStart: vi.fn(async () => ({ status: "ok" as const, data: 77 })),
  debugStop: vi.fn(async () => ({ status: "ok" as const, data: null })),
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const customConfig: RunConfig = {
  id: "user:tomcat-1",
  name: "Custom Python",
  kind: "plugin:acme.custom:runner",
  command: "python3",
  args: ["app.py"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: "debugpy",
};

beforeEach(() => {
  resetSessions();
  useDebugRunSessions.setState({ sessions: [] });
  useProject.setState({ project: { root: "/p" } as never });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn() } as unknown as ToolWindowService);
  vi.clearAllMocks();
});

it("routes plugin:<plugin>:<type> configs through pluginPrepareDebugRun and retains the original config", async () => {
  ipc.pluginPrepareDebugRun.mockResolvedValueOnce({
    status: "ok",
    data: { ...customConfig, command: "/approved/python3" },
  });
  const dispose = registerDebugActions();
  try {
    await executeAction("debug.startConfig", customConfig);
    expect(ipc.pluginPrepareDebugRun).toHaveBeenCalledWith(customConfig);
    expect(ipc.debugStart).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: "debugpy",
        extraJson: expect.stringContaining('"/approved/python3"'),
      }),
    );
    const launch = vi.mocked(ipc.debugStart).mock.calls[0] as unknown as [{ extraJson: string }];
    expect(JSON.parse(launch[0].extraJson).__openideaPluginRun).toEqual({
      config: customConfig,
      program: "/approved/python3",
    });
    expect(useDebug.getState().sessions[77]?.runConfig).toEqual(customConfig);
  } finally {
    dispose();
  }
});

it("does not start debugging when pluginPrepareDebugRun rejects due to missing grant", async () => {
  ipc.pluginPrepareDebugRun.mockResolvedValueOnce({
    status: "error",
    error: { kind: "permissionDenied", message: "process:custom-tool was not granted" },
  });
  const dispose = registerDebugActions();
  try {
    await executeAction("debug.startConfig", customConfig);
    expect(ipc.pluginPrepareDebugRun).toHaveBeenCalledWith(customConfig);
    expect(ipc.debugStart).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

const nativeConfig: RunConfig = {
  ...customConfig,
  id: "plugin:imydev.c3:app",
  kind: "plugin",
  name: "C3 app",
  command: "c3c",
  args: ["run", "app"],
  debugAdapter: "codelldb",
};
const builtConfig: RunConfig = {
  ...nativeConfig,
  command: "/p/build/app",
  args: [],
  params: { "plugin.launchBuilt": JSON.stringify({ program: "c3c", args: ["build", "app"] }) },
};

it("builds before launching the native debugger, keeping the original Run command", async () => {
  ipc.pluginPrepareDebugRun.mockResolvedValueOnce({ status: "ok", data: builtConfig });
  const build = vi.fn(async ({ arg }: { arg?: unknown }) => {
    expect(ipc.debugStart).not.toHaveBeenCalled();
    (arg as { onBuilt: (id: number) => void }).onBuilt(42);
  });
  const disposeBuild = registerActions([
    {
      id: "run.pluginBuildBeforeDebug",
      title: "Build",
      category: "Run",
      run: build,
    },
  ]);
  const disposeDebug = registerDebugActions();
  try {
    await executeAction("debug.startConfig", nativeConfig);
    expect(build).toHaveBeenCalledOnce();
    expect(ipc.debugStart).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: "codelldb",
        program: "/p/build/app",
        args: [],
        extraJson: expect.stringContaining('"buildRun":42'),
      }),
    );
    expect(useDebug.getState().sessions[77]?.runConfig).toEqual(nativeConfig);
  } finally {
    disposeDebug();
    disposeBuild();
  }
});

it("does not launch native Debug when the build fails", async () => {
  ipc.pluginPrepareDebugRun.mockResolvedValueOnce({ status: "ok", data: builtConfig });
  const disposeBuild = registerActions([
    {
      id: "run.pluginBuildBeforeDebug",
      title: "Build",
      category: "Run",
      run: async () => {
        throw new Error("compiler failed");
      },
    },
  ]);
  const disposeDebug = registerDebugActions();
  try {
    await executeAction("debug.startConfig", nativeConfig);
    expect(ipc.debugStart).not.toHaveBeenCalled();
  } finally {
    disposeDebug();
    disposeBuild();
  }
});
