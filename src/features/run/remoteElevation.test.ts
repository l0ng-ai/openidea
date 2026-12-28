import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({ runStart: vi.fn(), runStartElevated: vi.fn() }));
const prompt = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@/workbench/inputDialogs", async (original) => ({
  ...(await original<typeof import("@/workbench/inputDialogs")>()),
  promptInput: prompt,
}));

import { useRemote } from "@/platform/remote";
import { provideNotificationService } from "@/workbench/contributions";
import { resetRuns, startRun, useRun } from "./store";

const config: RunConfig = {
  id: "app",
  name: "app",
  kind: "shell",
  command: "/p/app",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  elevated: true,
};
const remoteOn = (os: string) => useRemote.setState({ session: { os, root: "/p" } as never });
const started = { status: "ok", data: { id: 1, command: "/p/app", pid: 1 } };

beforeEach(() => {
  vi.clearAllMocks();
  provideNotificationService({ notify: vi.fn() });
  ipc.runStart.mockResolvedValue(started);
  ipc.runStartElevated.mockResolvedValue(started);
});
afterEach(() => {
  resetRuns();
  useRemote.setState({ session: null });
});

it("runs with the sudo password on a remote Unix host", async () => {
  remoteOn("linux");
  prompt.mockResolvedValue("pw");
  await startRun(config);
  expect(ipc.runStartElevated.mock.calls[0]![3]).toBe("pw");
  expect(ipc.runStartElevated.mock.calls[0]![4]).toBeNull();
  expect(ipc.runStart).not.toHaveBeenCalled();
});

it("runs nothing when the password prompt is cancelled", async () => {
  remoteOn("linux");
  prompt.mockResolvedValue(null);
  await startRun(config);
  expect(ipc.runStartElevated).not.toHaveBeenCalled();
  expect(ipc.runStart).not.toHaveBeenCalled();
  expect(useRun.getState().sessions[0]!.status).toBe("failed");
});

it("asks for Windows administrator credentials on a remote Windows host", async () => {
  remoteOn("windows");
  prompt.mockResolvedValueOnce("admin").mockResolvedValueOnce("pw");
  await startRun(config);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(prompt.mock.calls[0]![0].secret).toBeFalsy();
  expect(prompt.mock.calls[1]![0].secret).toBe(true);
  expect(ipc.runStartElevated).toHaveBeenCalledOnce();
  expect(ipc.runStartElevated.mock.calls[0]![3]).toBe("pw");
  expect(ipc.runStartElevated.mock.calls[0]![4]).toBe("admin");
  expect(ipc.runStart).not.toHaveBeenCalled();
});

it("runs nothing when the Windows user name prompt is cancelled", async () => {
  remoteOn("windows");
  prompt.mockResolvedValueOnce(null);
  await startRun(config);
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(ipc.runStartElevated).not.toHaveBeenCalled();
  expect(ipc.runStart).not.toHaveBeenCalled();
  expect(useRun.getState().sessions[0]!.status).toBe("failed");
});
