import { beforeEach, expect, it, vi } from "vitest";
import type { InvokeRoute } from "@/platform/tauriCore";
import { closeOnDesktop, phoneDisconnect, phoneServes, routeToDesktop } from "./route";

const backend = vi.hoisted(() => ({ invoke: vi.fn(), install: vi.fn<(route: InvokeRoute) => void>() }));
vi.mock("@/platform/tauriCore", async (original) => ({
  ...(await original<typeof import("@/platform/tauriCore")>()),
  Channel: class {},
  invokeRuntime: backend.invoke,
  setInvokeRoute: backend.install,
  setMachineRoute: vi.fn(),
}));
function connect() {
  routeToDesktop({
    id: "test",
    desktop: "test",
    host: false,
    os: "linux",
    home: "/",
    commands: [
      "find_files",
      "agent_subscribe",
      "agent_subscribe_mobile",
      "close_project",
      "open_project",
      "mobile_close_project",
    ],
  });
  return backend.install.mock.lastCall![0];
}

beforeEach(() => {
  vi.resetAllMocks();
  backend.invoke.mockResolvedValue("[]");
});

it.each(["agent_subscribe", "agent_subscribe_mobile"])(
  "sends %s ahead of discovery from an earlier project listener",
  async (subscribe) => {
    const route = connect();
    let finish!: (value: string) => void;
    backend.invoke.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const discovery = route("find_files");
    const tasks = route(subscribe);
    await Promise.resolve();
    expect(backend.invoke.mock.calls.map(([, args]) => args.cmd)).toEqual([subscribe]);
    finish("[]");
    await Promise.all([tasks, discovery]);
    expect(backend.invoke.mock.calls.map(([, args]) => args.cmd)).toEqual([subscribe, "find_files"]);
  },
);

it("continues discovery if subscribing fails", async () => {
  const route = connect();
  backend.invoke.mockRejectedValueOnce(new Error("disconnected"));
  const discovery = route("find_files");
  await expect(route("agent_subscribe")).rejects.toThrow("disconnected");
  await expect(discovery).resolves.toEqual([]);
});

it("discards a queued search when its project closes", async () => {
  const route = connect();
  const discovery = route("find_files");
  await route("close_project");
  await expect(discovery).rejects.toMatchObject({ kind: "cancelled" });
  expect(backend.invoke).toHaveBeenCalledTimes(1);
});

it.each([true, false])("only requests retention on desktops supporting explicit close (%s)", async (supported) => {
  routeToDesktop({
    id: "test",
    desktop: "test",
    host: false,
    os: "linux",
    home: "/",
    commands: supported ? ["open_project", "mobile_close_project"] : ["open_project"],
  });
  const route = backend.install.mock.lastCall![0];
  await route("open_project", { path: "/project" });
  expect(JSON.parse(backend.invoke.mock.lastCall![1].args)).toEqual(
    supported ? { path: "/project", keepOpen: true } : { path: "/project" },
  );
});

it.each([true, false])("waits for an explicit desktop close before reopening (success: %s)", async (success) => {
  const route = connect();
  let finish!: () => void;
  backend.invoke.mockImplementationOnce(
    () =>
      new Promise<string>((resolve, reject) => {
        finish = () => (success ? resolve("null") : reject(new Error("save failed")));
      }),
  );
  const closing = closeOnDesktop("/project");
  const opening = route("open_project", { path: "/project" });
  await Promise.resolve();
  const sent = backend.invoke.mock.calls.map(([, args]) => args.cmd);
  finish();
  if (success) await closing;
  else await expect(closing).rejects.toThrow("save failed");
  await opening;
  expect(sent).toEqual(["mobile_close_project"]);
  expect(backend.invoke.mock.calls.map(([, args]) => args.cmd)).toEqual(["mobile_close_project", "open_project"]);
});

it("drops queued work on disconnect and routes only after a new connection", async () => {
  const route = connect();
  const discovery = route("find_files");
  await phoneDisconnect();
  expect(phoneServes("open_project")).toBe(false);
  await expect(discovery).rejects.toMatchObject({ kind: "cancelled" });
  await expect(route("open_project")).rejects.toMatchObject({ kind: "unavailable" });
  expect(backend.invoke).toHaveBeenCalledExactlyOnceWith("phone_disconnect");
  await expect(connect()("open_project")).resolves.toEqual([]);
});

it("rejects a late response even after reconnecting to the same machine", async () => {
  const route = connect();
  let finish!: () => void;
  backend.invoke.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve("[]");
    }),
  );
  const old = route("agent_subscribe");
  await phoneDisconnect();
  connect();
  finish();
  await expect(old).rejects.toMatchObject({ kind: "cancelled" });
  expect(backend.invoke).toHaveBeenCalledTimes(2);
});
