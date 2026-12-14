import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const forwarded: Array<{ remotePort: number; localPort: number; host: string | null }> = [];
const ipc = vi.hoisted(() => ({
  remoteForwardedPorts: vi.fn(),
  remoteForwardPort: vi.fn(),
  remoteStopForwarding: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import { PortsView } from "./PortsView";
import { forwardPort, parsePort, usePorts } from "./ports";

ipc.remoteForwardedPorts.mockImplementation(async () => [...forwarded]);
ipc.remoteForwardPort.mockImplementation(async (remotePort: number) => {
  // 3000 is taken here: another local port.
  const port = { remotePort, localPort: remotePort === 3000 ? 53000 : remotePort, host: null };
  forwarded.push(port);
  return { status: "ok", data: port };
});
ipc.remoteStopForwarding.mockImplementation(async (remotePort: number, host: string | null) => {
  forwarded.splice(
    forwarded.findIndex((p) => p.remotePort === remotePort && p.host === host),
    1,
  );
  return { status: "ok", data: null };
});

afterEach(() => {
  cleanup();
  forwarded.length = 0;
  localStorage.clear();
  usePorts.setState({ ports: [] });
});

describe("Ports tool window", () => {
  it("accepts port numbers 1–65535 only", () => {
    expect(parsePort(" 8080 ")).toBe(8080);
    expect([parsePort("0"), parsePort("65536"), parsePort("80a"), parsePort("")]).toEqual([null, null, null, null]);
  });

  it("forwards a typed port, shows where it is reachable here, and stops it", async () => {
    render(<PortsView />);
    expect(screen.getByText("No forwarded ports")).toBeInTheDocument();
    const field = screen.getByRole("textbox", { name: "Remote port" });
    fireEvent.change(field, { target: { value: "70000" } });
    expect(screen.getByRole("button", { name: "Forward Port" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "3000" } });
    fireEvent.click(screen.getByRole("button", { name: "Forward Port" }));
    await screen.findByText("localhost:53000");
    expect(ipc.remoteForwardPort).toHaveBeenCalledWith(3000);
    await waitFor(() => expect(field).toHaveValue(""));
    fireEvent.click(screen.getByRole("button", { name: "Stop Forwarding Port 3000" }));
    await waitFor(() => expect(screen.getByText("No forwarded ports")).toBeInTheDocument());
  });
});

it("shows a port of a Compose service by its service, stops it alone and doesn't remember it", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { savedPorts } = await import("./ports");
  useRemote.setState({
    session: {
      target: { kind: "devContainer", folder: "/w/app", config: "" },
      root: "/workspaces/app",
      host: "app",
      os: "linux",
      commands: [],
    },
  });
  // From `forwardPorts`: [4444, "selenium:4444"]; the service's port found 4444 taken here.
  forwarded.push(
    { remotePort: 4444, localPort: 4444, host: null },
    { remotePort: 4444, localPort: 54444, host: "selenium" },
  );
  render(<PortsView />);
  await screen.findByText("selenium:4444");
  expect(screen.getByText("localhost:54444")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Stop Forwarding Port selenium:4444" }));
  await waitFor(() => expect(screen.queryByText("selenium:4444")).not.toBeInTheDocument());
  expect(ipc.remoteStopForwarding).toHaveBeenCalledWith(4444, "selenium");
  expect(screen.getByText("localhost:4444")).toBeInTheDocument();
  expect(savedPorts()).toEqual([4444]);
  useRemote.setState({ session: null });
});

describe("restoring forwarded ports", () => {
  it("forwards the ports of this host and folder again after reconnecting", async () => {
    const { useRemote } = await import("@/platform/remote");
    const { forwardPort, restorePorts, savedPorts } = await import("./ports");
    useRemote.setState({
      session: { target: { kind: "ssh", config: "lh" }, root: "/srv/app", host: "h", os: "linux", commands: [] },
    });
    await forwardPort(8080);
    expect(savedPorts()).toEqual([8080]);
    // Reconnected: the new connection forwards nothing yet.
    forwarded.length = 0;
    ipc.remoteForwardPort.mockClear();
    await restorePorts();
    expect(ipc.remoteForwardPort).toHaveBeenCalledWith(8080);
    expect(usePorts.getState().ports).toEqual([{ remotePort: 8080, localPort: 8080, host: null }]);
    // Another folder on the same host has its own list.
    useRemote.setState({
      session: { target: { kind: "ssh", config: "lh" }, root: "/srv/other", host: "h", os: "linux", commands: [] },
    });
    expect(savedPorts()).toEqual([]);
    useRemote.setState({
      session: { target: { kind: "wsl", distro: "lh" }, root: "/srv/app", host: "lh", os: "linux", commands: [] },
    });
    expect(savedPorts()).toEqual([]);
    useRemote.setState({ session: null });
  });
});

it("forwards and remembers ports of a dev container, per folder and configuration", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { savedPorts } = await import("./ports");
  const container = (config: string) => ({
    target: { kind: "devContainer" as const, folder: "/w/app", config },
    root: "/workspaces/app",
    host: "app",
    os: "linux",
    commands: [],
  });
  ipc.remoteForwardPort.mockClear();
  useRemote.setState({ session: container("") });
  expect(await forwardPort(8000)).toEqual({ remotePort: 8000, localPort: 8000, host: null });
  expect(ipc.remoteForwardPort).toHaveBeenCalledWith(8000);
  expect(savedPorts()).toEqual([8000]);
  useRemote.setState({ session: { ...container(""), root: "/another-workspace" } });
  expect(savedPorts()).toEqual([8000]);
  useRemote.setState({ session: container(".devcontainer/other/devcontainer.json") });
  expect(savedPorts()).toEqual([]);
  useRemote.setState({ session: null });
});

it("forwards and remembers ports of a WSL distribution, per distro and folder", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { forwardPort, savedPorts } = await import("./ports");
  const wsl = (distro: string, root: string) => ({
    target: { kind: "wsl" as const, distro },
    root,
    host: distro,
    os: "linux",
    commands: [],
  });
  ipc.remoteForwardPort.mockClear();
  useRemote.setState({ session: wsl("Ubuntu", "/home/u/app") });
  expect(await forwardPort(8080)).toEqual({ remotePort: 8080, localPort: 8080, host: null });
  expect(ipc.remoteForwardPort).toHaveBeenCalledWith(8080);
  expect(savedPorts()).toEqual([8080]);
  useRemote.setState({ session: wsl("Ubuntu", "/home/u/other") });
  expect(savedPorts()).toEqual([]);
  useRemote.setState({ session: wsl("Debian", "/home/u/app") });
  expect(savedPorts()).toEqual([]);
  // An SSH configuration of the same name has its own list.
  useRemote.setState({
    session: { target: { kind: "ssh", config: "Ubuntu" }, root: "/home/u/app", host: "h", os: "linux", commands: [] },
  });
  expect(savedPorts()).toEqual([]);
  useRemote.setState({ session: null });
});

it("forwards the ports saved for a WSL distribution again after reconnecting", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { forwardPort, restorePorts, savedPorts } = await import("./ports");
  useRemote.setState({
    session: {
      target: { kind: "wsl", distro: "Ubuntu" },
      root: "/home/u/app",
      host: "Ubuntu",
      os: "linux",
      commands: [],
    },
  });
  await forwardPort(3000);
  expect(savedPorts()).toEqual([3000]);
  // Reconnected: the new connection forwards nothing yet.
  forwarded.length = 0;
  ipc.remoteForwardPort.mockClear();
  await restorePorts();
  expect(ipc.remoteForwardPort).toHaveBeenCalledWith(3000);
  expect(usePorts.getState().ports).toEqual([{ remotePort: 3000, localPort: 53000, host: null }]);
  useRemote.setState({ session: null });
});

it("restores manually forwarded container ports alongside configured ports", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { restorePorts, savedPorts } = await import("./ports");
  const session = {
    target: { kind: "devContainer" as const, folder: "/w/app", config: "" },
    root: "/workspaces/app",
    host: "app",
    os: "linux",
    commands: [],
  };
  useRemote.setState({ session });
  await forwardPort(9000);
  expect(savedPorts()).toEqual([9000]);
  forwarded.splice(0, forwarded.length, { remotePort: 8000, localPort: 8000, host: null });
  await restorePorts();
  expect(usePorts.getState().ports).toEqual([
    { remotePort: 8000, localPort: 8000, host: null },
    { remotePort: 9000, localPort: 9000, host: null },
  ]);
  useRemote.setState({ session: { ...session, target: { ...session.target, folder: "/w/other" } } });
  expect(savedPorts()).toEqual([]);
  useRemote.setState({ session: null });
});

it("does not display a previous session's delayed port response", async () => {
  const { useRemote } = await import("@/platform/remote");
  const { refreshPorts } = await import("./ports");
  let resolve!: (ports: typeof forwarded) => void;
  ipc.remoteForwardedPorts.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = refreshPorts(true);
  useRemote.setState({
    session: {
      target: { kind: "devContainer", folder: "/other", config: "" },
      root: "/workspaces/other",
      host: "other",
      os: "linux",
      commands: [],
    },
  });
  resolve([{ remotePort: 8000, localPort: 8000, host: null }]);
  await pending;
  expect(usePorts.getState().ports).toEqual([]);
  useRemote.setState({ session: null });
});

it.each([
  [
    "SSH",
    (folder: string) => ({
      target: { kind: "ssh" as const, config: folder },
      root: "/srv/app",
      host: "h",
      os: "linux",
      commands: [],
    }),
  ],
  [
    "WSL",
    (folder: string) => ({
      target: { kind: "wsl" as const, distro: folder },
      root: "/home/u/app",
      host: folder,
      os: "linux",
      commands: [],
    }),
  ],
  [
    "dev container",
    (folder: string) => ({
      target: { kind: "devContainer" as const, folder, config: "" },
      root: "/workspaces/app",
      host: "app",
      os: "linux",
      commands: [],
    }),
  ],
])("reloads ports on connect and when switching between connected %s sessions", async (_kind, session) => {
  const { useRemote } = await import("@/platform/remote");
  const { activate } = await import("./index");
  useRemote.setState({ session: session("/first") });
  forwarded.push({ remotePort: 8000, localPort: 8000, host: null });
  const dispose = activate();
  try {
    await waitFor(() => expect(usePorts.getState().ports).toEqual([{ remotePort: 8000, localPort: 8000, host: null }]));
    forwarded.splice(0, forwarded.length, { remotePort: 9000, localPort: 9000, host: null });
    useRemote.setState({ session: session("/second") });
    await waitFor(() => expect(usePorts.getState().ports).toEqual([{ remotePort: 9000, localPort: 9000, host: null }]));
  } finally {
    dispose();
    useRemote.setState({ session: null });
  }
});
