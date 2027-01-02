import { beforeEach, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideProjectTrustPrompt } from "@/platform/projectTrust";
import { useRemote } from "@/platform/remote";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  toolsList: vi.fn(),
  install: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
  ask: vi.fn(),
  configChange: vi.fn(),
  removeContainer: vi.fn(),
  checkRequirements: vi.fn(),
  readDir: vi.fn(),
  tauri: false,
}));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.install,
}));
vi.mock("@/workbench/projectWindow", () => ({ openRemoteProject: mocks.open }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: mocks.notify }) }));
vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm, ask: mocks.ask }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => mocks.tauri,
    commands: {
      ...actual.commands,
      toolsList: mocks.toolsList,
      remoteDevcontainerCheckRequirements: mocks.checkRequirements,
      remoteDevcontainerConfigChange: mocks.configChange,
      remoteDevcontainerRemove: mocks.removeContainer,
      fsReadDir: mocks.readDir,
    },
  };
});

import {
  askDevContainerRebuild,
  installDevContainerNotifications,
  openDevContainer,
  reopenInContainer,
} from "./container";

const project = (root: string, trusted = true) => ({ root, name: "app", trusted }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tauri = false;
  mocks.toolsList.mockResolvedValue({ status: "ok", data: [] });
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

it.each([true, false])("opens only if the Node.js and CLI install completed (%s)", async (installed) => {
  mocks.tauri = true;
  mocks.checkRequirements.mockResolvedValue({ status: "ok", data: { met: true } });
  const missing = { name: "devcontainer", status: "missing", canInstall: true, nodeDownload: { reason: "missing" } };
  mocks.toolsList
    .mockResolvedValueOnce({ status: "ok", data: [missing] })
    .mockResolvedValueOnce({ status: "ok", data: [{ name: "devcontainer-rs", status: "missing" }] })
    .mockResolvedValueOnce({
      status: "ok",
      data: [installed ? { status: "installed", path: "/tools/devcontainer" } : missing],
    });
  await openDevContainer("/Users/me/app", "");
  expect(mocks.install).toHaveBeenCalledWith("tools.install", "devcontainer");
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.open).toHaveBeenCalledTimes(installed ? 1 : 0);
});

it.each(["upgrade", "packageManager"])("opens an installed CLI without reinstalling for %s", async (reason) => {
  mocks.tauri = true;
  mocks.checkRequirements.mockResolvedValue({ status: "ok", data: { met: true } });
  mocks.toolsList.mockResolvedValueOnce({ status: "ok", data: [{ status: "installed", nodeDownload: { reason } }] });
  await openDevContainer("/Users/me/app", "");
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.open).toHaveBeenCalledOnce();
});

it("restores just the missing runtime for an installed CLI", async () => {
  mocks.tauri = true;
  mocks.confirm.mockResolvedValueOnce(true);
  mocks.checkRequirements.mockResolvedValue({ status: "ok", data: { met: true } });
  const cli = { status: "installed", canInstall: true, path: "/tools/devcontainer" };
  mocks.toolsList
    .mockResolvedValueOnce({ status: "ok", data: [{ ...cli, nodeDownload: { reason: "missing" } }] })
    .mockResolvedValueOnce({ status: "ok", data: [{ name: "devcontainer-rs", status: "missing" }] })
    .mockResolvedValueOnce({ status: "ok", data: [cli] });
  await openDevContainer("/Users/me/app", "");
  expect(mocks.install).toHaveBeenCalledExactlyOnceWith("tools.install", "node-runtime");
  expect(mocks.open).toHaveBeenCalledOnce();
});

it.each(["missing", "installed"])("opens with devcontainer-rs when the official CLI (%s) can't run", async (status) => {
  mocks.tauri = true;
  mocks.checkRequirements.mockResolvedValue({ status: "ok", data: { met: true } });
  const official = { name: "devcontainer", status, canInstall: true, nodeDownload: { reason: "missing" } };
  mocks.toolsList
    .mockResolvedValueOnce({ status: "ok", data: [official] })
    .mockResolvedValueOnce({ status: "ok", data: [{ name: "devcontainer-rs", status: "installed" }] });
  await openDevContainer("/Users/me/app", "");
  expect(mocks.toolsList).toHaveBeenLastCalledWith(["devcontainer-rs"]);
  expect(mocks.install).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.open).toHaveBeenCalledOnce();
});

it("opens a trusted container from a window whose own project is restricted", async () => {
  mocks.tauri = true;
  mocks.checkRequirements.mockResolvedValue({ status: "ok", data: { met: true } });
  mocks.toolsList.mockResolvedValue({
    status: "error",
    error: { kind: "unavailable", message: "Project is in Restricted Mode.", data: null },
  });
  await openDevContainer("/Users/me/app", "");
  expect(mocks.open).toHaveBeenCalledOnce();
});

it("requires trust before checking requirements or starting the container", async () => {
  mocks.tauri = true;
  const trust = vi.fn().mockResolvedValue(false);
  const dispose = provideProjectTrustPrompt(trust);
  try {
    await expect(openDevContainer("/unknown", ".devcontainer/special/devcontainer.json")).rejects.toMatchObject({
      kind: "cancelled",
    });
    expect(trust).toHaveBeenCalledWith("/unknown", "local", true);
    expect(mocks.checkRequirements).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("opens the configuration from the editor and ignores unrelated paths", async () => {
  const root = "/Users/me/app";
  const config = ".devcontainer/python/devcontainer.json";
  mocks.readDir.mockResolvedValue({ status: "ok", data: [] });
  await reopenInContainer(`${root}/example/devcontainer.json`);
  expect(mocks.open).not.toHaveBeenCalled();
  await reopenInContainer(`${root}/${config}`);
  expect(mocks.open).toHaveBeenCalledWith({ kind: "devContainer", folder: root, config }, root);
});

it("offers a trusted project once and remembers Don't ask again", async () => {
  const root = "/container-notifications";
  const preference = `openidea.devContainer.ignore:${root}`;
  localStorage.removeItem(preference);
  useProject.setState({ project: project(root, false) });
  mocks.readDir.mockResolvedValue({ status: "ok", data: [{ name: ".devcontainer.json", kind: "file" }] });
  const dispose = installDevContainerNotifications();
  try {
    expect(mocks.readDir).not.toHaveBeenCalled();
    useProject.setState({ project: project(root) });
    await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledTimes(1));
    useProject.setState({ project: null });
    useProject.setState({ project: project(root) });
    expect(mocks.readDir).toHaveBeenCalledTimes(1);
    mocks.notify.mock.calls[0]![0].actions[1].run();
    expect(localStorage.getItem(preference)).toBe("1");
  } finally {
    dispose();
  }
  const restart = installDevContainerNotifications();
  try {
    expect(mocks.readDir).toHaveBeenCalledTimes(1);
  } finally {
    restart();
    localStorage.removeItem(preference);
  }
});

it("reopens the SSH project on its host without consulting local Docker or tools", async () => {
  mocks.tauri = true;
  useProject.setState({ project: project("/srv/app") });
  useRemote.setState({
    session: { target: { kind: "ssh", config: "a" }, root: "/srv/app", host: "a", os: "linux", commands: [] },
  });
  const trust = vi.fn().mockResolvedValue(true);
  const off = provideProjectTrustPrompt(trust);
  try {
    await reopenInContainer();
    expect(trust).toHaveBeenCalledWith("/srv/app", "current", true, expect.any(Function));
    expect(mocks.open).toHaveBeenCalledWith(
      { kind: "sshDevContainer", ssh: "a", folder: "/srv/app", config: "" },
      "/srv/app",
    );
    expect(mocks.toolsList).not.toHaveBeenCalled();
    expect(mocks.checkRequirements).not.toHaveBeenCalled();
    expect(mocks.configChange).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("does nothing with a stale remote session, on another kind of host or without a project", async () => {
  const session = { target: { kind: "ssh", config: "a" }, root: "/srv/app", host: "a", commands: [] } as const;
  useRemote.setState({ session: { ...session, commands: [], os: "linux" } });
  await reopenInContainer();
  useRemote.setState({ session: { ...session, commands: [], root: "/Users/me/app", os: "windows" } });
  await reopenInContainer();
  useRemote.setState({ session: { ...session, commands: [], root: "/Users/me/app", os: "macos" } });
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

it("offers to rebuild a container whose configuration changed (#11349)", async () => {
  mocks.tauri = true;
  const answer = (button: string) => {
    mocks.ask.mockResolvedValueOnce({ button, checked: false });
    return askDevContainerRebuild("/Users/me/app", "");
  };
  mocks.configChange.mockResolvedValue({
    status: "ok",
    data: { container: "3f1c2b9a7d4e", files: [".devcontainer/Dockerfile", "compose.yaml"] },
  });
  mocks.removeContainer.mockResolvedValue({ status: "ok", data: null });

  expect(await answer("cancel")).toBeNull();
  expect(await answer("dismissed")).toBeNull();
  await (await answer("open"))!();
  expect(mocks.removeContainer).not.toHaveBeenCalled();
  expect(mocks.ask).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: expect.stringContaining("• .devcontainer/Dockerfile\n• compose.yaml\n") }),
  );

  const rebuild = await answer("rebuild");
  expect(mocks.removeContainer).not.toHaveBeenCalled();
  await rebuild!();
  expect(mocks.removeContainer).toHaveBeenCalledExactlyOnceWith("/Users/me/app", "", "3f1c2b9a7d4e");
  mocks.removeContainer.mockResolvedValue({ status: "error", error: { kind: "unavailable", message: "in use" } });
  await expect(rebuild!()).rejects.toThrow("in use");
});

it("opens an unchanged container, or one that can't be checked, without asking", async () => {
  mocks.tauri = true;
  mocks.configChange.mockResolvedValueOnce({ status: "ok", data: null });
  expect(await askDevContainerRebuild("/Users/me/app", "")).not.toBeNull();
  mocks.configChange.mockResolvedValueOnce({ status: "error", error: { kind: "unavailable", message: "no Docker" } });
  expect(await askDevContainerRebuild("/Users/me/app", "")).not.toBeNull();
  expect(mocks.ask).not.toHaveBeenCalled();
});

it("opens the selected SSH configuration only while its trusted session is current", async () => {
  useProject.setState({ project: project("/srv/app") });
  useRemote.setState({
    session: { target: { kind: "ssh", config: "a" }, root: "/srv/app", host: "a", os: "linux", commands: [] },
  });
  const trust = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(() => {
      useRemote.setState({ session: null });
      return Promise.resolve(true);
    });
  const off = provideProjectTrustPrompt(trust);
  const config = ".devcontainer/rust/devcontainer.json";
  try {
    await reopenInContainer("/srv/app/" + config);
    expect(mocks.open).not.toHaveBeenCalled();
    await reopenInContainer("/srv/app/" + config);
    expect(mocks.open).toHaveBeenCalledWith(
      { kind: "sshDevContainer", ssh: "a", folder: "/srv/app", config },
      "/srv/app",
    );
    await reopenInContainer("/srv/app/" + config);
    expect(mocks.open).toHaveBeenCalledOnce();
    expect(mocks.readDir).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("uses the same SSH target for the default root file and the File action", async () => {
  useProject.setState({ project: project("/srv/app") });
  useRemote.setState({
    session: {
      target: { kind: "ssh", config: "a" },
      root: "/srv/app",
      host: "a",
      os: "linux",
      commands: ["fs_read_dir"],
    },
  });
  const rootFile = { name: ".devcontainer.json", kind: "file" };
  mocks.readDir.mockResolvedValueOnce({ status: "ok", data: [rootFile] });
  await reopenInContainer("/srv/app/.devcontainer.json");
  expect(mocks.open).toHaveBeenCalledWith(
    { kind: "sshDevContainer", ssh: "a", folder: "/srv/app", config: "" },
    "/srv/app",
  );
  mocks.readDir.mockResolvedValueOnce({
    status: "ok",
    data: [rootFile, { name: ".devcontainer", kind: "dir", path: "/srv/app/.devcontainer" }],
  });
  mocks.readDir.mockResolvedValueOnce({ status: "ok", data: [{ name: "devcontainer.json", kind: "file" }] });
  await reopenInContainer("/srv/app/.devcontainer.json");
  expect(mocks.open).toHaveBeenLastCalledWith(
    { kind: "sshDevContainer", ssh: "a", folder: "/srv/app", config: ".devcontainer.json" },
    "/srv/app",
  );
});
