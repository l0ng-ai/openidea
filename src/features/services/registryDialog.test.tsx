import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #14299: a registry can be tested with a blank username (anonymous first, then Docker CLI
// credentials for that registry), and the dialog says so.
const backend = vi.hoisted(() => ({
  login: vi.fn(),
  cancel: vi.fn(),
  saveSettings: vi.fn(),
  settings: vi.fn(),
  setPassword: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    cancelRequest: backend.cancel,
    dockerRegistryLogin: backend.login,
    dockerSaveSettings: backend.saveSettings,
    dockerSettings: backend.settings,
    dockerSetRegistryPassword: backend.setPassword,
  },
}));
import type { DockerRegistry } from "@/platform/ipc";
import { DockerDetail } from "./DockerDetail";
import { useDialogs } from "./dialogStack";
import { openRegistryDialog, ServicesDialogHost } from "./dialogs";
import { useServices } from "./store";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const registry: DockerRegistry = { id: "r1", name: "Intranet", address: "registry.internal:5000", username: "" };

beforeEach(() => {
  for (const f of Object.values(backend)) f.mockReset();
  backend.login.mockResolvedValue(ok("Connected anonymously"));
  backend.cancel.mockResolvedValue(ok(null));
  useDialogs.setState({ stack: [] });
  useServices.setState({
    settings: { connections: [], registries: [registry] },
    conns: {},
    task: null,
  });
});

afterEach(() => {
  cleanup();
  useDialogs.setState({ stack: [] });
});

const openNewRegistry = () => {
  render(<ServicesDialogHost />);
  act(() => openRegistryDialog());
  const element = screen.getAllByRole("dialog").at(-1)!;
  return { scope: within(element), element };
};

describe("Docker registry dialog", () => {
  it("tests a blank username anonymously and explains what leaving it empty does", async () => {
    const { scope: dialog, element } = openNewRegistry();
    const testButton = dialog.getByRole("button", { name: "Test Connection" }) as HTMLButtonElement;
    expect(testButton.disabled, "Test Connection is enabled for a blank username").toBe(false);
    const hint = dialog.queryByText(/Leave username empty/i);
    expect(hint?.textContent ?? "", "the dialog explains what a blank username does").toMatch(/anonymous.*Docker CLI/i);
    expect(element.querySelector("#docker-reg-password")).toHaveProperty("disabled", true);

    fireEvent.click(testButton);
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const [request, endpoint, sent, password] = backend.login.mock.calls[0]!;
    expect(typeof request).toBe("number");
    expect(endpoint).toEqual({ kind: "default" });
    expect(sent).toMatchObject({ address: "docker.io", username: "" });
    expect(password).toBeNull();
    await vi.waitFor(() => expect(dialog.queryByText("Connected anonymously")).not.toBeNull());
  });

  it("keeps explicit username and password testing", async () => {
    backend.login.mockResolvedValue(ok("Login Succeeded"));
    const { scope: dialog, element } = openNewRegistry();
    const user = element.querySelector("#docker-reg-user") as HTMLInputElement;
    fireEvent.change(user, { target: { value: "alice" } });
    const password = element.querySelector("#docker-reg-password") as HTMLInputElement;
    expect(password).toHaveProperty("disabled", false);
    fireEvent.change(password, { target: { value: "s3cret" } });
    fireEvent.click(dialog.getByRole("button", { name: "Test Connection" }));
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const call = backend.login.mock.calls[0]!;
    expect(call.at(-2)).toMatchObject({ address: "docker.io", username: "alice" });
    expect(call.at(-1)).toBe("s3cret");
    await vi.waitFor(() => expect(dialog.queryByText("Login Succeeded")).not.toBeNull());
  });

  it("shows why the registry needs login when anonymous access is refused", async () => {
    backend.login.mockResolvedValue({
      status: "error",
      error: {
        kind: "permissionDenied",
        message:
          "Authentication required: registry.internal:5000 is reachable but refused an anonymous sign-in. Public images may still be pulled. Run docker login registry.internal:5000 or enter a username and password.",
        data: null,
      },
    });
    const { scope: dialog } = openNewRegistry();
    const testButton = dialog.getByRole("button", { name: "Test Connection" }) as HTMLButtonElement;
    expect(testButton.disabled, "Test Connection is enabled for a blank username").toBe(false);
    fireEvent.click(testButton);
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(
        dialog.queryByText(
          /Authentication required: registry\.internal:5000 is reachable but refused an anonymous sign-in/,
        ),
      ).not.toBeNull(),
    );
  });

  it("cancels an in-flight test and ignores a late result when the target is edited", async () => {
    let finish!: (value: ReturnType<typeof ok<string>>) => void;
    backend.login.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { scope: dialog, element } = openNewRegistry();
    fireEvent.click(dialog.getByRole("button", { name: "Test Connection" }));
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const [request] = backend.login.mock.calls[0]!;

    const address = element.querySelector("#docker-reg-address") as HTMLInputElement;
    fireEvent.change(address, { target: { value: "other.invalid:5000" } });
    await vi.waitFor(() => expect(backend.cancel).toHaveBeenCalledWith(request));
    await act(async () => finish(ok("Connected anonymously")));

    expect(dialog.queryByText("Connected anonymously")).toBeNull();
    expect(dialog.getByRole("button", { name: "Test Connection" })).toHaveProperty("disabled", false);
  });

  it("clears a stale result when the input is edited", async () => {
    const { scope: dialog, element } = openNewRegistry();
    fireEvent.click(dialog.getByRole("button", { name: "Test Connection" }));
    await vi.waitFor(() => expect(dialog.queryByText("Connected anonymously")).not.toBeNull());
    const username = element.querySelector("#docker-reg-user") as HTMLInputElement;
    fireEvent.change(username, { target: { value: "alice" } });
    await vi.waitFor(() => expect(dialog.queryByText("Connected anonymously")).toBeNull());
  });

  it("cancels a pending test when another dialog deactivates this one", async () => {
    let finish!: (value: ReturnType<typeof ok<string>>) => void;
    backend.login.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { element } = openNewRegistry();
    const old = within(element);
    fireEvent.click(old.getByRole("button", { name: "Test Connection" }));
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const [request] = backend.login.mock.calls[0]!;

    act(() => openRegistryDialog());
    await vi.waitFor(() => expect(backend.cancel).toHaveBeenCalledWith(request));
    await act(async () => finish(ok("Connected anonymously")));
    expect(old.queryByText("Connected anonymously")).toBeNull();
  });

  it("cancels an in-flight connection test when the dialog closes", async () => {
    backend.login.mockImplementation(() => new Promise(() => {}));
    const { scope: dialog } = openNewRegistry();
    fireEvent.click(dialog.getByRole("button", { name: "Test Connection" }));
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const [request] = backend.login.mock.calls[0]!;
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(backend.cancel).toHaveBeenCalledWith(request));
  });
});

describe("Docker registry details", () => {
  it("offers Test Login for a registry without a username", async () => {
    render(
      <DockerDetail
        item={{
          key: "docker-registry:r1",
          label: "Intranet",
          icon: "docker-registry",
          detail: "registry.internal:5000",
        }}
      />,
    );
    const button = screen.getByRole("button", { name: "Test Login" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    await vi.waitFor(() => expect(backend.login).toHaveBeenCalledOnce());
    const [, , sent, password] = backend.login.mock.calls[0]!;
    expect(sent).toMatchObject({ address: "registry.internal:5000", username: "" });
    expect(password).toBeNull();
  });
});
