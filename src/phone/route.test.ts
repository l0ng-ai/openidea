import { beforeEach, expect, it, vi } from "vitest";
import { commandSession, hostSupports } from "@/platform/hostCommands";
import type { InvokeRoute } from "@/platform/tauriCore";
import * as systemFonts from "@/platform/systemFonts";
import { bundledFonts, useSystemFontStore } from "@/platform/systemFonts";
import {
  allowHost,
  closeOnDesktop,
  phoneDisconnect,
  phoneServes,
  releaseChannels,
  reopenOnPhone,
  routeToDesktop,
} from "./route";

const backend = vi.hoisted(() => ({
  invoke: vi.fn(),
  install: vi.fn<(route: InvokeRoute) => void>(),
  setRemoteUserFonts: vi.fn(),
}));
vi.mock("@/platform/fonts", async (original) => ({
  ...(await original<typeof import("@/platform/fonts")>()),
  setRemoteUserFonts: backend.setRemoteUserFonts,
}));
vi.mock("@/platform/tauriCore", async (original) => ({
  ...(await original<typeof import("@/platform/tauriCore")>()),
  Channel: class {},
  invokeRuntime: backend.invoke,
  setInvokeRoute: backend.install,
  setMachineRoute: vi.fn(),
}));
function connect(retained = true) {
  routeToDesktop({
    transport: "iroh",
    connection: 1,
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
      ...(retained ? ["mobile_close_project"] : []),
    ],
  });
  return backend.install.mock.lastCall![0];
}

beforeEach(() => {
  vi.resetAllMocks();
  backend.invoke.mockResolvedValue("[]");
});

it.each(["ssh", "iroh"] as const)("prevents a direct %s server from acting as a desktop relay", async (transport) => {
  const session = {
    transport,
    host: true,
    id: "server",
    desktop: "Server",
    connection: 1,
    os: "linux",
    home: "/",
    commands: ["open_project", "mobile_host_allow"],
  };
  await expect(reopenOnPhone(session, "ssh://box/work/app")).rejects.toThrow(/Pair a desktop/);
  await expect(allowHost(session, "iroh://box/work/app", "Box")).rejects.toThrow(/Pair a desktop/);
  expect(backend.invoke).not.toHaveBeenCalled();
  await reopenOnPhone(session, "/work/app");
  expect(backend.invoke).toHaveBeenCalledExactlyOnceWith(
    "remote_invoke",
    expect.objectContaining({ cmd: "open_project", args: JSON.stringify({ path: "/work/app" }) }),
    undefined,
  );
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

it("invalidates file command state when one desktop routes the next project to another host", async () => {
  const route = connect();
  await route("open_project", { path: "/one" });
  const first = commandSession();
  const opening = route("open_project", { path: "/two" });
  expect(commandSession()).not.toBe(first);
  await opening;
  expect(hostSupports("find_files")).toBe(true);
  const second = commandSession();
  await route("close_project");
  expect(commandSession()).not.toBe(second);
});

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
    transport: "iroh",
    connection: 2,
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

it.each([true, false])("orders a quick project open after detaching the old view (retained: %s)", async (retained) => {
  const route = connect(retained);
  let finish!: (value: string) => void;
  backend.invoke.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const detach = route("close_project");
  const open = route("open_project", { path: "/next" });
  await Promise.resolve();
  expect(backend.invoke).toHaveBeenCalledTimes(1);
  finish("null");
  await Promise.all([detach, open]);
  expect(backend.invoke.mock.calls.map(([, args]) => args.cmd)).toEqual(["close_project", "open_project"]);
});

it("does not send an open waiting for detach over a new connection", async () => {
  const route = connect();
  let finish!: (value: string) => void;
  backend.invoke.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const detach = route("close_project");
  const queued = route("open_project", { path: "/old" });
  await connect()("open_project", { path: "/new" });
  finish("null");
  await expect(detach).rejects.toMatchObject({ kind: "cancelled" });
  await expect(queued).rejects.toMatchObject({ kind: "cancelled" });
  expect(backend.invoke).toHaveBeenCalledTimes(2);
  expect(JSON.parse(backend.invoke.mock.lastCall![1].args)).toMatchObject({ path: "/new" });
});

it("drops queued work on disconnect and routes only after a new connection", async () => {
  const route = connect();
  const discovery = route("find_files");
  await phoneDisconnect();
  expect(phoneServes("open_project")).toBe(false);
  await expect(discovery).rejects.toMatchObject({ kind: "cancelled" });
  await expect(route("open_project")).rejects.toMatchObject({ kind: "unavailable" });
  expect(backend.invoke).toHaveBeenCalledExactlyOnceWith("phone_disconnect", { connection: 1, desktop: "test" });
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

it("unsubscribes a parked conversation after registration without detaching its reopened view", async () => {
  const first = {
    id: "one",
    desktop: "Studio",
    transport: "ssh" as const,
    connection: 1,
    view: 8,
    host: true,
    os: "linux",
    home: "/home/dev",
    commands: ["agent_subscribe", "agent_unsubscribe"],
  };
  routeToDesktop(first);
  let finish!: (value: string) => void;
  backend.invoke.mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
  const old = backend.install.mock.lastCall![0]("agent_subscribe", { subscriber: "main" });
  await releaseChannels(first);
  routeToDesktop({ ...first });
  await backend.install.mock.lastCall![0]("agent_subscribe", { subscriber: "main" });
  expect(backend.invoke).toHaveBeenCalledTimes(3);
  finish("[]");
  await expect(old).rejects.toMatchObject({ kind: "cancelled" });
  const calls = backend.invoke.mock.calls.filter(([cmd]) => cmd === "remote_invoke").map(([, data]) => data);
  expect(calls[2]).toMatchObject({ cmd: "agent_unsubscribe", connection: 1, view: 8, args: calls[0].args });
  expect(calls[2].args).not.toBe(calls[1].args);
});

it("enables remote user fonts only when served and resets system fonts on desktop switch", async () => {
  routeToDesktop({
    transport: "iroh",
    connection: 10,
    id: "desktop-a",
    desktop: "Mac",
    host: false,
    os: "macos",
    home: "/Users/leo",
    commands: ["open_project", "system_font_families", "user_font_data"],
  });
  expect(backend.setRemoteUserFonts).toHaveBeenLastCalledWith(true, "desktop-a");

  useSystemFontStore.setState({
    fonts: [{ name: "MesloLGM Nerd Font Mono", monospaced: true }],
    status: "ready",
    source: "native",
  });

  // Reconnecting to the same desktop keeps the loaded font catalog.
  await phoneDisconnect();
  expect(backend.setRemoteUserFonts).toHaveBeenLastCalledWith(false);
  routeToDesktop({
    transport: "iroh",
    connection: 11,
    id: "desktop-a",
    desktop: "Mac",
    host: false,
    os: "macos",
    home: "/Users/leo",
    commands: ["open_project", "system_font_families", "user_font_data"],
  });
  expect(useSystemFontStore.getState().status).toBe("ready");

  // Switching to another desktop or host without user_font_data disables it and resets the catalog.
  routeToDesktop({
    transport: "iroh",
    connection: 12,
    id: "host-b",
    desktop: "Linux",
    host: true,
    os: "linux",
    home: "/home/leo",
    commands: ["open_project"],
  });
  expect(backend.setRemoteUserFonts).toHaveBeenLastCalledWith(false, "host-b");
  expect(useSystemFontStore.getState()).toMatchObject({ fonts: bundledFonts, status: "idle", source: "bundled" });
});

it("loads the next desktop's catalog without restarting the phone workbench", () => {
  const session = {
    transport: "iroh" as const,
    connection: 14,
    id: "first",
    desktop: "Mac",
    host: false,
    os: "macos",
    home: "/",
    commands: ["system_font_families", "user_font_data"],
  };
  routeToDesktop(session);
  const load = vi.spyOn(systemFonts, "loadSystemFonts").mockResolvedValue();
  try {
    routeToDesktop({ ...session, id: "second" });
    expect(load).toHaveBeenCalledOnce();
  } finally {
    load.mockRestore();
  }
});

it("loads desktop fonts only while the P2P path is direct", async () => {
  routeToDesktop({
    transport: "iroh",
    connection: 20,
    id: "desktop-relay",
    desktop: "Mac",
    host: false,
    os: "macos",
    home: "/Users/leo",
    commands: ["open_project", "user_font_data"],
  });
  expect(backend.setRemoteUserFonts).toHaveBeenLastCalledWith(true, "desktop-relay");
  const route = backend.install.mock.lastCall![0];
  let relayed = true;
  backend.invoke.mockImplementation((cmd: string) =>
    Promise.resolve(cmd === "phone_link" ? { peer: "p", relayed, rttMs: 90 } : '"font"'),
  );
  await expect(route("user_font_data", { family: "MesloLGS NF" })).rejects.toMatchObject({ kind: "unavailable" });
  expect(backend.invoke.mock.calls.filter(([cmd]) => cmd === "remote_invoke")).toHaveLength(0);

  relayed = false;
  expect(await route("user_font_data", { family: "MesloLGS NF" })).toBe("font");
  expect(backend.invoke.mock.calls.filter(([cmd]) => cmd === "remote_invoke")).toHaveLength(1);
});

it("disables remote user font downloads on Android", async () => {
  const agent = vi
    .spyOn(navigator, "userAgent", "get")
    .mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 3a) AppleWebKit/537.36 Mobile Safari/537.36");
  try {
    routeToDesktop({
      transport: "iroh",
      connection: 22,
      id: "desktop-android",
      desktop: "Mac",
      host: false,
      os: "macos",
      home: "/Users/leo",
      commands: ["open_project", "user_font_data"],
    });
    expect(backend.setRemoteUserFonts).toHaveBeenLastCalledWith(false, "desktop-android");
    const route = backend.install.mock.lastCall![0];
    await expect(route("user_font_data", { family: "MesloLGS NF" })).rejects.toMatchObject({ kind: "unavailable" });
    expect(backend.invoke).not.toHaveBeenCalled();
  } finally {
    agent.mockRestore();
  }
});

it("coalesces concurrent read-only RPCs without caching them", async () => {
  routeToDesktop({
    transport: "iroh",
    connection: 21,
    id: "desktop-coalesce",
    desktop: "Mac",
    host: false,
    os: "macos",
    home: "/Users/leo",
    commands: ["languages", "agent_skills_list", "vcs_branch_info"],
  });
  const route = backend.install.mock.lastCall![0];
  let finishSkills!: (value: string) => void;
  backend.invoke.mockImplementation((cmd: string, args: { cmd?: string }) => {
    if (cmd === "remote_invoke" && args.cmd === "agent_skills_list") {
      return new Promise<string>((resolve) => {
        finishSkills = resolve;
      });
    }
    return Promise.resolve('[{"id":"rust"}]');
  });
  const sent = (name: string) => backend.invoke.mock.calls.filter(([, arg]) => arg?.cmd === name).length;

  const [a, b, c] = [route("agent_skills_list"), route("agent_skills_list"), route("agent_skills_list")];
  finishSkills('["skill-1"]');
  const results = await Promise.all([a, b, c]);
  expect(results).toEqual([["skill-1"], ["skill-1"], ["skill-1"]]);
  expect(results[1]).not.toBe(results[0]);
  expect(sent("agent_skills_list")).toBe(1);

  // Language definitions follow the open project's settings, so a finished request is never reused.
  expect(await route("languages")).toEqual([{ id: "rust" }]);
  expect(await route("languages")).toEqual([{ id: "rust" }]);
  expect(sent("languages")).toBe(2);
});
