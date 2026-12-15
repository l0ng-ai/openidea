import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CameraDenied, scanPairingCode } from "./scan";
import { SshSetup } from "./SshSetup";

const invoke = vi.hoisted(() => vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>());
vi.mock("@/platform/tauriCore", async (original) => ({
  ...(await original<typeof import("@/platform/tauriCore")>()),
  invokeRuntime: invoke,
}));
vi.mock("./scan", async (original) => ({
  ...(await original<typeof import("./scan")>()),
  scanPairingCode: vi.fn(),
}));

const fingerprint = `SHA256:${"A".repeat(43)}`;
const saved = `SHA256:${"B".repeat(43)}`;
const address = { host: "dev.example.net", port: 22, user: "dev" };
const publicKey = "ssh-ed25519 public";
const session = { id: "ssh:route", transport: "ssh", connection: 2 };
const button = (name: string) => screen.getByRole("button", { name });
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

beforeEach(() => {
  invoke.mockReset().mockImplementation(async (cmd) => {
    if (cmd === "phone_ssh_info") return { publicKey, algorithm: "Ed25519" };
    if (cmd === "phone_ssh_probe") return { fingerprint, saved: null, desktop: null };
    if (cmd === "phone_ssh_pair") return session;
    if (cmd === "phone_cancel_connect") return null;
    throw new Error(cmd);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function mount(server = true) {
  const props = { server, onConnected: vi.fn(), onCancel: vi.fn(), onPair: vi.fn() };
  const view = render(<SshSetup {...props} />);
  return { ...props, unmount: view.unmount };
}

async function populate() {
  await screen.findByRole("button", { name: "Share Public Key" });
  fill("Host", address.host);
  fill("User", address.user);
}

it("requires a new fingerprint check after editing and only starts a daemon on explicit confirmation", async () => {
  const { onConnected } = mount();
  await populate();
  fill("Port", "65536");
  expect(button("Verify Host Key")).toBeDisabled();
  fill("Port", "22");
  fireEvent.click(button("Verify Host Key"));
  await screen.findByText(fingerprint);
  expect(invoke).toHaveBeenLastCalledWith("phone_ssh_probe", { address, ticket: null });
  fill("Host", "other.example.net");
  expect(screen.queryByText(fingerprint)).toBeNull();
  expect(screen.queryByRole("button", { name: "Trust and Connect" })).toBeNull();
  fireEvent.click(button("Verify Host Key"));
  await screen.findByText(fingerprint);
  invoke.mockRejectedValueOnce({ kind: "sshNotRunning" });
  fireEvent.click(button("Trust and Connect"));
  await screen.findByText("Start Server and Connect");
  const request = {
    address: { ...address, host: "other.example.net" },
    server: true,
    ticket: null,
    key: "phone",
    fingerprint,
  };
  expect(invoke).toHaveBeenLastCalledWith("phone_ssh_pair", { request: { ...request, start: false } });
  fireEvent.submit(button("Start Server and Connect").closest("form")!);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "phone_ssh_pair")).toHaveLength(1);
  expect(onConnected).not.toHaveBeenCalled();
  fireEvent.click(button("Start Server and Connect"));
  await waitFor(() => expect(onConnected).toHaveBeenCalledExactlyOnceWith(session));
  expect(invoke).toHaveBeenLastCalledWith("phone_ssh_pair", { request: { ...request, start: true } });
});

it.each(["probe", "handshake"])("blocks a changed key detected during the %s", async (phase) => {
  const { onCancel, onConnected } = mount();
  await populate();
  if (phase === "probe") invoke.mockResolvedValueOnce({ saved, fingerprint });
  fireEvent.click(button("Verify Host Key"));
  if (phase === "handshake") {
    await screen.findByText(fingerprint);
    invoke.mockRejectedValueOnce({ kind: "sshHostKeyChanged", message: `Saved: ${saved}\nReceived: ${fingerprint}` });
    fireEvent.click(button("Trust and Connect"));
  }
  expect(await screen.findByRole("alert")).toHaveTextContent("Host key changed");
  expect(screen.getByText(saved)).toBeVisible();
  expect(screen.getByText(fingerprint)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Trust|Start/ })).toBeNull();
  fireEvent.submit(button("Close").closest("form")!);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "phone_ssh_pair")).toHaveLength(phase === "probe" ? 0 : 1);
  expect(onConnected).not.toHaveBeenCalled();
  fireEvent.click(button("Close"));
  expect(onCancel).toHaveBeenCalledOnce();
});

it("shares only the public key, keeps paste after camera denial and binds the desktop to its ticket", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  const { onConnected } = mount(false);
  await populate();
  expect(button("Verify Host Key")).toBeDisabled();
  vi.mocked(scanPairingCode).mockRejectedValueOnce(new CameraDenied());
  fireEvent.click(button("Scan QR Code"));
  expect(await screen.findByRole("alert")).toHaveTextContent("camera");
  const ticket = "openidea-pair:test";
  fill("Pairing code", ticket);
  await user.click(button("Share Public Key"));
  await waitFor(() => expect(copy).toHaveBeenCalledExactlyOnceWith(publicKey));
  invoke.mockResolvedValueOnce({ fingerprint, desktop: "Desktop" });
  await user.click(button("Verify Host Key"));
  expect(await screen.findByText(/shown on Desktop/)).toBeVisible();
  await user.click(button("Trust and Join"));
  await waitFor(() => expect(onConnected).toHaveBeenCalledExactlyOnceWith(session));
  expect(invoke).toHaveBeenLastCalledWith("phone_ssh_pair", {
    request: { address, key: "phone", fingerprint, server: false, ticket, start: false },
  });
});

it("offers P2P when protected keys are unavailable without probing an SSH account", async () => {
  invoke.mockRejectedValueOnce({ kind: "sshKeyUnavailable" });
  const { onPair } = mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Secure SSH key storage is unavailable");
  fireEvent.click(button("Use P2P"));
  expect(onPair).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("phone_ssh_info", { key: "phone" });
});

it("explains a missing or incompatible backend without offering installation or startup", async () => {
  const { onPair, onConnected } = mount();
  await populate();
  fireEvent.click(button("Verify Host Key"));
  await screen.findByText(fingerprint);
  invoke.mockRejectedValueOnce({ kind: "sshBackend" });
  fireEvent.click(button("Trust and Connect"));
  expect(await screen.findByRole("alert")).toHaveTextContent("compatible openidea-server");
  expect(screen.queryByRole("button", { name: /Start|Install/ })).toBeNull();
  fireEvent.click(button("Use P2P"));
  expect(onPair).toHaveBeenCalledOnce();
  expect(onConnected).not.toHaveBeenCalled();
});

it("changes device keys by keyboard, restores focus and discards the previous confirmation", async () => {
  const user = userEvent.setup();
  const { onCancel } = mount();
  await populate();
  await user.click(button("Verify Host Key"));
  await screen.findByText(fingerprint);
  const toggle = screen.getByRole("button", { name: /SSH Key.*This phone/ });
  await user.click(toggle);
  await user.tab();
  expect(screen.getByRole("radio", { name: "This phone" })).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(invoke).toHaveBeenLastCalledWith("phone_ssh_info", { key: "work" });
  expect(screen.queryByText(fingerprint)).toBeNull();
  await user.keyboard("{Escape}");
  expect(toggle).toHaveFocus();
  expect(toggle).toHaveTextContent("Work key");
  expect(onCancel).not.toHaveBeenCalled();
  expect(button("Verify Host Key")).toBeEnabled();
});

it("cancels the native attempt and ignores a late completion when the SSH tab unmounts", async () => {
  const { onConnected, unmount } = mount();
  await populate();
  fireEvent.click(button("Verify Host Key"));
  await screen.findByText(fingerprint);
  let finish!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  fireEvent.click(button("Trust and Connect"));
  unmount();
  expect(invoke).toHaveBeenLastCalledWith("phone_cancel_connect");
  await act(async () => finish(session));
  expect(onConnected).not.toHaveBeenCalled();
});
