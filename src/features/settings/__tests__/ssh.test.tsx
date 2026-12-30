import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SSH_CONFIG, type SshAuthValid, type SshConfigValid } from "@/platform/remoteSettings";
import type { SshConfigHost } from "@/platform/sshConfigHosts";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import {
  applySettings,
  closeSettings,
  openSettings,
  resetPage,
  stagedValue,
  useSettingsDialog,
} from "../model/staging";
import { SettingsFooter } from "../dialog/SettingsDialog";
import { preloadBuiltinPage } from "../pages/lazyPage";
import { SSH_PAGES } from "../pages/ssh";

const mocks = vi.hoisted(() => ({
  store: vi.fn(),
  test: vi.fn(),
  needsSecret: vi.fn(),
  trust: vi.fn(),
  saved: vi.fn(),
  list: vi.fn(),
  loadHosts: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      sshSetSecret: mocks.store,
      sshTest: mocks.test,
      sshNeedsSecret: mocks.needsSecret,
      sshTrustHost: mocks.trust,
      sshPasswordSaved: mocks.saved,
      remoteList: mocks.list,
    },
  };
});
vi.mock("@/platform/sshConfigHosts", async (original) => {
  const actual = await original<typeof import("@/platform/sshConfigHosts")>();
  return { ...actual, loadSshConfigHosts: mocks.loadHosts };
});

const option = SSH_PAGES[0]!.sections![0]!.options[0]!;
if (option.kind !== "custom") throw new Error("SSH editor missing");
const Editor = option.component;
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();
const SSH_CONTEXT = { pageId: "tools.sshConfigurations", scope: "global" } as const;
let typed: string;

beforeAll(() => preloadBuiltinPage("tools.sshConfigurations"));
beforeEach(() => {
  vi.resetAllMocks();
  typed = crypto.randomUUID();
  mocks.store.mockResolvedValue(undefined);
  mocks.needsSecret.mockResolvedValue({ status: "ok", data: true });
  mocks.test.mockResolvedValue({ status: "ok", data: "Connected" });
  mocks.trust.mockResolvedValue({ status: "ok", data: null });
  mocks.saved.mockResolvedValue(false);
  mocks.loadHosts.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
});

function mount(auth: SshAuthValid = "password", saveSecret = false, startDirectory = "") {
  const config = {
    ...DEFAULT_SSH_CONFIG,
    id: "ssh-test",
    name: "Test host",
    host: "127.0.0.1",
    auth,
    saveSecret,
    startDirectory,
  };
  const settings = validateSettings({ ssh: { configs: [config] } });
  useProject.setState({ settings, project: null });
  openSettings("tools.sshConfigurations");
  return render(
    <PageContext.Provider value={SSH_CONTEXT}>
      <Editor />
    </PageContext.Provider>,
  );
}

describe("SSH configuration import from ~/.ssh/config", () => {
  const host = (alias: string, over: Partial<SshConfigHost> = {}) => ({
    alias,
    hostname: `${alias}.example.com`,
    user: "alice",
    port: 2222,
    identityFile: "~/.ssh/id_ed25519",
    proxyJump: "",
    ...over,
  });

  it("lists hosts, skips already imported ones by default and imports aliases through OpenSSH", async () => {
    mocks.loadHosts.mockResolvedValueOnce([host("prod"), host("127.0.0.1", { hostname: "127.0.0.1", port: null })]);
    mount("openSsh");
    fireEvent.click(screen.getByRole("button", { name: "Import from ~/.ssh/config" }));
    const dialog = await screen.findByRole("dialog", { name: "Import SSH hosts" });
    expect(within(dialog).getByText(/Already imported/)).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: /127\.0\.0\.1/ })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "Import selected" }));
    const configs = stagedValue(useSettingsDialog.getState(), "global", "ssh.configs") as SshConfigValid[];
    expect(configs).toHaveLength(2);
    expect(configs.find((config) => config.name === "prod")).toMatchObject({
      host: "prod",
      port: null,
      user: "",
      auth: "openSsh",
      keyFile: "",
    });
    expect(configs.some((config) => config.id === "ssh-test")).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Import SSH hosts" })).toBeNull();
  });

  it("updates an existing configuration instead of duplicating it", async () => {
    mocks.loadHosts.mockResolvedValueOnce([host("127.0.0.1", { hostname: "changed.example.com", port: 2200 })]);
    mount("openSsh");
    fireEvent.click(screen.getByRole("button", { name: "Import from ~/.ssh/config" }));
    const dialog = await screen.findByRole("dialog", { name: "Import SSH hosts" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /127\.0\.0\.1/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Import selected" }));
    const configs = stagedValue(useSettingsDialog.getState(), "global", "ssh.configs") as SshConfigValid[];
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      id: "ssh-test",
      name: "Test host",
      host: "127.0.0.1",
      port: null,
      user: "",
      auth: "openSsh",
      keyFile: "",
    });
  });

  it("says when ~/.ssh/config could not be read", async () => {
    mocks.loadHosts.mockRejectedValueOnce(new Error("Access is denied"));
    mount("openSsh");
    fireEvent.click(screen.getByRole("button", { name: "Import from ~/.ssh/config" }));
    const dialog = await screen.findByRole("dialog", { name: "Import SSH hosts" });
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't read ~/.ssh/config.");
    expect(alert).toHaveTextContent("Access is denied");
    expect(within(dialog).getByRole("button", { name: "Import selected" })).toBeDisabled();
  });
});

function enterSecret(label = "Password") {
  const input = screen.getByLabelText(label);
  fireEvent.change(input, { target: { value: typed } });
  return input;
}

function expectStored(save: boolean) {
  const args = mocks.store.mock.calls.at(-1);
  expect(args?.[0]).toBe("ssh-test");
  expect(args?.[1] === typed).toBe(true);
  expect(args?.[2]).toBe(save);
}

describe("SSH configuration credentials", () => {
  it.each([
    ["password", "Password", "Save password"],
    ["keyPair", "Passphrase", "Save passphrase"],
  ] as const)("shows the %s secret row before its Save checkbox", (auth, label, saveLabel) => {
    mount(auth);
    const input = screen.getByLabelText(label);
    expect(input).toHaveAttribute("type", "password");
    const previous =
      auth === "keyPair"
        ? screen.getByLabelText("Private key file")
        : screen.getByRole("button", { name: "Authentication type" });
    expect(previous.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      input.compareDocumentPosition(screen.getByRole("checkbox", { name: saveLabel })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByLabelText(auth === "password" ? "Passphrase" : "Password")).toBeNull();
  });

  it("shows no secret or Save rows for OpenSSH", async () => {
    const { container } = mount("openSsh");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connected");
    expect(mocks.test.mock.calls[0]?.[1]).toBeNull();
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.needsSecret).not.toHaveBeenCalled();
  });

  it.each([false, true])("stages a secret-only edit until Apply with save=%s", async (save) => {
    mount("password", save);
    render(<SettingsFooter />);
    const apply = screen.getByRole("button", { name: "Apply" });
    expect(apply).toBeDisabled();
    const input = enterSecret();
    fireEvent.blur(input);
    expect(mocks.store).not.toHaveBeenCalled();
    expect(apply).toBeEnabled();
    expect(useSettingsDialog.getState().staged).toEqual({});
    expect(JSON.stringify(useProject.getState().settings).includes(typed)).toBe(false);
    await act(async () => fireEvent.click(apply));
    expect(mocks.store).toHaveBeenCalledOnce();
    expectStored(save);
    expect(apply).toBeDisabled();
    expect(input).toHaveValue("");
  });

  it.each([false, true])("Cancel discards a typed credential without storing it (new=%s)", async (isNew) => {
    mount();
    if (isNew) fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    render(<SettingsFooter />);
    fireEvent.blur(enterSecret());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.store).not.toHaveBeenCalled();
    expect(useSettingsDialog.getState()).toMatchObject({ open: false, stagedSecrets: {} });
  });

  it("uses the latest Save choice only when applying, including after a test", async () => {
    mount();
    enterSecret();
    fireEvent.click(screen.getByRole("checkbox", { name: "Save password" }));
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connected");
    expect(mocks.test.mock.calls[0]?.[1] === typed).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Save password" }));
    expect(mocks.store).not.toHaveBeenCalled();
    await act(async () => expect(await applySettings()).toBe(true));
    expect(mocks.store).toHaveBeenCalledOnce();
    expectStored(false);
  });

  it("treats an emptied field as no new credential for Apply and Test Connection", async () => {
    mount();
    render(<SettingsFooter />);
    const input = enterSecret();
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connected");
    expect(mocks.test.mock.calls[0]?.[1]).toBeNull();
    await act(async () => expect(await applySettings()).toBe(true));
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("tests the staged passphrase without storing it when the connection fails", async () => {
    const { container } = mount("keyPair", true);
    mocks.test.mockResolvedValue({ status: "error", error: { kind: "io", message: "Connection refused" } });
    enterSecret("Passphrase");
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connection refused");
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.test.mock.calls[0]?.[1] === typed).toBe(true);
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it.each([false, true])(
    "reuses the existing input after a missing or rejected password (typed=%s)",
    async (entered) => {
      const { container } = mount();
      mocks.test.mockResolvedValueOnce({
        status: "error",
        error: { kind: "permissionDenied", message: "SSH authentication failed for me@box:22" },
      });
      if (entered) enterSecret();
      fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
      const retry = await screen.findByRole("button", { name: "Connect" });
      expect(container.querySelectorAll('input[type="password"]')).toHaveLength(1);
      expect(screen.getByLabelText("Password")).toHaveFocus();
      if (!entered) expect(mocks.store).not.toHaveBeenCalled();
      if (!entered) enterSecret();
      fireEvent.click(retry);
      await screen.findByText("Connected");
      expect(mocks.test.mock.calls.at(-1)?.[1] === typed).toBe(true);
      expect(mocks.store).not.toHaveBeenCalled();
    },
  );

  it("keeps the typed password when trusting a host and retrying", async () => {
    mount();
    mocks.test.mockResolvedValueOnce({
      status: "error",
      error: { kind: "protocol", message: "Unknown SSH host key for box:22" },
    });
    enterSecret();
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    fireEvent.click(await screen.findByRole("button", { name: "Trust Host and Retry" }));
    await screen.findByText("Connected");
    expect(mocks.trust).toHaveBeenCalledWith("ssh-test");
    expect(mocks.test.mock.calls.every((args) => args[1] === typed)).toBe(true);
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("shows an existing password placeholder and leaves it untouched when nothing is typed", async () => {
    mocks.needsSecret.mockResolvedValue({ status: "ok", data: false });
    mount("password", true);
    const input = await screen.findByPlaceholderText("Password already stored");
    expect(input).toHaveValue("");
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connected");
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.test.mock.calls[0]?.[1]).toBeNull();
  });

  it("does not interpret an existing key pair as an already stored password", async () => {
    const user = userEvent.setup();
    mocks.needsSecret.mockResolvedValue({ status: "ok", data: false });
    mount("keyPair");
    await user.click(screen.getByRole("button", { name: "Authentication type" }));
    await user.click(await screen.findByRole("option", { name: "Password" }));
    expect(screen.getByLabelText("Password")).not.toHaveAttribute("placeholder", "Password already stored");
    expect(mocks.needsSecret).not.toHaveBeenCalled();
  });

  it("reports an Apply failure and keeps the field for retry", async () => {
    mount();
    render(<SettingsFooter />);
    mocks.store.mockRejectedValueOnce(new Error("Unavailable"));
    const input = enterSecret();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expect(screen.getByText(/Could not save: SSH secret: Unavailable/)).toBeInTheDocument();
    expect((input as HTMLInputElement).value === typed).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expectStored(false);
    expect(mocks.store).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Could not save:/)).toBeNull();
  });

  it("retains typed values when switching configurations, and drops them on deletion or Reset", async () => {
    mount();
    enterSecret();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    const second = screen.getByLabelText("Password");
    expect(second).toHaveValue("");
    fireEvent.change(second, { target: { value: crypto.randomUUID() } });
    fireEvent.mouseDown(screen.getByText("Test host", { exact: true }));
    expect((screen.getByLabelText("Password") as HTMLInputElement).value === typed).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(useSettingsDialog.getState().stagedSecrets["ssh-test"]).toBeUndefined();
    await act(async () => resetPage("tools.sshConfigurations"));
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    act(() => closeSettings());
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("clears the displayed secret on Reset", () => {
    mount();
    const input = enterSecret();
    act(() => resetPage("tools.sshConfigurations"));
    expect(input).toHaveValue("");
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("discards a staged secret on authentication changes", async () => {
    const user = userEvent.setup();
    mount();
    enterSecret();
    await user.click(screen.getByRole("button", { name: "Authentication type" }));
    await user.click(await screen.findByRole("option", { name: "Key pair (OpenSSH or PuTTY)" }));
    expect(screen.getByLabelText("Passphrase")).toHaveValue("");
    expect(useSettingsDialog.getState().stagedSecrets).toEqual({});
    await user.click(screen.getByRole("button", { name: "Authentication type" }));
    await user.click(await screen.findByRole("option", { name: "Password" }));
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(mocks.store).not.toHaveBeenCalled();
  });
});

describe("SSH configuration start directory", () => {
  const dir = (path: string) => ({
    name: path.split("/").at(-1)!,
    path,
    isDir: true,
    isSymlink: false,
    size: 0,
    mtime: null,
  });
  const browse = () => screen.getByRole("button", { name: "Browse" });

  it("fills Start directory with a folder picked on the server", async () => {
    mocks.list.mockResolvedValue({
      status: "ok",
      data: [dir("/srv/app"), { ...dir("/srv/notes.txt"), isDir: false }, dir("/srv/logs")],
    });
    mount("openSsh", false, "/srv");
    fireEvent.click(browse());
    const folders = await screen.findByRole("listbox", { name: "Remote folders" });
    expect(mocks.list).toHaveBeenCalledWith({ kind: "sftp", ssh: "ssh-test" }, "/srv");
    expect([...folders.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(["app", "logs"]);
    fireEvent.click(screen.getByRole("option", { name: "logs" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("listbox", { name: "Remote folders" })).toBeNull();
    expect(screen.getByLabelText("Start directory")).toHaveValue("/srv/logs");
  });

  it("starts browsing in the home directory when the field is empty", async () => {
    mocks.list.mockResolvedValue({ status: "ok", data: [dir("/home/me/src")] });
    mount("openSsh");
    fireEvent.click(browse());
    await screen.findByRole("option", { name: "src" });
    expect(mocks.list).toHaveBeenCalledWith({ kind: "sftp", ssh: "ssh-test" }, "~");
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.getByLabelText("Start directory")).toHaveValue("/home/me");
  });

  it("shows a failed connection and leaves the field unchanged", async () => {
    mocks.list.mockResolvedValue({ status: "error", error: { kind: "io", message: "Connection refused" } });
    mount("openSsh", false, "/srv");
    fireEvent.click(browse());
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection refused");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Start directory")).toHaveValue("/srv");
  });

  it.each([
    ["host", "Host", "10.0.0.2"],
    ["user", "User name", "deploy"],
  ])("waits for Apply after the %s changes", async (_, label, value) => {
    mount("openSsh");
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(browse()).toBeDisabled();
    expect(browse()).toHaveAttribute("data-tooltip", "Apply the changes first.");
    const deps = { backend: false, set: vi.fn(), setSecret: vi.fn(), reload: async () => {} };
    await act(async () => expect(await applySettings(deps)).toBe(true));
    expect(browse()).toBeEnabled();
    expect(browse()).toHaveAttribute("data-tooltip", "Browse…");
  });

  it("waits for Apply after a password is typed or Save password changes", () => {
    mount("password");
    enterSecret();
    expect(browse()).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "" } });
    expect(browse()).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Save password" }));
    expect(browse()).toBeDisabled();
  });

  it.each([false, true])("keeps a password entered while browsing with save=%s", async (save) => {
    mocks.list
      .mockResolvedValueOnce({ status: "error", error: { kind: "permissionDenied", message: "SSH password required" } })
      .mockResolvedValue({ status: "ok", data: [dir("/srv/app")] });
    mount("password", save, "/srv");
    fireEvent.click(browse());
    const chooser = await screen.findByRole("dialog", { name: "Choose Remote Folder" });
    // The field appears once the first listing asks for a password.
    fireEvent.change(await within(chooser).findByLabelText("Password or passphrase"), { target: { value: typed } });
    fireEvent.click(within(chooser).getByRole("button", { name: "Connect" }));
    await within(chooser).findByRole("option", { name: "app" });
    expectStored(save);
  });

  it("stays available while only the name or start directory changes", () => {
    mount("openSsh");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Renamed" } });
    fireEvent.change(screen.getByLabelText("Start directory"), { target: { value: "/opt" } });
    expect(browse()).toBeEnabled();
  });

  it("is unavailable for an unsaved copy and without a host", () => {
    mount("openSsh");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(browse()).toBeDisabled();
    fireEvent.mouseDown(screen.getByText("Test host", { exact: true }));
    expect(browse()).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: " " } });
    expect(browse()).toBeDisabled();
    expect(mocks.list).not.toHaveBeenCalled();
  });
});

describe("SSH configuration proxy", () => {
  const deps = { backend: false, set: vi.fn(), setSecret: vi.fn(), reload: async () => {} };
  const kind = async (name: string) => {
    await userEvent.click(screen.getByRole("button", { name: "Proxy" }));
    await userEvent.click(screen.getByRole("option", { name }));
  };
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const proxy = () => validateSettings(useProject.getState().settings).ssh.configs[0]!.proxy;

  it("shows the fields a proxy needs and applies them without its password", async () => {
    mount("openSsh");
    expect(screen.queryByLabelText("Proxy host")).toBeNull();
    await kind("SOCKS5");
    type("Proxy host", "proxy.test");
    expect(screen.queryByLabelText("Proxy password")).toBeNull();
    type("Proxy login", "me");
    type("Proxy password", typed);

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await screen.findByText("Connected");
    const [config, secret, password] = mocks.test.mock.calls[0]!;
    expect(config.proxy).toEqual({ kind: "socks", host: "proxy.test", port: null, login: "me" });
    expect([secret, password === typed]).toEqual([null, true]);
    expect(mocks.store).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Save proxy password" }));
    await act(async () => expect(await applySettings(deps)).toBe(true));
    expect(proxy()).toEqual({ kind: "socks", host: "proxy.test", port: null, login: "me" });
    expect(mocks.store).toHaveBeenCalledExactlyOnceWith("ssh-proxy:ssh-test", typed, true);
    expect(JSON.stringify(useProject.getState().settings).includes(typed)).toBe(false);
    expect(screen.getByLabelText("Proxy password")).toHaveValue("");
    expect(screen.getByLabelText("Proxy password")).toHaveAttribute("placeholder", "Password already stored");
  });

  it("never stores the proxy password of a removed configuration", async () => {
    mount();
    await kind("HTTP");
    type("Proxy login", "me");
    type("Proxy password", typed);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await act(async () => expect(await applySettings(deps)).toBe(true));
    expect(mocks.store).not.toHaveBeenCalled();
  });
});
