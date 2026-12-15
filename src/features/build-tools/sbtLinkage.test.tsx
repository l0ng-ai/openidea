import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { allActions, executeAction, isActionEnabled, registerAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import type { BuildModel, ProjectInfo, SbtBuild } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { activate } from "./index";
import { SbtView } from "./SbtView";
import { useBuild } from "./store";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  confirm: vi.fn(),
  menu: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  model: vi.fn(),
  configs: vi.fn(),
  notify: vi.fn(),
  show: vi.fn(),
}));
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
      sbtLinkProjects: mocks.link,
      sbtUnlinkProjects: mocks.unlink,
      cancelRequest: () => Promise.resolve(),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: vi.fn() }),
  toolWindowService: () => ({ show: mocks.show }),
}));
vi.mock("@/ui", async (original) => ({
  ...(await original<typeof import("@/ui")>()),
  showContextMenu: mocks.menu,
}));

const build = (dir: string, id: string): SbtBuild => ({
  dir,
  command: "sbt",
  version: "1.10.7",
  projects: [{ id, dir: "", root: true }],
  syncedAt: null,
  stale: false,
});
const empty: BuildModel = { maven: null, gradle: [], sbt: [] };

describe("sbt linkage", () => {
  let dispose: () => void = () => {};
  beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    // activate() re-reads the model; serve it the one build so the window and actions enable.
    mocks.model.mockReset().mockResolvedValue({ ...empty, sbt: [build("b", "b")] });
    mocks.configs.mockReset().mockResolvedValue([]);
    mocks.confirm.mockReset().mockResolvedValue(true);
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    useBuild.setState({ root: "/p", model: { ...empty, sbt: [build("b", "b")] }, syncing: {} });
    setContext("projectOpen", true);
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

  it("links a picked build.sbt from the toolbar and shows the new build", async () => {
    mocks.open.mockResolvedValue(["/p/c/build.sbt"]);
    mocks.link.mockResolvedValue({ ...empty, sbt: [build("b", "b"), build("c", "c")] });
    render(<SbtView />);
    await act(async () => {
      await fireEvent.click(screen.getByRole("button", { name: "Link sbt Projects" }));
    });
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(["/p/c/build.sbt"]));
    await waitFor(() => expect(screen.getByText("c")).toBeTruthy());
  });

  it("offers unlink on the build's root project", () => {
    render(<SbtView />);
    fireEvent.contextMenu(screen.getByText("b"));
    expect(mocks.menu).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([expect.objectContaining({ action: "sbt.unlinkProjects", arg: { buildDir: "b" } })]),
    );
  });

  it("unlinks after confirming and empties the model", async () => {
    mocks.unlink.mockResolvedValue(empty);
    await act(async () => {
      await executeAction("sbt.unlinkProjects", { buildDir: "b" });
    });
    expect(mocks.unlink).toHaveBeenCalledWith(["b"]);
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Files will remain") }),
    );
    expect(useBuild.getState().model?.sbt).toEqual([]);
  });

  it("leaves the link unchanged when unlink is cancelled", async () => {
    mocks.confirm.mockResolvedValue(false);
    await act(async () => {
      await executeAction("sbt.unlinkProjects", { buildDir: "b" });
    });
    expect(mocks.unlink).not.toHaveBeenCalled();
    expect(useBuild.getState().model?.sbt).toHaveLength(1);
  });

  it("does not link while a workspace is open", async () => {
    useProject.setState({ project: { root: "/p", trusted: true, workspace: {} } as unknown as ProjectInfo });
    await act(async () => {
      await executeAction("sbt.linkProjects");
    });
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("opens the sbt settings page from the settings action", async () => {
    expect(isActionEnabled(allActions().find((a) => a.id === "sbt.settings")!)).toBe(true);
    const opened: unknown[] = [];
    const off = registerAction({
      id: "file.settings",
      title: "Settings",
      hidden: true,
      run: ({ arg }) => void opened.push(arg),
    });
    try {
      await act(async () => {
        await executeAction("sbt.settings");
      });
    } finally {
      off();
    }
    expect(opened).toEqual(["build.sbt"]);
  });
});
