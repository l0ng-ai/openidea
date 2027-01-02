import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { emitLocalIdeEvent, type IdeEvent, type RemoteEntry, type Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemoteProgress } from "@/platform/remote";
import { ConnectDialog, ConnectHost } from "./ConnectDialog";
import { closeConnectDialog, openConnectDialog, useConnectDialog } from "./model";

const {
  list,
  listFolders,
  irohHosts,
  distros,
  globalSettings,
  openRemote,
  executeAction,
  readDir,
  pickFolder,
  wslResolve,
  setSetting,
} = vi.hoisted(() => ({
  list: vi.fn(),
  listFolders: vi.fn(),
  irohHosts: vi.fn(),
  distros: vi.fn(),
  globalSettings: vi.fn(),
  openRemote: vi.fn(),
  executeAction: vi.fn(),
  readDir: vi.fn(),
  pickFolder: vi.fn(),
  wslResolve: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      remoteBootstrapList: list,
      remoteBootstrapFolders: listFolders,
      irohHosts,
      wslDistros: distros,
      wslResolve,
      settingsGetGlobal: globalSettings,
      settingsSet: setSetting,
      fsReadDir: readDir,
    },
  };
});
const loadHosts = vi.hoisted(() => vi.fn());
vi.mock("@/platform/sshConfigHosts", async (original) => {
  const real = await original<typeof import("@/platform/sshConfigHosts")>();
  return { ...real, loadSshConfigHosts: loadHosts };
});
vi.mock("@/workbench/projectWindow", () => ({ openRemoteProject: openRemote }));
vi.mock("@/platform/dialog", () => ({ open: pickFolder }));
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
  listFolders.mockResolvedValue({ status: "ok", data: null });
  irohHosts.mockResolvedValue([]);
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
  loadHosts.mockResolvedValue([]);
  setSetting.mockResolvedValue({ status: "ok", data: { ssh: { configs: [] } } as unknown as Settings });
  openConnectDialog();
});

afterEach(() => closeConnectDialog());

it("lists local ~/.ssh/config aliases and imports the chosen one when connecting", async () => {
  loadHosts.mockResolvedValue([
    {
      alias: "devbox",
      hostname: "10.0.0.5",
      user: "dev",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519",
      proxyJump: "",
    },
  ]);
  globalSettings.mockResolvedValue({ ssh: { configs: [] } } as Settings);
  openRemote.mockResolvedValue(true);
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Open" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "SSH configuration" }));
  expect(screen.getByRole("option", { name: /devbox/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /devbox/ }));
  expect(screen.getByRole("button", { name: "Browse" })).toBeDisabled();
  expect(setSetting).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
  expect(setSetting).toHaveBeenCalledWith("global", "ssh.configs", expect.stringContaining("devbox"));
  const saved = JSON.parse(setSetting.mock.calls[0]![2] as string) as Array<Record<string, unknown>>;
  expect(saved[0]).toMatchObject({ host: "devbox", auth: "openSsh", user: "", port: null, keyFile: "" });
  await waitFor(() => expect(openRemote).toHaveBeenCalledWith({ kind: "ssh", config: expect.any(String) }, "~"));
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

type Listing = { status: "ok"; data: RemoteEntry[] };
/** Makes the next `remoteBootstrapList` call wait until its returned `finish` is called. */
function pendingList() {
  let finish!: (data: RemoteEntry[]) => void;
  list.mockImplementationOnce(
    () => new Promise<Listing>((resolve) => (finish = (data) => resolve({ status: "ok", data }))),
  );
  return (data: RemoteEntry[]) => act(async () => finish(data));
}

async function browseHome() {
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  list.mockResolvedValueOnce({ status: "ok", data: [entry("/home/dev/api"), entry("/home/dev/web")] });
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  return screen.findByRole("list", { name: "Remote folders" });
}

it("shows the folder being listed instead of the old rows until its listing arrives", async () => {
  const folders = await browseHome();
  const finish = pendingList();
  fireEvent.click(within(folders).getByRole("button", { name: "api" }));
  expect(screen.getByText("Loading /home/dev/api…")).toBeInTheDocument();
  expect(folders).toHaveAttribute("aria-busy", "true");
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev/api");
  expect(within(folders).queryByRole("button", { name: "web" })).toBeNull();
  expect(screen.getByRole("button", { name: "Browse" })).toBeDisabled();
  await finish([entry("/home/dev/api/src")]);
  expect(screen.queryByText(/^Loading /)).toBeNull();
  expect(folders).toHaveAttribute("aria-busy", "false");
  expect(within(folders).getByRole("button", { name: "src" })).toBeInTheDocument();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev/api");
});

it("cancels a listing back to the last one and ignores its late result", async () => {
  const folders = await browseHome();
  const finish = pendingList();
  fireEvent.click(within(folders).getByRole("button", { name: "web" }));
  fireEvent.click(within(screen.getByRole("list", { name: "Remote folders" })).getByRole("button", { name: "Cancel" }));
  expect(useConnectDialog.getState().open).toBe(true);
  expect(screen.queryByText(/^Loading /)).toBeNull();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev");
  expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled();
  expect(
    within(screen.getByRole("list", { name: "Remote folders" }))
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["..", "api", "web"]);
  await finish([entry("/home/dev/web/late")]);
  expect(screen.queryByRole("button", { name: "late" })).toBeNull();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev");

  // A later listing wins even when the cancelled one finishes after it.
  const slow = pendingList();
  fireEvent.click(screen.getByRole("button", { name: "api" }));
  fireEvent.click(within(screen.getByRole("list", { name: "Remote folders" })).getByRole("button", { name: "Cancel" }));
  list.mockResolvedValueOnce({ status: "ok", data: [entry("/home/dev/web/site")] });
  fireEvent.click(screen.getByRole("button", { name: "web" }));
  await screen.findByRole("button", { name: "site" });
  await slow([entry("/home/dev/api/stale")]);
  expect(screen.queryByRole("button", { name: "stale" })).toBeNull();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev/web");
});

it("keeps a path typed during a listing when the listing is cancelled or arrives", async () => {
  const folders = await browseHome();
  pendingList();
  fireEvent.click(within(folders).getByRole("button", { name: "api" }));
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "/srv/app" } });
  fireEvent.click(within(folders).getByRole("button", { name: "Cancel" }));
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/app");

  const finish = pendingList();
  fireEvent.click(within(folders).getByRole("button", { name: "web" }));
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "/srv/site" } });
  await finish([entry("/home/dev/web/public")]);
  expect(within(folders).getByRole("button", { name: "public" })).toBeInTheDocument();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/site");
});

it("moves keyboard focus from a clicked folder to Cancel and back to the new rows", async () => {
  const folders = await browseHome();
  const finish = pendingList();
  const api = within(folders).getByRole("button", { name: "api" });
  api.focus();
  expect(api).toHaveFocus();
  fireEvent.click(api);
  expect(within(folders).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await finish([entry("/home/dev/api/src")]);
  expect(within(folders).getByRole("button", { name: ".." })).toHaveFocus();
});

it("drops a listing of the previous host when the SSH configuration changes", async () => {
  render(<ConnectHost />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled());
  const finish = pendingList();
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  expect(list).toHaveBeenCalledWith("first", "~");
  fireEvent.click(screen.getByRole("button", { name: "SSH configuration" }));
  fireEvent.click(screen.getByRole("option", { name: /Selected host/ }));
  expect(screen.queryByText(/^Loading /)).toBeNull();
  expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("~");
  await finish([entry("/home/dev/first-only")]);
  expect(screen.queryByRole("list", { name: "Remote folders" })).toBeNull();
  expect(screen.queryByRole("button", { name: "first-only" })).toBeNull();
});

it("removes the loading state and shows the error when a folder cannot be listed", async () => {
  const folders = await browseHome();
  list.mockRejectedValueOnce(new Error("Permission denied"));
  fireEvent.click(within(folders).getByRole("button", { name: "api" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Permission denied");
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev");
  expect(within(folders).getByRole("button", { name: "api" })).toBeInTheDocument();
  expect(screen.queryByText(/^Loading /)).toBeNull();
  expect(screen.getByRole("button", { name: "Browse" })).toBeEnabled();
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

it("browses the chosen WSL distribution's share and fills its Linux project path", async () => {
  const installed = ["Ubuntu-24.04", "Debian"];
  distros.mockResolvedValue({ status: "ok", data: installed });
  pickFolder.mockResolvedValue("\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\app");
  wslResolve.mockResolvedValue({ target: { kind: "wsl", distro: installed[0] }, path: "/home/dev/app" });
  openRemote.mockResolvedValue(true);
  render(<ConnectHost />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "WSL" }));
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  await waitFor(() =>
    expect(pickFolder).toHaveBeenCalledWith({ directory: true, defaultPath: "\\\\wsl.localhost\\Ubuntu-24.04" }),
  );
  expect(wslResolve).toHaveBeenCalledWith("\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\app");
  await waitFor(() => expect(screen.getByLabelText("Project directory:")).toHaveValue("/home/dev/app"));
  expect(screen.getByRole("button", { name: "WSL distribution" })).toHaveTextContent(installed[0]!);
  expect(list).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(openRemote).toHaveBeenCalledWith({ kind: "wsl", distro: installed[0] }, "/home/dev/app"));
});

it("selects the distribution of a WSL folder browsed in another distribution", async () => {
  const installed = ["Ubuntu-24.04", "Debian"];
  distros.mockResolvedValue({ status: "ok", data: installed });
  pickFolder.mockResolvedValue("\\\\wsl.localhost\\Debian\\srv\\app");
  wslResolve.mockResolvedValue({ target: { kind: "wsl", distro: "Debian" }, path: "/srv/app" });
  render(<ConnectHost />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "WSL" }));
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  await waitFor(() => expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/app"));
  expect(screen.getByRole("button", { name: "WSL distribution" })).toHaveTextContent("Debian");
});

it("keeps the typed path and shows an error when the browsed folder is outside WSL", async () => {
  distros.mockResolvedValue({ status: "ok", data: ["Ubuntu-24.04"] });
  pickFolder.mockResolvedValue("C:\\work");
  wslResolve.mockResolvedValue(null);
  render(<ConnectHost />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "WSL" }));
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "/srv/typed" } });
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Choose a folder inside a WSL distribution.");
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/typed");
  expect(screen.getByRole("button", { name: "WSL distribution" })).toHaveTextContent("Ubuntu-24.04");
});

it("keeps the typed path when the WSL folder picker is cancelled or cannot open the share", async () => {
  distros.mockResolvedValue({ status: "ok", data: ["Ubuntu-24.04"] });
  pickFolder.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("The network path was not found"));
  render(<ConnectHost />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect through" }));
  fireEvent.click(screen.getByRole("option", { name: "WSL" }));
  fireEvent.change(screen.getByLabelText("Project directory:"), { target: { value: "/srv/typed" } });
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/typed");
  fireEvent.click(screen.getByRole("button", { name: "Browse" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The network path was not found");
  expect(screen.getByLabelText("Project directory:")).toHaveValue("/srv/typed");
  expect(wslResolve).not.toHaveBeenCalled();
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

describe("completing the project directory", () => {
  const field = () => screen.getByLabelText("Project directory:");
  const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
  const press = (key: string) => fireEvent.keyDown(field(), { key });
  const names = () => screen.queryAllByRole("option").map((row) => row.textContent);
  const status = () => screen.getByRole("status").textContent;
  const asked = () => listFolders.mock.calls.map(([target, directory]) => [Object.values(target).at(-1), directory]);
  const folders = (names: string[], complete = true) => ({ status: "ok", data: { names, complete } });
  const failure = (kind: string, message: string) => ({ status: "error", error: { kind, message, data: null } });
  /** Lets the pause after typing pass, and what was asked then answer. */
  const pause = (ms = 150) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(async () => {
    vi.useFakeTimers();
    // The list is virtualised: jsdom lays nothing out.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(220);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
    listFolders.mockResolvedValue(folders(["demo", "design", "Dev", "web", ".config"]));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const show = async () => {
    render(<ConnectHost />);
    await pause();
  };

  it("lists a directory once and narrows it to what is typed", async () => {
    await show();
    type("/home/robin/");
    await pause();
    expect(names()).toEqual(["demo", "design", "Dev", "web"]);
    type("/home/robin/.");
    expect(names()).toEqual([".config"]);
    type("/home/robin/d");
    type("/home/robin/de");
    await pause();
    expect(names()).toEqual(["demo", "design", "Dev"]);
    expect(status()).toBe("Matching directories: 3");
    type("/home/robin/dex");
    expect(names()).toEqual([]);
    expect(status()).toBe("No matching directories");
    expect(asked()).toEqual([["first", "/home/robin/"]]);
    // What Browse lists and shows is left as it was.
    expect(list).not.toHaveBeenCalled();
  });

  it("completes with the arrows and Tab or Enter, or a click, and goes on in that directory", async () => {
    await show();
    type("~/de");
    await pause();
    press("ArrowDown");
    press("ArrowDown");
    const row = screen.getByRole("option", { name: "design" });
    expect(field()).toHaveAttribute("aria-activedescendant", row.id);
    expect(field()).toHaveAttribute("aria-expanded", "true");
    press("Enter");
    expect(field()).toHaveValue("~/design/");
    expect(openRemote).not.toHaveBeenCalled();
    await pause();
    expect(asked()).toEqual([
      ["first", "~/"],
      ["first", "~/design/"],
    ]);
    type("~/design/w");
    press("Tab");
    expect(field()).toHaveValue("~/design/web/");
    await pause();
    fireEvent.click(screen.getByRole("option", { name: "demo" }));
    expect(field()).toHaveValue("~/design/web/demo/");
    await pause();
    // Nothing typed and no row chosen: Tab moves on as in any field.
    expect(press("Tab")).toBe(true);
    expect(field()).toHaveValue("~/design/web/demo/");
  });

  it("closes the list with Escape first, and Enter opens the path as typed", async () => {
    openRemote.mockResolvedValue(true);
    await show();
    type("/srv/de");
    await pause();
    press("Escape");
    expect(names()).toEqual([]);
    expect(useConnectDialog.getState().open).toBe(true);
    press("ArrowDown");
    await pause();
    expect(names()).toEqual(["demo", "design", "Dev"]);
    type("/srv/dev/");
    await pause();
    // The form takes this Enter.
    expect(press("Enter")).toBe(true);
    expect(names()).toEqual([]);
    fireEvent.submit(field().closest("form")!);
    await pause();
    expect(openRemote).toHaveBeenCalledWith({ kind: "ssh", config: "first" }, "/srv/dev");
  });

  it("asks nothing without a host, and shows nothing until it is connected", async () => {
    listFolders.mockResolvedValue({ status: "ok", data: null });
    await show();
    type("/srv/");
    await pause(1000);
    expect(names()).toEqual([]);
    expect(status()).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    // A path that Browse fills in opens no list.
    listFolders.mockClear();
    list.mockResolvedValueOnce({ status: "ok", data: [entry("/srv/app")] });
    fireEvent.blur(field());
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await pause(1000);
    expect(listFolders).not.toHaveBeenCalled();
  });

  it("shows only the answer for the directory in the field, whatever order they come in", async () => {
    const answers = new Map<string, (names: string[]) => void>();
    listFolders.mockImplementation(
      (_target, directory: string) =>
        new Promise((resolve) => answers.set(directory, (names) => resolve(folders(names)))),
    );
    await show();
    type("/a/");
    await pause();
    type("/a/b/");
    await pause();
    await act(async () => answers.get("/a/b/")!(["new"]));
    expect(names()).toEqual(["new"]);
    await act(async () => answers.get("/a/")!(["old"]));
    expect(names()).toEqual(["new"]);

    // Back in the first directory, now on another host.
    type("/a/");
    await pause();
    const late = answers.get("/a/")!;
    globalSettings.mockResolvedValue({ ssh: { configs: [{ id: "other", name: "Other", host: "other.example" }] } });
    act(() => emitLocalIdeEvent({ type: "settingsChanged", key: "ssh.configs" } as IdeEvent));
    await pause();
    await pause();
    expect(asked().at(-1)).toEqual(["other", "/a/"]);
    await act(async () => late(["first-host"]));
    expect(names()).toEqual([]);
    act(() => closeConnectDialog());
    await act(async () => answers.get("/a/")!(["closed"]));
    expect(names()).toEqual([]);
  });

  it("says that it is loading when the host takes a moment", async () => {
    listFolders.mockReturnValueOnce(new Promise(() => {}));
    await show();
    type("/slow/");
    await pause(300);
    expect(status()).toBe("");
    await pause(200);
    expect(status()).toBe("Loading /slow/…");
  });

  it.each([
    ["notFound", "/hoem/: No such file", "No such directory: /hoem/"],
    ["permissionDenied", "/hoem/: denied", "No permission to read /hoem/"],
    ["timedOut", "/hoem/: Timeout", "The host did not answer in time"],
    ["io", "SSH studio: channel closed", "SSH studio: channel closed"],
  ])("says why a directory can't be listed (%s) without stopping the typing", async (kind, message, shown) => {
    listFolders.mockResolvedValueOnce(failure(kind, message));
    await show();
    type("/hoem/x");
    await pause();
    expect(status()).toBe(shown);
    expect(screen.getByRole("button", { name: "Open" })).toBeEnabled();
    type("/home/");
    await pause();
    expect(names()).toHaveLength(4);
  });

  it("completes home and parent paths with Tab and the mouse", async () => {
    await show();
    expect(listFolders).not.toHaveBeenCalled();
    const listings: Record<string, string[]> = { "~/": ["api", "apps"], "~/../shared/": ["cache", "config"] };
    listFolders.mockImplementation(async (_target, directory: string) => folders(listings[directory] ?? []));
    type("~/a");
    await pause();
    press("Tab");
    expect(field()).toHaveValue("~/api/");
    type("../shared/c");
    await pause();
    const config = screen.getByRole("option", { name: "config" });
    // The field keeps the focus: losing it would close the list before the click.
    expect(fireEvent.mouseDown(config)).toBe(false);
    fireEvent.click(config);
    expect(field()).toHaveValue("~/../shared/config/");
  });

  it("completes directories of a paired P2P host", async () => {
    irohHosts.mockResolvedValue([{ id: "peer-1", name: "Build box", pairedAt: 1, sshConfig: null }]);
    listFolders.mockResolvedValue(folders(["cache", "code"]));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Connect through" }));
    fireEvent.click(screen.getByRole("option", { name: "P2P (iroh)" }));
    type("/srv/c");
    await pause();
    expect(names()).toEqual(["cache", "code"]);
    expect(asked()).toEqual([["peer-1", "/srv/"]]);
  });

  it("clears the last failure when the path is changed", async () => {
    await show();
    list.mockRejectedValueOnce(new Error("Connection refused"));
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await pause();
    expect(screen.getByRole("alert")).toHaveTextContent("Connection refused");
    type("/srv");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes a name as it is typed before one that differs in case", async () => {
    listFolders.mockResolvedValue(folders(["App", "app", "app-old", "APPS", "dev", "Dev"]));
    await show();
    type("/srv/app");
    await pause();
    expect(names()).toEqual(["app", "app-old", "App", "APPS"]);
    press("Tab");
    expect(field()).toHaveValue("/srv/app/");
    type("/srv/Dev");
    await pause();
    press("Tab");
    expect(field()).toHaveValue("/srv/Dev/");
  });

  it("keeps the chosen directory when the list changes under it, or none", async () => {
    await show();
    const choose = async (before: string[], after: string[]) => {
      listFolders.mockResolvedValueOnce(folders(before));
      type("/srv/");
      await pause();
      press("Escape");
      listFolders.mockResolvedValueOnce(folders(after));
      press("ArrowDown");
      press("ArrowDown");
      await pause();
      return document.getElementById(field().getAttribute("aria-activedescendant") ?? "")?.textContent;
    };
    expect(await choose(["app", "web"], ["aaa", "app", "web"])).toBe("app");
    press("Enter");
    expect(field()).toHaveValue("/srv/app/");
    type("/other/");
    expect(await choose(["app", "web"], ["aaa", "web"])).toBeUndefined();
    expect(press("Enter")).toBe(true);
    expect(field()).toHaveValue("/srv/");
  });

  it.each([
    ["not connected yet", { status: "ok", data: null }],
    ["no answer", failure("timedOut", "/srv/: Timeout")],
    ["half an answer", folders([], false)],
  ])("asks again on the next key after %s, and not after a full answer", async (_name, unknown) => {
    listFolders.mockResolvedValueOnce(unknown);
    await show();
    type("/srv/");
    await pause();
    expect(names()).toEqual([]);
    expect(status()).not.toBe("No matching directories");
    type("/srv/d");
    await pause();
    expect(names()).toEqual(["demo", "design", "Dev"]);
    type("/srv/de");
    await pause();
    expect(asked()).toEqual([
      ["first", "/srv/"],
      ["first", "/srv/"],
    ]);
  });

  it("asks one thing at a time", async () => {
    let answer!: (value: unknown) => void;
    listFolders.mockResolvedValueOnce(failure("timedOut", "/srv/: Timeout"));
    listFolders.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    type("/srv/d");
    await pause();
    for (const text of ["/srv/de", "/srv/dem", "/srv/de"]) type(text);
    await pause(1000);
    type("/srv/d");
    await pause(1000);
    expect(asked()).toHaveLength(2);
    await act(async () => answer(folders(["demo", "dev"])));
    expect(names()).toEqual(["demo", "dev"]);
  });

  it("leaves half an answer in the list while it is used", async () => {
    listFolders.mockResolvedValueOnce(folders(["api", "apps", "web"], false));
    listFolders.mockResolvedValue(failure("timedOut", "~/: Timeout"));
    await show();
    type("~/");
    await pause();
    type("~/a");
    press("ArrowDown");
    await pause(1000);
    expect(names()).toEqual(["api", "apps"]);
    expect(asked()).toHaveLength(1);
    press("Enter");
    expect(field()).toHaveValue("~/api/");
    expect(openRemote).not.toHaveBeenCalled();
  });

  it.each([
    ["no answer", failure("timedOut", "/srv/: Timeout"), ["api", "web"]],
    ["a failure", failure("io", "channel closed"), ["api", "web"]],
    ["a lost connection", { status: "ok", data: null }, ["api", "web"]],
    ["less than before", folders(["web"], false), ["api", "web"]],
    ["other names", folders(["lib"], false), ["api", "web", "lib"]],
    ["a full answer", folders(["web"]), ["web"]],
  ])("keeps the names shown when the list is opened again and brings %s", async (_name, later, shown) => {
    listFolders.mockResolvedValueOnce(folders(["api", "web"]));
    listFolders.mockResolvedValueOnce(later);
    await show();
    type("/srv/");
    await pause();
    press("Escape");
    press("ArrowDown");
    press("ArrowUp");
    await pause(1000);
    expect(asked()).toHaveLength(2);
    expect(names()).toEqual(shown);
    expect(field()).toHaveAttribute("aria-activedescendant", screen.getByRole("option", { name: "web" }).id);
    // Another directory starts empty.
    listFolders.mockResolvedValueOnce(failure("timedOut", "/other/: Timeout"));
    type("/other/");
    await pause();
    expect(names()).toEqual([]);
  });

  it("stays open for a click on the scrollbar or on a message", async () => {
    await show();
    field().focus();
    type("/srv/");
    await pause();
    expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false);
    listFolders.mockResolvedValueOnce(failure("io", "channel closed"));
    type("/other/");
    await pause();
    const message = screen.getAllByText("channel closed").find((e) => !e.matches("[role=status]"))!;
    fireEvent.blur(field(), { relatedTarget: message.closest("[data-popup]") });
    expect(message).toBeInTheDocument();
    fireEvent.blur(field());
    expect(message).not.toBeInTheDocument();
  });

  it("lists nothing for WSL, which would start the distribution", async () => {
    distros.mockResolvedValue({ status: "ok", data: ["Ubuntu"] });
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Connect through" }));
    fireEvent.click(screen.getByRole("option", { name: "WSL" }));
    type("/home/");
    await pause(1000);
    expect(listFolders).not.toHaveBeenCalled();
  });

  it("completes the local folder of a dev container", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Connect through" }));
    fireEvent.click(screen.getByRole("option", { name: "Dev Container" }));
    type("de");
    await pause();
    expect(listFolders).not.toHaveBeenCalled();
    readDir.mockResolvedValue({ status: "ok", data: [] });
    type("C:\\work\\de");
    await pause();
    expect(listFolders).toHaveBeenLastCalledWith(
      { kind: "devContainer", folder: "", config: "" },
      "C:\\work\\",
      expect.any(Number),
    );
    press("Tab");
    expect(field()).toHaveValue("C:\\work\\demo\\");
    await pause();
    expect(readDir).toHaveBeenLastCalledWith("C:/work/demo");
  });
});
