import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
const backend = vi.hoisted(() => ({
  settings: vi.fn<() => Promise<unknown>>(),
  snapshot: vi.fn<() => Promise<unknown>>(),
  create: vi.fn<(endpoint: unknown, object: string, name: string) => Promise<unknown>>(),
}));
const notify = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { dockerSettings: backend.settings, dockerSnapshot: backend.snapshot, dockerCreate: backend.create },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
import { executeAction, registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import type { DockerSnapshot } from "@/platform/ipc";
import { objectNameError } from "./createObject";
import { ServicesDialogHost } from "./dialogs";
import type { GroupKind } from "./model";
import { nodeMenu } from "./ops";
import { useServices } from "./store";
import { useServicesTree } from "./tree";
import { provideToolWindowService } from "@/workbench/contributions";
import { activate } from "./index";

/** What the daemon has. Its state is not `ready`, so that no event stream is opened. */
const daemon = { networks: [] as string[], volumes: [] as string[] };
const snapshot = () =>
  ({
    availability: { kind: "notInstalled" },
    errors: [],
    containers: [],
    images: [],
    networks: daemon.networks.map((name) => ({ id: `id-${name}`, name })),
    volumes: daemon.volumes.map((name) => ({ name })),
  }) as unknown as DockerSnapshot;
const ok = (data: unknown) => ({ status: "ok", data });

const select = vi.fn<(arg: unknown) => void>();
let dispose = () => {};
beforeEach(() => {
  daemon.networks = ["bridge"];
  daemon.volumes = ["cache"];
  select.mockReset();
  notify.mockReset();
  backend.snapshot.mockReset().mockImplementation(async () => ok(snapshot()));
  backend.create.mockReset().mockImplementation(async (_, object, name) => {
    daemon[object === "network" ? "networks" : "volumes"].push(name);
    return ok(null);
  });
  dispose = registerAction({ id: "services.selectItem", title: "Select", run: ({ arg }) => select(arg) });
  useServices.setState({
    settings: { connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] } as never,
    conns: { box: { snapshot: snapshot() } } as never,
  });
  render(<ServicesDialogHost />);
});
afterEach(() => {
  // The open dialogs outlive the rendered host.
  const cancel = screen.queryByRole("button", { name: "Cancel" });
  if (cancel) fireEvent.click(cancel);
  dispose();
});

const menuOf = (group: GroupKind) =>
  nodeMenu({ conn: "box", node: { kind: "group", key: `group:${group}`, group, count: 0 } });
async function open(group: GroupKind, label: string) {
  const item = menuOf(group).find((i) => "label" in i && i.label === label) as { run: () => void };
  await act(async () => item.run());
  await screen.findByRole("textbox");
}
const field = () => screen.getByRole("textbox");
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const button = () => screen.getByRole("button", { name: "Create" });

it("offers each group its own object only", () => {
  const created = (group: GroupKind) =>
    menuOf(group).flatMap((i) => ("label" in i && i.label?.startsWith("Create") ? [i.label] : []));
  expect(created("networks")).toEqual(["Create Network…"]);
  expect(created("volumes")).toEqual(["Create Volume…"]);
  expect(created("images")).toEqual([]);
  expect(created("containers")).toEqual([]);
});

it.each([
  ["networks", "Create Network…", "Network name", "network", "docker:box:network:id-orders"],
  ["volumes", "Create Volume…", "Volume name", "volume", "docker:box:volume:orders"],
] as const)("creates and selects one of the %s", async (group, label, name, object, key) => {
  await open(group, label);
  expect(screen.getByRole("textbox", { name })).toBeInTheDocument();
  expect(button()).toBeDisabled();
  expect(screen.queryByRole("alert")).toBeNull();
  type(" orders ");
  fireEvent.click(button());
  await waitFor(() => expect(select).toHaveBeenCalledOnce());
  expect(backend.create).toHaveBeenCalledExactlyOnceWith({ kind: "default" }, object, "orders");
  expect(select).toHaveBeenCalledWith({ key, expandKeys: ["docker:box", `docker:box:group:${group}`], focus: true });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("selects the new object when a listing from before it existed is still loading", async () => {
  await open("volumes", "Create Volume…");
  const old = ok(snapshot());
  let finish = () => {};
  backend.create.mockImplementationOnce(async (_, __, name) => {
    backend.snapshot.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(old))));
    const { refresh } = await import("./store");
    void refresh("box");
    daemon.volumes.push(name);
    return ok(null);
  });
  type("orders");
  fireEvent.click(button());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(select).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() => expect(select).toHaveBeenCalledOnce());
});

it("refuses a name that is taken", async () => {
  await open("volumes", "Create Volume…");
  type("cache");
  expect(screen.getByRole("alert")).toHaveTextContent("A volume named 'cache' already exists.");
  expect(button()).toBeDisabled();
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(backend.create).not.toHaveBeenCalled();
  // Networks and volumes have names of their own.
  type("bridge");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(field(), { key: "Enter" });
  await waitFor(() => expect(backend.create).toHaveBeenCalledOnce());
});

it("leaves the tree alone when cancelled while Docker is creating", async () => {
  let finish = () => {};
  backend.create.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(ok(null)))));
  await open("networks", "Create Network…");
  type("orders");
  fireEvent.click(button());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  daemon.networks.push("orders");
  await act(async () => finish());
  await waitFor(() => expect(backend.snapshot).toHaveBeenCalled());
  await act(async () => {});
  expect(select).not.toHaveBeenCalled();
});

it("stays open with the name when Docker refuses", async () => {
  backend.create.mockResolvedValueOnce({ status: "error", error: { kind: "internal", message: "no free subnet" } });
  await open("networks", "Create Network…");
  type("orders");
  fireEvent.click(button());
  expect(button()).toBeDisabled();
  await waitFor(() => expect(button()).toBeEnabled());
  expect(field()).toHaveValue("orders");
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "error", title: "Could not create network", body: "no free subnet" }),
  );
  expect(select).not.toHaveBeenCalled();
});

it.each(["", "a", "-rm", "my net", "a/b", "данные"])("refuses the name '%s'", (name) => {
  expect(objectNameError("network", name, new Set())).toMatch(/^Use at least two/);
});

it("creates on the selected or first connected daemon from Find Action", async () => {
  dispose();
  const deactivate = activate();
  provideToolWindowService({ show: vi.fn() } as never);
  setContext("projectOpen", true);
  const connection = (id: string, disconnected: boolean) => ({
    id,
    name: id,
    endpoint: { kind: "context", name: id },
    disconnected,
  });
  backend.settings.mockResolvedValue(ok({ connections: [connection("far", true), connection("near", false)] }));
  useServices.setState({ settings: null, conns: {} });
  await act(async () => void executeAction("docker.createVolume"));
  await screen.findByRole("textbox", { name: "Volume name" });
  type("orders");
  fireEvent.click(button());
  await waitFor(() => expect(useServicesTree.getState().selectedKey).toBe("docker:near:volume:orders"));
  expect(backend.create).toHaveBeenCalledExactlyOnceWith({ kind: "context", name: "near" }, "volume", "orders");
  expect(useServicesTree.getState().expanded).toEqual(new Set(["docker:near", "docker:near:group:volumes"]));

  // Of the selected connection, though the volume selected in it is gone.
  backend.create.mockClear();
  const both = [connection("far", false), connection("near", false)];
  useServices.setState({ settings: { connections: both, registries: [] } as never, conns: {} });
  daemon.volumes = [];
  await act(async () => void executeAction("docker.createVolume"));
  await screen.findByRole("textbox", { name: "Volume name" });
  type("orders");
  fireEvent.click(button());
  await waitFor(() => expect(backend.create.mock.calls[0]?.[0]).toEqual({ kind: "context", name: "near" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // A removed connection must not stand for the default daemon.
  useServicesTree.setState({ selectedKey: "docker:removed" });
  backend.create.mockClear();
  await act(async () => void executeAction("docker.createVolume"));
  await screen.findByRole("textbox", { name: "Volume name" });
  type("other");
  fireEvent.click(button());
  await waitFor(() => expect(backend.create.mock.calls[0]?.[0]).toEqual({ kind: "context", name: "far" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  useServices.setState({ conns: { far: { disconnected: true }, near: { disconnected: true } } as never });
  useServicesTree.setState({ selectedKey: null });
  await act(async () => void executeAction("docker.createNetwork"));
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Connect to Docker to create a network" })),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  clearContext("projectOpen");
  deactivate();
});
