import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  runConfigs: vi.fn(),
  runTemplates: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { loadConfigs, resetRuns, useRun } from "./store";

const cfg = (id: string): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "echo",
  args: [id],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});

beforeEach(() => {
  resetRuns();
  localStorage.clear();
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  ipc.runTemplates.mockResolvedValue({ status: "ok", data: [] });
});

afterEach(() => {
  resetRuns();
  vi.clearAllMocks();
});

it("drops stale out-of-order loadConfigs responses", async () => {
  let resolveFirst!: (v: unknown) => void;
  ipc.runConfigs
    .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
    .mockResolvedValueOnce({ status: "ok", data: [cfg("newer")] });

  const first = loadConfigs();
  const second = loadConfigs();
  await second;
  expect(useRun.getState().configs.map((c) => c.id)).toEqual(["newer"]);

  resolveFirst({ status: "ok", data: [cfg("stale")] });
  await first;
  expect(useRun.getState().configs.map((c) => c.id)).toEqual(["newer"]);
});
