import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  runConfigs: vi.fn(),
  runTemplates: vi.fn(),
  runList: vi.fn(),
  runAttach: vi.fn(),
  fsScratchesDir: vi.fn(async () => ({ status: "ok", data: "/data/scratches" })),
  fsReadDir: vi.fn(async () => ({ status: "ok", data: [] })),
  vcsWritePatch: vi.fn(async (_path: string, _text: string, _encoding: null) => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => true,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { loadConfigs, resetRuns, useRun } from "./store";

const config: RunConfig = {
  id: "app",
  name: "app",
  kind: "python",
  command: "python",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
};
const info = (id: number) => ({ id, configId: "app", name: "app", pid: id, running: true, pty: false });
const ok = (data: unknown) => ({ status: "ok", data });
const runIds = () => useRun.getState().sessions.map((s) => s.runId);

beforeEach(() => {
  resetRuns(false);
  localStorage.clear();
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  ipc.runTemplates.mockResolvedValue(ok([]));
  ipc.runConfigs.mockResolvedValue(ok([config]));
  ipc.runAttach.mockImplementation((id: number) => Promise.resolve(ok({ info: info(id), config, buffered: [] })));
});

afterEach(() => {
  resetRuns(false);
  vi.clearAllMocks();
});

it("picks up the running processes once per opened project", async () => {
  ipc.runList.mockResolvedValue([info(1)]);
  await loadConfigs();
  await vi.waitFor(() => expect(runIds()).toEqual([1]));

  // Started by this window: its tab doesn't know the id yet when the configurations are read again.
  ipc.runList.mockResolvedValue([info(1), info(2)]);
  await loadConfigs();
  await new Promise((r) => setTimeout(r, 10));
  expect(runIds()).toEqual([1]);
  expect(ipc.runAttach).toHaveBeenCalledTimes(1);

  // Connected again: both are found.
  resetRuns(false);
  await loadConfigs();
  await vi.waitFor(() => expect(runIds()).toEqual([1, 2]));
});

it("tries again when the first list could not be read", async () => {
  ipc.runList.mockRejectedValueOnce(new Error("connection lost")).mockResolvedValue([info(1)]);
  await loadConfigs();
  await new Promise((r) => setTimeout(r, 10));
  expect(runIds()).toEqual([]);
  await loadConfigs();
  await vi.waitFor(() => expect(runIds()).toEqual([1]));
});

it("keeps only a watcher's new cycles in the test history, not those in its earlier output", async () => {
  const watcher = { ...config, kind: "npm", command: "npx", args: ["vitest", "watch"], isTest: true, watch: true };
  const cycle = (count: string) => ({ kind: "stdout", text: ` ✓ a.test.js > adds 1ms\n\n      Tests  ${count}\n` });
  let channel: { onmessage?: (chunk: unknown) => void } = {};
  ipc.runConfigs.mockResolvedValue(ok([watcher]));
  ipc.runList.mockResolvedValue([info(1)]);
  ipc.runAttach.mockImplementation(async (id: number, onOutput: typeof channel) => {
    channel = onOutput;
    return ok({ info: info(id), config: watcher, buffered: [cycle("1 passed (1)"), cycle("2 passed (2)")] });
  });
  await loadConfigs();
  await vi.waitFor(() => expect(runIds()).toEqual([1]));
  await new Promise((r) => setTimeout(r, 200));
  expect(ipc.vcsWritePatch).not.toHaveBeenCalled();

  channel.onmessage!(cycle("3 passed (3)"));
  await vi.waitFor(() => expect(ipc.vcsWritePatch).toHaveBeenCalledOnce());
});
