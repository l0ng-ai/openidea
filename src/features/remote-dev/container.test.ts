import { beforeEach, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
  checkRequirements: vi.fn(),
  tauri: false,
}));
vi.mock("@/workbench/projectWindow", () => ({ openRemoteProject: mocks.open }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: mocks.notify }) }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => mocks.tauri,
    commands: {
      ...actual.commands,
      remoteDevcontainerCheckRequirements: mocks.checkRequirements,
    },
  };
});

import { reopenInContainer } from "./container";

const project = (root: string) => ({ root, name: "app", trusted: true }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tauri = false;
  useRemote.setState({ session: null });
  useProject.setState({ project: project("/Users/me/app") });
});

it("opens the local project's dev container", async () => {
  mocks.open.mockResolvedValue(true);
  await reopenInContainer();
  expect(mocks.open).toHaveBeenCalledWith(
    { kind: "devContainer", folder: "/Users/me/app", config: "" },
    "/Users/me/app",
  );
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("does nothing in a remote window or without a project", async () => {
  useRemote.setState({
    session: { target: { kind: "ssh", config: "a" }, root: "/srv/app", host: "a", os: "linux", commands: [] },
  });
  await reopenInContainer();
  useRemote.setState({ session: null });
  useProject.setState({ project: null });
  await reopenInContainer();
  expect(mocks.open).not.toHaveBeenCalled();
});

it("reports why the container could not be opened, but not a cancel", async () => {
  mocks.open.mockRejectedValueOnce(new Error("The Dev Containers CLI is not installed."));
  await reopenInContainer();
  expect(mocks.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "error", body: "The Dev Containers CLI is not installed." }),
  );
  mocks.notify.mockClear();
  mocks.open.mockRejectedValueOnce(new IpcError({ kind: "cancelled", message: "Project opening cancelled" }));
  await reopenInContainer();
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("warns before building when hostRequirements fall short and respects cancellation", async () => {
  mocks.tauri = true;
  mocks.checkRequirements.mockResolvedValue({
    status: "ok",
    data: {
      met: false,
      configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      requirements: { cpus: 8, memoryBytes: 16 * 1024 ** 3, storageBytes: null },
      environment: {
        hostCpus: 12,
        hostMemoryBytes: 32 * 1024 ** 3,
        hostStorageAvailableBytes: 100 * 1024 ** 3,
        dockerCpus: 4,
        dockerMemoryBytes: 8 * 1024 ** 3,
        dockerOs: "Docker Desktop",
      },
      shortfalls: [
        {
          resource: "cpus",
          source: "dockerVm",
          required: "8 CPUs",
          available: "4 CPUs",
          message: "Requires 8 CPUs, but the Docker VM has 4 CPUs (this machine has 12 CPUs).",
        },
      ],
    },
  });

  mocks.confirm.mockResolvedValueOnce(false);
  await reopenInContainer();
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Host Requirements Not Met",
      message: expect.stringContaining("Docker VM has 4 CPUs"),
      ok: "Continue Anyway",
    }),
  );
  expect(mocks.open).not.toHaveBeenCalled();

  mocks.confirm.mockResolvedValueOnce(true);
  mocks.open.mockResolvedValueOnce(true);
  await reopenInContainer();
  expect(mocks.open).toHaveBeenCalledOnce();
});
