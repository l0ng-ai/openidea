import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  runConfigs: vi.fn(),
  runSaveConfigs: vi.fn(),
  runTemplates: vi.fn(),
  runApplySettings: async (data: RunConfig[]) => ({ status: "ok", data }),
  runWithoutDerived: async (data: RunConfig[]) => ({ status: "ok", data }),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  adoptTemporary,
  deleteConfig,
  loadConfigs,
  markRecent,
  resetRuns,
  saveEditedConfigs,
  togglePinned,
  useRun,
} from "./store";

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

it("applies detection preferences to Unity suggestions without hiding a saved configuration", async () => {
  const saved = { ...cfg("user:editor"), kind: "unity-editor", detected: false };
  ipc.runConfigs.mockResolvedValue({ status: "ok", data: [saved] });
  const project = { root: "/p", trusted: true, unity: true } as never;
  const settings = (run: unknown) => useProject.setState({ project, settings: { run } as never });
  try {
    settings({ autoDetectConfigurations: false });
    await loadConfigs();
    expect(useRun.getState().configs).toEqual([saved]);
    settings({ excludedConfigurationTypes: ["unity-test", "unity-editor"] });
    await loadConfigs();
    expect(useRun.getState().configs.map((c) => c.kind)).toEqual(["unity-editor", "unity-console"]);
    settings({});
    await loadConfigs();
    expect(useRun.getState().configs.some((c) => c.kind === "unity-test")).toBe(true);
  } finally {
    useProject.setState({ settings: null });
  }
});

it("keeps recent and pinned ids available without saving copies of detected commands", async () => {
  const detected = { ...cfg("pytest:billing"), kind: "pytest" };
  ipc.runConfigs.mockResolvedValue({ status: "ok", data: [detected, cfg("check")] });
  await loadConfigs();
  markRecent(detected.id);
  togglePinned("check");
  try {
    await loadConfigs();
    expect(ipc.runConfigs).toHaveBeenLastCalledWith([detected.id, "check"]);
    expect(useRun.getState().temporary).toEqual([]);
  } finally {
    localStorage.clear();
  }
});

it("does not undo a temporary replacement or pin made during discovery", async () => {
  adoptTemporary(cfg("old"));
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>((r) => (resolve = r));
  ipc.runConfigs.mockReturnValueOnce(pending).mockResolvedValue({ status: "ok", data: [cfg("pinned")] });
  const loading = loadConfigs();
  await deleteConfig("old");
  adoptTemporary(cfg("new"));
  togglePinned("pinned");
  resolve({ status: "ok", data: [] });
  await loading;
  expect(useRun.getState().temporary).toEqual(["new"]);
  expect(useRun.getState().configs.map((c) => c.id)).toEqual(["pinned", "new"]);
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

it("keeps a temporary run until saving its edits succeeds", async () => {
  const original = adoptTemporary({ ...cfg("test"), detected: false });
  const edited = { ...original, name: "Edited" };
  ipc.runSaveConfigs.mockRejectedValueOnce(new Error("invalid run.toml"));
  await expect(saveEditedConfigs([edited])).rejects.toThrow("invalid run.toml");
  expect(useRun.getState().temporary).toEqual([original.id]);
  expect(useRun.getState().configs).toEqual([original]);

  ipc.runSaveConfigs.mockResolvedValueOnce({ status: "ok", data: null });
  ipc.runConfigs.mockResolvedValueOnce({ status: "ok", data: [edited] });
  await saveEditedConfigs([edited]);
  expect(useRun.getState().temporary).toEqual([]);
  expect(useRun.getState().configs).toEqual([edited]);
  expect(localStorage.getItem("openidea.run.temporary.v2:/p")).toBeNull();
});
