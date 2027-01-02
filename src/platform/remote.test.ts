import { Channel } from "@tauri-apps/api/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installReconnect } from "../features/remote-dev/reconnect";
import {
  call,
  commands,
  emitLocalIdeEvent,
  IpcError,
  type ChannelFrame,
  type ExecutionEvent,
  type ProjectInfo,
  type RemoteSession,
  type SearchEvent,
  type Settings,
} from "./ipc";
import { useProject } from "./project";
import { disableRemote, enableRemote, reconnectRemote, switchRemoteTransport, useRemote } from "./remote";
import { encodeArgs, remoteRouting } from "./remote";
import { scratchesDir } from "./scratchesDir";

describe("remote invoke", () => {
  beforeAll(() => {
    let next = 1;
    Object.assign(window, { __TAURI_INTERNALS__: { transformCallback: () => next++ } });
  });

  it("replaces channels with ids and keeps the rest", () => {
    const events = new Channel<unknown>();
    const { json, channels } = encodeArgs({ path: "/a", requestId: 3, onEvent: events });
    const parsed = JSON.parse(json) as { path: string; requestId: number; onEvent: { $channel: number } };
    expect(parsed.path).toBe("/a");
    expect(parsed.requestId).toBe(3);
    expect(channels.get(parsed.onEvent.$channel)).toBe(events);
  });

  it("routes SQL batch progress after releasing the unused local callback", async () => {
    let next = 1;
    const unregisterCallback = vi.fn();
    const done: ExecutionEvent = { type: "done", error: null };
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => next++,
      unregisterCallback,
      async invoke(command: string, call: { cmd: string; args: string; onChannel: Channel<ChannelFrame> }) {
        expect(command).toBe("remote_invoke");
        expect(call.cmd).toBe("db_execute_stream");
        const { onProgress, console, consoleManual } = JSON.parse(call.args) as {
          onProgress: { $channel: number };
          console: string;
          consoleManual: boolean;
        };
        expect(console).toBe("/remote/console.sql");
        expect(consoleManual).toBe(true);
        call.onChannel.onmessage({ id: onProgress.$channel, data: JSON.stringify(done) });
        return "null";
      },
    });
    enableRemote({
      target: { kind: "wsl", distro: "Ubuntu" },
      root: "/remote",
      host: "Ubuntu",
      os: "linux",
      commands: ["db_execute_stream"],
    });
    const progress = vi.fn();
    const channel = new Channel<ExecutionEvent>(progress);
    try {
      expect(
        await call(commands.dbExecuteStream(1, "test-db", [], 10, null, null, channel, "/remote/console.sql", true)),
      ).toBeNull();
      expect(unregisterCallback).toHaveBeenCalledExactlyOnceWith(channel.id);
      expect(progress).toHaveBeenCalledExactlyOnceWith(done);
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
    }
  });

  it("releases the unused local callback of any routed channel", async () => {
    let next = 1;
    const unregisterCallback = vi.fn();
    const done: SearchEvent = {
      type: "done",
      summary: { files: 0, matches: 0, limitHit: false, cancelled: false, elapsedMs: 1 },
    };
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => next++,
      unregisterCallback,
      async invoke(_: string, call: { cmd: string; args: string; onChannel: Channel<ChannelFrame> }) {
        expect(call.cmd).toBe("search_start");
        const { onEvent } = JSON.parse(call.args) as { onEvent: { $channel: number } };
        call.onChannel.onmessage({ id: onEvent.$channel, data: JSON.stringify(done) });
        return "null";
      },
    });
    enableRemote({
      target: { kind: "wsl", distro: "Ubuntu" },
      root: "/remote",
      host: "Ubuntu",
      os: "linux",
      commands: ["search_start"],
    });
    const events = vi.fn();
    const channel = new Channel<SearchEvent>(events);
    const query = { pattern: "x", isRegex: false, caseSensitive: false, wholeWord: false, include: [], exclude: [] };
    try {
      expect(
        await call(commands.searchStart(1, { ...query, scope: { kind: "project" }, maxMatches: 0 }, channel)),
      ).toBeNull();
      expect(unregisterCallback).toHaveBeenCalledExactlyOnceWith(channel.id);
      expect(events).toHaveBeenCalledExactlyOnceWith(done);
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
    }
  });

  it("routes SSH dev container files and terminals through the container peer and keeps forwarding local", async () => {
    const calls: string[] = [];
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => 1,
      async invoke(command: string, args?: { cmd: string }) {
        calls.push(command === "remote_invoke" ? command + ":" + args?.cmd : command);
        if (command === "remote_forwarded_ports") return [];
        return JSON.stringify(args?.cmd === "fs_read_text" ? "container" : []);
      },
    });
    try {
      enableRemote({
        target: { kind: "sshDevContainer", ssh: "box", folder: "/srv/app", config: "" },
        root: "/workspaces/app",
        host: "box",
        os: "linux",
        commands: ["fs_read_text", "term_list"],
      });
      await expect(call(commands.fsReadText("/workspaces/app/note.txt"))).resolves.toBe("container");
      await commands.termList();
      await commands.remoteForwardedPorts();
      expect(calls).toEqual(["remote_invoke:fs_read_text", "remote_invoke:term_list", "remote_forwarded_ports"]);
    } finally {
      disableRemote();
      vi.unstubAllGlobals();
    }
  });

  it("routes a scratch folder lookup made as soon as the remote session is published", async () => {
    const invoke = vi.fn(async (command: string, args: { cmd: string }) => {
      expect(command).toBe("remote_invoke");
      expect(args.cmd).toBe("fs_scratches_dir");
      return JSON.stringify("/home/me/.openidea/data/scratches");
    });
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1 });
    const unsubscribe = useRemote.subscribe(({ session }) => {
      if (session) void scratchesDir();
    });
    try {
      enableRemote({
        target: { kind: "ssh", config: "test" },
        root: "/home/me/project",
        host: "test",
        os: "linux",
        commands: ["fs_scratches_dir"],
      });
      await expect(scratchesDir()).resolves.toBe("/home/me/.openidea/data/scratches");
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      disableRemote();
      vi.unstubAllGlobals();
    }
  });

  it("routes served commands, keeps opening / closing local and sets global settings on both sides", () => {
    const served = new Set([
      "vcs_add_to_ignore",
      "fs_read_dir",
      "open_project",
      "close_project",
      "settings_set",
      "system_font_families",
    ]);
    expect(remoteRouting("vcs_add_to_ignore", { paths: ["/remote/file"], destination: "localExclude" }, served)).toBe(
      "remote",
    );
    expect(remoteRouting("system_font_families", { refresh: true }, served)).toBe("local");
    expect(remoteRouting("fs_read_dir", { path: "/a" }, served)).toBe("remote");
    expect(remoteRouting("window_open_settings", {}, served)).toBe("local");
    expect(remoteRouting("open_project", { path: "/a" }, served)).toBe("local");
    expect(remoteRouting("close_project", {}, served)).toBe("local");
    expect(remoteRouting("settings_set", { scope: "project", key: "k", value: "1" }, served)).toBe("remote");
    expect(remoteRouting("settings_set", { scope: "global", key: "k", value: "1" }, served)).toBe("both");
  });

  it.each(["agent_subscribe", "agent_entries", "agent_prompt"])("routes %s to the agent's host", (cmd) => {
    expect(remoteRouting(cmd, { task: "saved-codex-task", subagent: null }, new Set([cmd]))).toBe("remote");
  });

  it("encodes no arguments as an empty object", () => {
    expect(encodeArgs(undefined).json).toBe("{}");
  });
});

describe("remote session lifetime", () => {
  const session = {
    target: { kind: "wsl" as const, distro: "Ubuntu" },
    root: "/home/me/app",
    host: "Ubuntu",
    os: "linux",
    commands: ["vcs_roots"],
  };
  const project = {
    name: "app",
    root: "/home/me/app",
    trusted: true,
    isGit: true,
    settings: {},
  } as unknown as ProjectInfo;

  afterEach(() => {
    disableRemote();
    useProject.setState({ project: null, settings: null, opening: false, openingPath: null, lightEdit: false });
  });

  it("keeps routing when a window with no project of its own updates the settings only", () => {
    // The comparison window: it rides its parent's session and keeps just the settings
    // (restoring the project would overwrite the main window's editor session).
    enableRemote(session);
    useProject.setState({ settings: { editor: { fontSize: 12 } } as unknown as Settings });
    expect(useRemote.getState().session).not.toBeNull();
  });

  it("ends routing when the window's project leaves the session's root", () => {
    enableRemote(session);
    useProject.setState({ project });
    // Close Project (or a local project opened over the remote one) — the session goes.
    useProject.setState({ project: null });
    expect(useRemote.getState().session).toBeNull();
  });

  it("keeps routing while the project still sits at the session's root", () => {
    enableRemote(session);
    useProject.setState({ project });
    useProject.setState({ settings: { editor: { fontSize: 14 } } as unknown as Settings });
    expect(useRemote.getState().session).not.toBeNull();
  });
});

describe("reconnect single flight", () => {
  const session: RemoteSession = {
    target: { kind: "ssh", config: "box" },
    root: "/srv/app",
    host: "box",
    os: "linux",
    commands: [],
  };
  const other: RemoteSession = {
    target: { kind: "ssh", config: "other" },
    root: "/srv/other",
    host: "other",
    os: "linux",
    commands: [],
  };
  const project = {
    name: "app",
    displayName: "app",
    root: "/srv/app",
    trusted: true,
    isGit: false,
    settings: {},
  } as unknown as ProjectInfo;

  const gates: Array<{
    resolve: (value: Awaited<ReturnType<typeof commands.remoteConnect>>) => void;
    reject: (reason: unknown) => void;
  }> = [];
  const stray: Promise<unknown>[] = [];
  let uninstall: (() => void) | undefined;
  let releaseWait: (() => void) | undefined;

  function track<T>(promise: Promise<T>): Promise<T> {
    stray.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  }

  beforeEach(() => {
    vi.stubGlobal("__TAURI_INTERNALS__", {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      invoke: async () => 1,
    });
    enableRemote(session);
    useRemote.setState({ lost: "box", takenOver: false, reconnecting: false });
    useProject.setState({ project, settings: null, opening: false, openingPath: null, lightEdit: false });
  });

  afterEach(async () => {
    uninstall?.();
    uninstall = undefined;
    releaseWait?.();
    releaseWait = undefined;
    for (const gate of gates) gate.reject(new Error("cancelled"));
    gates.length = 0;
    await Promise.all(stray);
    stray.length = 0;
    disableRemote();
    useProject.setState({ project: null, settings: null, opening: false, openingPath: null, lightEdit: false });
    localStorage.removeItem("openidea.remote.recent");
    localStorage.removeItem("openidea.remote.trustMigration");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function hangConnect() {
    return vi.spyOn(commands, "remoteConnect").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          gates.push({ resolve, reject });
        }),
    );
  }

  it("runs one remoteConnect when reconnectRemote overlaps itself", async () => {
    const connect = hangConnect();
    const first = track(reconnectRemote());
    const second = track(reconnectRemote());
    await Promise.resolve();
    expect(connect.mock.calls.map((call) => [call[2], call[3]])).toEqual([[false, false]]);
    expect(second).toBe(first);
    expect(useRemote.getState().reconnecting).toBe(true);
  });

  it.each(["online", "focus"] as const)("joins the retry loop to a reconnect %s already started", async (eventName) => {
    const connect = hangConnect();
    uninstall = installReconnect(
      () =>
        new Promise((resolve) => {
          releaseWait = resolve;
        }),
    );
    emitLocalIdeEvent({ type: "remoteConnectionLost", host: "box" });
    window.dispatchEvent(new Event(eventName));
    await Promise.resolve();
    expect(connect).toHaveBeenCalledTimes(1);
    releaseWait?.();
    releaseWait = undefined;
    await Promise.resolve();
    expect(connect.mock.calls.map((call) => [call[2], call[3]])).toEqual([[false, false]]);
    expect(useRemote.getState().reconnecting).toBe(true);
  });

  it("switches transport once a reconnect in flight has settled, never alongside it", async () => {
    const connect = hangConnect();
    const pending = track(reconnectRemote());
    await Promise.resolve();
    const switched = track(switchRemoteTransport({ kind: "iroh", host: "endpoint" }));
    await Promise.resolve();
    expect(connect.mock.calls.map((call) => [call[2], call[3]])).toEqual([[false, false]]);
    expect(switched).not.toBe(pending);
    expect(track(reconnectRemote())).toBe(switched);
    gates[0]!.reject(new Error("offline"));
    await pending.catch(() => {});
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    expect(connect.mock.calls[1]![0]).toEqual({ kind: "iroh", host: "endpoint" });
    expect(useRemote.getState().reconnecting).toBe(true);
  });

  const connected = {
    status: "ok" as const,
    data: {
      target: session.target,
      root: session.root,
      host: session.host,
      serverVersion: "0.1.0",
      os: "linux",
      commands: [],
      project: project as never,
    },
  };

  it.each([
    ["unavailable", 0],
    ["timedOut", 1],
  ] as const)("keeps retrying when the project cannot be read after reconnecting (%s)", async (kind, disconnects) => {
    vi.spyOn(commands, "menuSetRemoteRecent").mockResolvedValue(undefined as never);
    const close = vi.spyOn(commands, "closeProject").mockResolvedValue(undefined as never);
    const disconnect = vi.spyOn(commands, "remoteDisconnect").mockResolvedValue(undefined as never);
    const current = vi
      .spyOn(commands, "projectCurrent")
      .mockRejectedValueOnce(new IpcError({ kind, message: "Lost the connection to box" }))
      .mockResolvedValue({ ...project, name: "from-host" } as never);
    const connect = vi.spyOn(commands, "remoteConnect").mockResolvedValue(connected);
    const lost: Array<string | null> = [];
    const off = useRemote.subscribe((s) => lost.push(s.lost));
    uninstall = installReconnect(() => Promise.resolve());
    emitLocalIdeEvent({ type: "remoteConnectionLost", host: "box" });
    await vi.waitFor(() => expect(useRemote.getState().lost).toBeNull());
    off();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(current).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(disconnects);
    // Never shown as connected in between.
    expect(lost.lastIndexOf("box")).toBeLessThan(lost.indexOf(null));
    expect(useRemote.getState().session?.host).toBe("box");
    await vi.waitFor(() => expect(useProject.getState().project?.name).toBe("from-host"));
  });

  it("does not clear the project or reconnecting when a stale attempt finishes", async () => {
    vi.spyOn(commands, "projectCurrent").mockResolvedValue({
      ...project,
      name: "from-host",
      displayName: "from-host",
    } as never);
    vi.spyOn(commands, "menuSetRemoteRecent").mockResolvedValue(undefined as never);
    vi.spyOn(commands, "closeProject").mockResolvedValue(undefined as never);
    const connect = hangConnect();
    const first = track(reconnectRemote());
    await Promise.resolve();
    useRemote.setState({ session: other, lost: "other", takenOver: false, reconnecting: true });
    const second = track(reconnectRemote());
    await Promise.resolve();
    expect(connect).toHaveBeenCalledTimes(2);
    const finished = first.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    gates[0]?.resolve({
      status: "ok",
      data: {
        target: session.target,
        root: session.root,
        host: session.host,
        serverVersion: "0.1.0",
        os: "linux",
        commands: [],
        project: project as never,
      },
    });
    expect({
      ...(await finished.then((outcome) => ({ outcome }))),
      reconnecting: useRemote.getState().reconnecting,
      projectName: useProject.getState().project?.name ?? null,
      sessionHost: useRemote.getState().session?.host ?? null,
    }).toEqual({
      outcome: "Remote connection cancelled",
      reconnecting: true,
      projectName: "app",
      sessionHost: "other",
    });
    void second;
  });
});
