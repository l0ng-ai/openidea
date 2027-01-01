import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  create: vi.fn<() => Promise<unknown>>(),
  pull: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  notify: vi.fn(),
  terminal: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: ((line: string) => void) | undefined;
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    dockerCreate: backend.create,
    dockerPull: backend.pull,
    dockerSnapshot: async () => ({ status: "ok", data: snapshot(OFF) }),
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: backend.notify }),
}));
import { registerAction } from "@/platform/actions";
import { setLocale } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { dockerItems } from "./docker";
import { DockerDetail } from "./DockerDetail";
import { createObject, disconnectConnection, pullImage, useServices } from "./store";

const OFF = "The Podman machine 'work' is not running";
const snapshot = (message: string) => ({
  availability: { kind: "unusable", message },
  executable: "/opt/my podman/bin/podman",
  errors: [],
});
const box = { id: "box", name: "Box", endpoint: { kind: "default" } } as never;
const failed = (message: string) => ({ status: "error", error: { kind: "unavailable", message } });

const show = (message: string) => {
  const conns = { box: { snapshot: snapshot(message), loading: false, error: null } } as never;
  useServices.setState({ settings: { connections: [box], registries: [] }, conns });
  const [item] = dockerItems([box], [], useServices.getState().conns);
  render(<DockerDetail item={item!} />);
  return item!.detail;
};
const started = {
  lines: ["'/opt/my podman/bin/podman' machine start work"],
  name: "podman machine start work",
};

let dispose = () => {};
beforeEach(() => {
  for (const f of Object.values(backend)) f.mockReset();
  dispose = registerAction({ id: "terminal.runLines", title: "Run", run: ({ arg }) => backend.terminal(arg) });
});
afterEach(() => {
  dispose();
  cleanup();
});

it("names the stopped machine instead of Docker and starts it in a terminal, only when asked", () => {
  expect(show(OFF)).toBe("not running");
  expect(screen.getByText(OFF)).toBeTruthy();
  expect(screen.queryByText(/Docker/)).toBeNull();
  expect(backend.terminal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(backend.terminal).toHaveBeenCalledExactlyOnceWith(started);
});

it("types what every shell of Windows reads the same way", () => {
  usePlatform.setState({ os: "windows" });
  try {
    show(OFF);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(backend.terminal).toHaveBeenCalledExactlyOnceWith({ ...started, lines: ["podman machine start work"] });
  } finally {
    usePlatform.setState({ os: "linux" });
  }
});

it("types no name into a shell that Podman would not allow", () => {
  show("The Podman machine 'work; rm x' is not running");
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
});

it("offers no Start for a machine that is starting", () => {
  expect(show("The Podman machine 'work' is starting")).toBe("starting");
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
});

it("offers Start when an action fails for a stopped machine, and only then", async () => {
  show(OFF);
  backend.create.mockResolvedValueOnce(failed(OFF)).mockResolvedValueOnce(failed("no space left"));
  await createObject("box", "volume", "data");
  const [{ body, actions }] = backend.notify.mock.calls[0] as [{ body: string; actions: { run: () => void }[] }];
  expect(body).toBe(OFF);
  actions[0]!.run();
  expect(backend.terminal).toHaveBeenCalledExactlyOnceWith(started);
  await createObject("box", "volume", "data");
  expect(backend.notify).toHaveBeenLastCalledWith(
    expect.objectContaining({ body: "no space left", actions: undefined }),
  );
});

type Offer = { body: string; actions?: { run: () => void }[] };

it("starts the machine with the client that failed, also after Disconnect", async () => {
  show(OFF);
  backend.create.mockResolvedValue(failed(OFF));
  await createObject("box", "volume", "data");
  await disconnectConnection("box");
  (backend.notify.mock.calls[0] as [Offer])[0].actions![0]!.run();
  expect(backend.terminal).toHaveBeenCalledExactlyOnceWith(started);
  // No client to start it with.
  await createObject("box", "volume", "data");
  expect(backend.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: OFF, actions: undefined }));
});

it("offers no Start once the window has moved to another host", async () => {
  show(OFF);
  let fail = (_: unknown) => {};
  backend.create.mockReturnValueOnce(new Promise((resolve) => (fail = resolve)));
  const creating = createObject("box", "volume", "data");
  useRemote.setState({ session: { os: "linux" } as never });
  try {
    fail(failed(OFF));
    await creating;
    expect(backend.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: OFF, actions: undefined }));
  } finally {
    useRemote.setState({ session: null });
  }
});

it("leaves Podman's raw error out when it names the machine", async () => {
  show(OFF);
  const pull = (message: string) =>
    backend.pull.mockImplementationOnce(async (...args) => {
      (args.at(-1) as { onmessage: (line: string) => void }).onmessage("Error: unable to connect to Podman socket");
      return failed(message);
    });
  pull(OFF);
  await pullImage("box", "alpine");
  expect(backend.notify.mock.calls.map(([n]) => n.body)).toEqual([OFF]);
  backend.notify.mockReset();
  pull("denied");
  await pullImage("box", "alpine");
  expect(backend.notify.mock.calls.map(([n]) => n.body)).toEqual([
    "denied",
    "Error: unable to connect to Podman socket",
  ]);
});

it("keeps a machine's name in every language", async () => {
  // `dev` is a word of the catalog.
  await setLocale("zh");
  try {
    show("The Podman machine 'dev' is not running");
    expect(screen.getByText(/dev/).textContent).toBe("Podman 虚拟机 'dev' 未运行");
  } finally {
    await setLocale("en");
  }
});
