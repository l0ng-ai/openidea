import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  action: vi.fn(async () => true),
  attach: vi.fn(async (_id: string, _arg?: { onAttachError?: (m: string) => void }) => undefined),
  getAction: vi.fn(() => true),
  notify: vi.fn(),
  startRun: vi.fn(),
  target: vi.fn(),
  waitPort: vi.fn(async () => true),
}));
vi.mock("@/platform/actions", () => ({
  executeAction: mocks.action,
  executeActionOrThrow: mocks.attach,
  getAction: mocks.getAction,
}));
vi.mock("@/platform/ipc", () => ({
  call: async (p: Promise<unknown>) => p,
  commands: { pluginDebugAttachTarget: mocks.target, debugWaitPort: mocks.waitPort },
}));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: mocks.notify }) }));
vi.mock("@/platform/project", async () => {
  const { create } = await import("zustand");
  return { useProject: create(() => ({ project: null as { root?: string } | null })) };
});
vi.mock("./store", async () => {
  const { create } = await import("zustand");
  return { startRun: mocks.startRun, useRun: create(() => ({ sessions: [] as unknown[] })) };
});

import { useProject } from "@/platform/project";
import { useRun } from "./store";
import { attachDebuggerToRun, attachesToChild, debugAttachingToChild } from "./pluginAttach";

const config = {
  id: "plugin:acme.functions:func",
  name: "Functions host",
  kind: "plugin",
  command: "func",
  args: ["start"],
  params: { debugAttach: "dotnet" },
} as unknown as RunConfig;
const worker = { pid: 42, name: "dotnet", commandLine: "dotnet Worker.dll", kind: "dotnet", adapter: "netcoredbg" };

describe("plugin configurations that attach to a child process", () => {
  beforeEach(() => vi.clearAllMocks());

  it("are plugin configurations with an attach kind", () => {
    expect(attachesToChild(config)).toBe(true);
    expect(attachesToChild({ ...config, params: {} })).toBe(false);
    expect(attachesToChild({ ...config, kind: "shell" })).toBe(false);
  });

  it("run, then attach the debugger to the process the run started", async () => {
    mocks.startRun.mockResolvedValue({ id: "s1", runId: 7, status: "running" });
    mocks.target.mockResolvedValue(worker);
    const session = await debugAttachingToChild(config, { show: false, prepared: true });
    expect(session?.runId).toBe(7);
    expect(mocks.startRun).toHaveBeenCalledWith(config, undefined, undefined, { show: false, prepared: true });
    expect(mocks.target).toHaveBeenCalledWith(config.id, 7);
    await vi.waitFor(() =>
      expect(mocks.action).toHaveBeenCalledWith("debug.attach", {
        attachable: worker,
        process: 7,
        runConfig: config,
        show: false,
      }),
    );
  });

  it("leave the run going and say why when no process turns up", async () => {
    mocks.startRun.mockResolvedValue({ id: "s1", runId: 7, status: "running" });
    mocks.target.mockRejectedValue(new Error("no dotnet process started by the run within a minute"));
    await debugAttachingToChild(config);
    await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalled());
    expect(mocks.action).not.toHaveBeenCalled();
    expect(mocks.notify.mock.calls[0]![0].body).toContain("within a minute");
  });

  it("don't wait for a process when the run didn't start", async () => {
    mocks.startRun.mockResolvedValue({ id: "s1", runId: null, status: "failed" });
    await debugAttachingToChild(config);
    expect(mocks.target).not.toHaveBeenCalled();
  });
});

describe("attachDebuggerToRun", () => {
  const session = { id: "s1", runId: 7, status: "running", config } as unknown as import("./store").RunSession;

  beforeEach(() => {
    vi.clearAllMocks();
    useRun.setState({ sessions: [] });
    useProject.setState({ project: { root: "/work" } as never });
  });

  it("attaches java-debug to the run's loopback port with the requested module and timeout", async () => {
    useRun.setState({ sessions: [session] });
    await attachDebuggerToRun({ run: "7", kind: "java", port: 8000, timeoutMs: 45000, module: "src/main" });
    expect(mocks.attach).toHaveBeenCalledWith(
      "debug.attach",
      expect.objectContaining({
        name: "Functions host",
        module: "src/main",
        hostName: "127.0.0.1",
        port: 8000,
        timeout: 45000,
        process: 7,
        runConfig: config,
        show: true,
        keepProcessOnFailure: true,
      }),
    );
    expect(mocks.waitPort).not.toHaveBeenCalled();
  });

  it("falls back to the run's own module and matches by plugin operation id", async () => {
    useRun.setState({
      sessions: [
        {
          id: "s1",
          runId: 7,
          status: "running",
          config: { ...config, module: "app", params: { "plugin.operation": "op-7" } },
        } as never,
      ],
    });
    await attachDebuggerToRun({ run: "op-7", kind: "java", port: 8000 });
    expect(mocks.attach).toHaveBeenCalledWith(
      "debug.attach",
      expect.objectContaining({ module: "app", timeout: undefined }),
    );
  });

  it("waits for a debugpy or Delve port first, and refuses when it never opens", async () => {
    useRun.setState({ sessions: [session] });
    await attachDebuggerToRun({ run: "7", kind: "python", port: 5678, timeoutMs: 10000 });
    expect(mocks.waitPort).toHaveBeenCalledWith(5678, 10000);
    expect(mocks.attach).toHaveBeenCalledWith(
      "debug.attach",
      expect.objectContaining({
        name: "Functions host",
        adapter: "debugpy",
        hostName: "127.0.0.1",
        port: 5678,
        remoteRoot: "/work",
        process: 7,
        runConfig: config,
        show: true,
        keepProcessOnFailure: true,
      }),
    );
    mocks.waitPort.mockResolvedValueOnce(false);
    await expect(attachDebuggerToRun({ run: "7", kind: "go", port: 2345, timeoutMs: 2000 })).rejects.toThrow(
      "Nothing is listening on 127.0.0.1:2345",
    );
    expect(mocks.attach).toHaveBeenCalledTimes(1);
  });

  it("propagates attach errors reported by debug.attach", async () => {
    useRun.setState({ sessions: [session] });
    mocks.attach.mockImplementationOnce(async (_id, arg) => {
      arg?.onAttachError?.("connection refused");
    });
    await expect(attachDebuggerToRun({ run: "7", kind: "java", port: 8000 })).rejects.toThrow("connection refused");
  });

  it("refuses unknown kinds, missing ports and runs that are not active", async () => {
    useRun.setState({ sessions: [{ ...session, status: "finished" }] });
    await expect(attachDebuggerToRun({ run: "7", kind: "dotnet", port: 8000 })).rejects.toThrow("Unknown debugger");
    await expect(attachDebuggerToRun({ run: "7", kind: "java", port: 0 })).rejects.toThrow("Missing debug port");
    await expect(attachDebuggerToRun({ run: "7", kind: "java", port: 8000 })).rejects.toThrow("No active run '7'");
    await expect(attachDebuggerToRun({ run: "9", kind: "java", port: 8000 })).rejects.toThrow("No active run '9'");
    expect(mocks.attach).not.toHaveBeenCalled();
  });
});
