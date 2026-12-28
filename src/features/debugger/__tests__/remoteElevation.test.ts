import { beforeEach, expect, it, vi } from "vitest";
import type { LaunchConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { startSession, useDebug } from "../state";

const ipc = vi.hoisted(() => ({ debugStart: vi.fn(), debugStartElevated: vi.fn() }));
const prompt = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@/workbench/inputDialogs", async (original) => ({
  ...(await original<typeof import("@/workbench/inputDialogs")>()),
  promptInput: prompt,
}));

const launch: LaunchConfig = {
  name: "app",
  adapter: "delve",
  request: "launch",
  program: "/p/app",
  args: [],
  cwd: "/p",
  env: {},
  extraJson: null,
  elevated: true,
};
const remoteOn = (os: string) => useRemote.setState({ session: { os, root: "/p" } as never });

beforeEach(() => {
  vi.clearAllMocks();
  useDebug.setState({ sessions: {}, active: null, console: {} });
  useProject.setState({ project: { root: "/p" } as never });
  useRemote.setState({ session: null });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn() } as unknown as ToolWindowService);
  ipc.debugStart.mockResolvedValue({ status: "ok", data: 5 });
  ipc.debugStartElevated.mockResolvedValue({ status: "ok", data: 6 });
});

it("starts with the sudo password on a remote Unix host", async () => {
  remoteOn("linux");
  prompt.mockResolvedValue(" pw ");
  await startSession(launch);
  expect(ipc.debugStartElevated).toHaveBeenCalledWith(launch, " pw ", null);
  expect(ipc.debugStart).not.toHaveBeenCalled();
});

it("starts nothing when the password prompt is cancelled", async () => {
  remoteOn("linux");
  prompt.mockResolvedValue(null);
  expect(await startSession(launch)).toBeNull();
  expect(ipc.debugStartElevated).not.toHaveBeenCalled();
  expect(ipc.debugStart).not.toHaveBeenCalled();
});

it("starts with Windows administrator credentials on a remote Windows host", async () => {
  remoteOn("windows");
  prompt.mockResolvedValueOnce("admin").mockResolvedValueOnce(" pw ");
  await startSession(launch);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(ipc.debugStartElevated).toHaveBeenCalledWith(launch, " pw ", "admin");
  expect(ipc.debugStart).not.toHaveBeenCalled();
});

it("starts nothing when the Windows user name prompt is cancelled", async () => {
  remoteOn("windows");
  prompt.mockResolvedValueOnce(null);
  expect(await startSession(launch)).toBeNull();
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(ipc.debugStartElevated).not.toHaveBeenCalled();
  expect(ipc.debugStart).not.toHaveBeenCalled();
});

it("asks for no password on a local host", async () => {
  await startSession(launch);
  expect(prompt).not.toHaveBeenCalled();
  expect(ipc.debugStart).toHaveBeenCalledOnce();
});
