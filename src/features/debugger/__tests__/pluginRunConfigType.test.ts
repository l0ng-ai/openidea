import { beforeEach, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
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
