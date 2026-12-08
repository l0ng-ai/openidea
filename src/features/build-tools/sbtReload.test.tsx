import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { allActions, executeAction, isActionEnabled } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import type { BuildModel, ProjectInfo, SbtBuild } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { useBuild } from "./store";

const mocks = vi.hoisted(() => ({ model: vi.fn(), configs: vi.fn(), sbtSync: vi.fn(), cancel: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      buildModel: mocks.model,
      runConfigs: mocks.configs,
      sbtSync: mocks.sbtSync,
      cancelRequest: mocks.cancel,
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: vi.fn(), expire: vi.fn() }),
}));

const synced: BuildModel = { maven: null, gradle: [], sbt: [] };

const build: SbtBuild = {
  dir: "",
  command: "sbt",
  version: "1.10.7",
  projects: [{ id: "root", dir: "", root: true }],
  syncedAt: null,
  stale: false,
};

describe("sbt reload", () => {
  let dispose: () => void = () => {};
  beforeEach(async () => {
    localStorage.clear();
    setContext("projectOpen", true);
    mocks.sbtSync.mockReset().mockResolvedValue(synced);
    mocks.configs.mockReset().mockResolvedValue([]);
    // activate() re-reads the model; serve it the one sbt build so the action enables.
    mocks.model.mockReset().mockResolvedValue({ maven: null, gradle: [], sbt: [build] });
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    useBuild.setState({ root: "/p", model: { maven: null, gradle: [], sbt: [build] }, syncing: {} });
    dispose = activate();
    await act(async () => {
      await vi.waitFor(() => expect(getContext()["build.sbt"]).toBe(true));
    });
  });
  afterEach(() => {
    dispose();
    setContext("projectOpen", false);
    setContext("build.sbt", false);
    useProject.setState({ project: null });
  });

  it("runs the sbt sync and stores the evaluated model", async () => {
    const reload = allActions().find((a) => a.id === "sbt.reload")!;
    expect(isActionEnabled(reload)).toBe(true);
    await act(async () => {
      await executeAction("sbt.reload");
    });
    expect(mocks.sbtSync).toHaveBeenCalledTimes(1);
    expect(useBuild.getState().model).toBe(synced);
  });

  it("re-reads the model after a failed reload, so Load sbt Changes waits for the next edit", async () => {
    mocks.sbtSync.mockRejectedValue(new Error("build.sbt:106: error: not found: value x"));
    const failed: BuildModel = { maven: null, gradle: [], sbt: [{ ...build, syncedAt: 2, stale: false }] };
    mocks.model.mockResolvedValue(failed);
    useBuild.setState({ model: { maven: null, gradle: [], sbt: [{ ...build, syncedAt: 1, stale: true }] } });
    await act(async () => {
      await executeAction("sbt.reload");
    });
    await vi.waitFor(() => expect(useBuild.getState().model).toBe(failed));
  });

  it("does not run sbt in an untrusted project", async () => {
    useProject.setState({ project: { root: "/p", trusted: false } as ProjectInfo });
    await act(async () => {
      await executeAction("sbt.reload");
    });
    expect(mocks.sbtSync).not.toHaveBeenCalled();
  });
});
