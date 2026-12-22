import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emitLocalIdeEvent, type IdeEvent, type RemoteEntry, type Settings } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { useRemoteProgress } from "@/platform/remote";
import { ConnectDialog, ConnectHost } from "./ConnectDialog";
import { closeConnectDialog, openConnectDialog, useConnectDialog } from "./model";

const {
  list,
  distros,
  globalSettings,
  openRemote,
  executeAction,
  readDir,
  pickFolder,
  termuxSetup,
  trustHost,
  notify,
  copy,
} = vi.hoisted(() => ({
  list: vi.fn(),
  distros: vi.fn(),
  globalSettings: vi.fn(),
  openRemote: vi.fn(),
  executeAction: vi.fn(),
  readDir: vi.fn(),
  pickFolder: vi.fn(),
  termuxSetup: vi.fn(),
  trustHost: vi.fn(),
  notify: vi.fn(),
  copy: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      remoteBootstrapList: list,
      wslDistros: distros,
      settingsGetGlobal: globalSettings,
      fsReadDir: readDir,
      remoteTermuxSetup: termuxSetup,
      sshTrustHost: trustHost,
    },
  };
});
vi.mock("@/workbench/projectWindow", () => ({ openRemoteProject: openRemote }));
vi.mock("@/platform/dialog", () => ({ open: pickFolder }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
vi.mock("@/ui", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/ui")>()), copyText: copy }));
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction,
}));

const entry = (path: string, isDir = true): RemoteEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
  isDir,
  isSymlink: false,
  size: 0,
  mtime: null,
  permissions: "rwxr-xr-x",
});

beforeEach(() => {
  vi.resetAllMocks();
  distros.mockResolvedValue({ status: "ok", data: [] });
  // A remote project's window: its settings are the remote host's, without this machine's SSH configurations.
  useProject.setState({ project: null, opening: false, settings: { ssh: { configs: [] } } as unknown as Settings });
  globalSettings.mockResolvedValue({
    ssh: {
      configs: [
        { id: "first", name: "First host", host: "first.example", user: "dev" },
        { id: "selected", name: "Selected host", host: "selected.example", user: "dev" },
      ],
    },
  } as Settings);
  useRemoteProgress.setState({ progress: null, location: null });
  openConnectDialog();
});

const { os } = usePlatform.getState();
afterEach(() => {
  closeConnectDialog();
  usePlatform.setState({ os });
});

it("browses the selected SSH host, navigates folders and opens one without a current project", async () => {
  let finish!: (result: { status: "ok"; data: RemoteEntry[] }) => void;
  list.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  openRemote.mockResolvedValue(true);
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "SSH configuration" }));
  fireEvent.click(screen.getByRole("option", { name: /Selected host/ }));
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  expect(list).toHaveBeenCalledWith("selected", "~");
  expect(screen.getByRole("button", { name: "Browse" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
  finish({
    status: "ok",
    data: [entry("/home/dev/.cache"), entry("/home/dev/projects"), entry("/home/dev/README.md", false)],
  });
  const folders = await screen.findByRole("list", { name: "Remote folders" });
  expect(
    within(folders)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["..", "projects", ".cache"]);
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev");
  list.mockResolvedValueOnce({ status: "ok", data: [entry("/home/dev/projects/demo")] });
  fireEvent.click(within(folders).getByRole("button", { name: "projects" }));
  await screen.findByRole("button", { name: "demo" });
  expect(list).toHaveBeenLastCalledWith("selected", "/home/dev/projects");
  list.mockResolvedValueOnce({ status: "ok", data: [entry("/home/dev/projects")] });
  fireEvent.click(within(folders).getByRole("button", { name: ".." }));
  await waitFor(() => expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev"));
  expect(list).toHaveBeenLastCalledWith("selected", "/home/dev");
  list.mockResolvedValueOnce({ status: "ok", data: [] });
  fireEvent.click(within(folders).getByRole("button", { name: "projects" }));
  await waitFor(() => expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev/projects"));
  expect(within(folders).getAllByRole("button")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() =>
    expect(openRemote).toHaveBeenCalledWith({ kind: "ssh", config: "selected" }, "/home/dev/projects"),
  );
  expect(useConnectDialog.getState().open).toBe(false);
  expect(useProject.getState().project).toBeNull();
});

it("shows a connection error and lets the welcome window retry Browse", async () => {
  list.mockRejectedValueOnce(new Error("Connection refused"));
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "  /srv/projects  " } });
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection refused");
  expect(list).toHaveBeenCalledWith("first", "/srv/projects");
  expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled();
  list.mockResolvedValueOnce({ status: "ok", data: [] });
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  await screen.findByRole("list", { name: "Remote folders" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(openRemote).not.toHaveBeenCalled();
});

it("offers SSH configuration and disables Browse until one exists, then lists the new one", async () => {
  globalSettings.mockResolvedValue({ ssh: { configs: [] } } as unknown as Settings);
  render(<ConnectHost />);
  await waitFor(() => expect(globalSettings).toHaveBeenCalled());
  expect(screen.getByRole("button", { name: "Browse" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Configure…" }));
  expect(executeAction).toHaveBeenCalledWith("file.settings", "tools.sshConfigurations");
  expect(list).not.toHaveBeenCalled();

  globalSettings.mockResolvedValue({
    ssh: { configs: [{ id: "dev", name: "dev", host: "192.168.1.2", user: "robin" }] },
  } as Settings);
  act(() => emitLocalIdeEvent({ type: "settingsChanged", key: "ssh.configs" } as IdeEvent));
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  expect(screen.getByRole("button", { name: "SSH configuration" })).toHaveTextContent("dev");
});

it("hides the WSL choice when no distribution is installed", async () => {
  render(<ConnectHost />);
  await waitFor(() => expect(distros).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "Connect through" }));
  expect(screen.queryByRole("option", { name: "WSL" })).toBeNull();
  expect(screen.getByRole("option", { name: "Dev Container" })).toBeVisible();
});

it("hands off the selected local dev container configuration from the Welcome window", async () => {
  const connect = vi.fn().mockResolvedValue(true);
  pickFolder.mockResolvedValue("C:\\dev\\app");
  const listings: Record<string, Array<{ name: string; path: string; kind: string }>> = {
    "C:/dev/app": [{ name: ".devcontainer", path: "C:/dev/app/.devcontainer", kind: "dir" }],
    "C:/dev/app/.devcontainer": [
      { name: "devcontainer.json", path: "C:/dev/app/.devcontainer/devcontainer.json", kind: "file" },
      { name: "python", path: "C:/dev/app/.devcontainer/python", kind: "dir" },
    ],
    "C:/dev/app/.devcontainer/python": [
      { name: "devcontainer.json", path: "C:/dev/app/.devcontainer/python/devcontainer.json", kind: "file" },
    ],
  };
  readDir.mockImplementation(async (path: string) => ({ status: "ok", data: listings[path] ?? [] }));

  render(<ConnectDialog standalone onConnect={connect} onClose={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "Dev Container" }));
  expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "/empty" } });
  await screen.findByText("No dev container configuration found in this folder.");
  expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  fireEvent.click(await screen.findByRole("button", { name: "Dev container configuration" }));
  fireEvent.click(screen.getByRole("option", { name: ".devcontainer/python/devcontainer.json" }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() =>
    expect(connect).toHaveBeenCalledWith(
      { kind: "devContainer", folder: "C:/dev/app", config: ".devcontainer/python/devcontainer.json" },
      "C:/dev/app",
    ),
  );
  expect(openRemote).not.toHaveBeenCalled();
});

it("opens a folder of the chosen WSL distribution, without browsing over SFTP", async () => {
  const installed = ["Ubuntu-24.04", "Debian"];
  distros.mockResolvedValue({ status: "ok", data: installed });
  openRemote.mockResolvedValue(true);
  render(<ConnectHost />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "WSL" }));
  expect(screen.queryByRole("button", { name: "Browse" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "WSL distribution" }));
  fireEvent.click(screen.getByRole("option", { name: installed[1] }));
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(openRemote).toHaveBeenCalledWith({ kind: "wsl", distro: installed[1] }, "~"));
  expect(list).not.toHaveBeenCalled();
});

it("in its own window, hands the connection to its project window and shows its failure", async () => {
  const close = vi.fn();
  const connect = vi.fn().mockRejectedValueOnce(new Error("Host key mismatch")).mockResolvedValueOnce(true);
  render(<ConnectDialog standalone onClose={close} onConnect={connect} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Host key mismatch");
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(connect).toHaveBeenLastCalledWith({ kind: "ssh", config: "first" }, "~");
  expect(openRemote).not.toHaveBeenCalled();
});

const failure = (kind: string, message: string, problem?: string) => ({
  status: "error",
  error: { kind, message, ...(problem && { data: { type: "sshConnection", problem } }) },
});

async function browseTermux() {
  usePlatform.setState({ os: "android" });
  globalSettings.mockResolvedValue({
    ssh: { configs: [{ id: "termux", name: "Termux (this device)", host: "127.0.0.1", user: "termux" }] },
  } as Settings);
  termuxSetup.mockResolvedValue({ status: "ok", data: "(set -e)" });
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
}

it.each([
  ["io", "cannot connect to SSH host 127.0.0.1:8022: Connection refused", "refused", true],
  ["permissionDenied", "SSH authentication failed for termux@127.0.0.1:8022", "keyRejected", true],
  ["unavailable", "no openidea-server 1.2.3 for linux-aarch64", undefined, true],
  ["notFound", "/sdcard/missing: no such file", undefined, false],
  ["permissionDenied", "SSH host key of 127.0.0.1:8022 has changed", undefined, false],
])("offers the Termux setup only for failures it fixes (%s: %s)", async (kind, message, problem, offered) => {
  list.mockResolvedValue(failure(kind, message, problem));
  await browseTermux();
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(Boolean(screen.queryByLabelText("Termux setup commands"))).toBe(offered);
});

it("trusts Termux's new host key once and says so", async () => {
  trustHost.mockResolvedValue({ status: "ok", data: null });
  list
    .mockResolvedValueOnce(failure("protocol", "Unknown SSH host key for 127.0.0.1:8022 (SHA256:x)", "unknownHostKey"))
    .mockResolvedValueOnce({ status: "ok", data: [entry("/home/projects")] });
  await browseTermux();
  await screen.findByRole("button", { name: "projects" });
  expect(trustHost).toHaveBeenCalledExactlyOnceWith("termux");
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("SHA256:x") }));
  expect(termuxSetup).not.toHaveBeenCalled();
});

it("says when the setup commands could not be copied", async () => {
  list.mockResolvedValue(failure("io", "Connection refused", "refused"));
  copy.mockResolvedValue(false);
  await browseTermux();
  fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
  expect(await screen.findByText(/Cannot copy/)).toBeVisible();
  copy.mockResolvedValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
  expect(screen.queryByText(/Cannot copy/)).toBeNull();
});
