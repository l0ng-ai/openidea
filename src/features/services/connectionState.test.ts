import { beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  snapshot: vi.fn(),
  events: vi.fn(),
  cancel: vi.fn(),
  settings: vi.fn(),
  saveSettings: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    dockerSettings: backend.settings,
    dockerSnapshot: backend.snapshot,
    dockerEvents: backend.events,
    cancelRequest: backend.cancel,
    dockerSaveSettings: backend.saveSettings,
    dockerDisconnect: backend.disconnect,
  },
}));
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import {
  connectConnection,
  connectionState,
  disconnectConnection,
  refresh,
  removeConnection,
  saveConnection,
  useServices,
  watch,
} from "./store";

const ready = { availability: { kind: "ready", context: null }, errors: [] };
const ok = <T>(data: T) => ({ status: "ok" as const, data });

beforeEach(() => {
  for (const f of Object.values(backend)) f.mockReset();
  backend.snapshot.mockResolvedValue(ok(ready));
  backend.events.mockReturnValue(new Promise(() => {}));
  backend.saveSettings.mockResolvedValue(ok(null));
  backend.disconnect.mockResolvedValue(ok(null));
  backend.settings.mockResolvedValue(
    ok({ connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] }),
  );
  useServices.setState({
    settings: { connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }], registries: [] } as never,
    conns: {},
  });
});

describe("Docker connections", () => {
  it("skips a saved disconnected connection on startup and during polling", async () => {
    vi.resetModules();
    const { connectionState, watch } = await import("./store");
    const paused = { id: "paused", name: "Paused", endpoint: { kind: "ssh", config: "build" }, disconnected: true };
    const active = { id: "active", name: "Active", endpoint: { kind: "tcp", host: "build:2376" } };
    backend.settings.mockResolvedValueOnce(ok({ connections: [paused, active], registries: [] }));
    backend.snapshot.mockResolvedValue(ok({ availability: { kind: "daemonDown", message: "Offline" }, errors: [] }));

    vi.useFakeTimers();
    const stop = watch();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.snapshot.mock.calls).toEqual([[active.endpoint]]);
      expect(connectionState(paused.id)).toMatchObject({ disconnected: true, snapshot: null });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(backend.snapshot.mock.calls).toEqual([[active.endpoint], [active.endpoint]]);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("stop talking to the daemon while disconnected, and connect again on Connect", async () => {
    const stop = watch();
    await vi.waitFor(() => expect(connectionState("box").snapshot).not.toBeNull());
    expect(backend.events).toHaveBeenCalledOnce();

    await disconnectConnection("box");
    expect(backend.cancel).toHaveBeenCalledOnce();
    expect(connectionState("box")).toMatchObject({ snapshot: null, disconnected: true });
    expect(backend.saveSettings).toHaveBeenLastCalledWith({
      connections: [expect.objectContaining({ id: "box", disconnected: true })],
      registries: [],
    });
    backend.snapshot.mockClear();
    await refresh("box");
    expect(backend.snapshot).not.toHaveBeenCalled();

    await connectConnection("box");
    expect(backend.snapshot).toHaveBeenCalledOnce();
    expect(connectionState("box")).toMatchObject({ disconnected: false, snapshot: ready });
    expect(backend.saveSettings).toHaveBeenLastCalledWith({
      connections: [expect.objectContaining({ id: "box", disconnected: false })],
      registries: [],
    });
    stop();
  });

  it("preserves the saved disconnect when editing the connection concurrently", async () => {
    const edited = { id: "box", name: "Edited box", endpoint: { kind: "default" } } as const;
    await Promise.all([disconnectConnection("box"), saveConnection(edited)]);
    expect(backend.saveSettings).toHaveBeenLastCalledWith({
      connections: [{ ...edited, disconnected: true }],
      registries: [],
    });
  });

  describe("over SSH", () => {
    const box = { id: "box", name: "Box", endpoint: { kind: "ssh", config: "build" } };
    const twin = { id: "twin", name: "Box again", endpoint: { kind: "ssh", config: "build" } };
    const local = { id: "local", name: "Local", endpoint: { kind: "default" } };
    const connect = (...connections: object[]) =>
      useServices.setState({ settings: { connections, registries: [] } as never, conns: {} });

    it("closes the tunnel on Disconnect, after a snapshot in flight", async () => {
      connect(box, local);
      let finish!: () => void;
      backend.snapshot.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve(ok(ready)))));
      const reading = refresh("box");
      await disconnectConnection("box");
      await Promise.resolve();
      expect(backend.disconnect).not.toHaveBeenCalled();
      finish();
      await reading;
      await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledExactlyOnceWith(box.endpoint));
      expect(connectionState("box")).toMatchObject({ snapshot: null, disconnected: true });
    });

    it("keeps the tunnel when Connect comes before the snapshot in flight ends", async () => {
      connect(box);
      let finish!: () => void;
      backend.snapshot.mockReturnValueOnce(new Promise((resolve) => (finish = () => resolve(ok(ready)))));
      const reading = refresh("box");
      const disconnecting = disconnectConnection("box");
      const connecting = connectConnection("box");
      finish();
      await Promise.all([reading, disconnecting, connecting]);
      await vi.waitFor(() => expect(connectionState("box").snapshot).toEqual(ready));
      expect(backend.disconnect).not.toHaveBeenCalled();
    });

    it("keeps a tunnel another connected connection uses, until that one disconnects too", async () => {
      connect(box, twin);
      await disconnectConnection("box");
      await new Promise((r) => setTimeout(r, 0));
      expect(backend.disconnect).not.toHaveBeenCalled();
      await disconnectConnection("twin");
      await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledExactlyOnceWith(box.endpoint));
    });

    it("closes the tunnel of a removed connection", async () => {
      connect(box, local);
      await removeConnection("box");
      await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledExactlyOnceWith(box.endpoint));
      expect(useServices.getState().conns.box).toBeUndefined();
    });

    it("leaves other endpoints alone: they keep nothing open", async () => {
      connect(local);
      await disconnectConnection("local");
      await removeConnection("local");
      await new Promise((r) => setTimeout(r, 0));
      expect(backend.disconnect).not.toHaveBeenCalled();
    });

    it("matches the configuration as the backend does, ignoring surrounding spaces", async () => {
      connect(box, { ...twin, endpoint: { kind: "ssh", config: " build " } });
      await disconnectConnection("box");
      await new Promise((r) => setTimeout(r, 0));
      expect(backend.disconnect).not.toHaveBeenCalled();
    });

    it("closes the old tunnel when a connection moves to another configuration", async () => {
      connect(box, local);
      await saveConnection({ ...box, endpoint: { kind: "ssh", config: "staging" } } as never);
      await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledExactlyOnceWith(box.endpoint));
    });

    it("waits for a close in progress before Connect reads the daemon again", async () => {
      connect(box);
      let closed!: () => void;
      backend.disconnect.mockReturnValueOnce(new Promise((resolve) => (closed = () => resolve(ok(null)))));
      await disconnectConnection("box");
      await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledOnce());
      backend.snapshot.mockClear();
      const connecting = connectConnection("box");
      await new Promise((r) => setTimeout(r, 0));
      expect(backend.snapshot).not.toHaveBeenCalled();
      closed();
      await connecting;
      expect(backend.snapshot).toHaveBeenCalledOnce();
    });
  });

  describe("remote session switching", () => {
    it("reloads the remote host's connections and drops in-flight local snapshots", async () => {
      const stop = watch();
      try {
        await vi.waitFor(() => expect(connectionState("box").snapshot).toEqual(ready));

        let resolveStale!: (v: unknown) => void;
        backend.snapshot.mockReturnValueOnce(new Promise((r) => (resolveStale = r)));
        const staleRefresh = refresh("box");

        const remoteSnap = { availability: { kind: "ready", context: "default" }, errors: [] };
        backend.settings.mockResolvedValueOnce(
          ok({
            connections: [{ id: "remote", name: "Docker", endpoint: { kind: "default" } }],
            registries: [],
          }),
        );
        backend.snapshot.mockResolvedValueOnce(ok(remoteSnap));

        useRemote.setState({
          session: {
            target: { kind: "ssh", config: "thinkpad" },
            root: "/home/deng/proj",
            host: "deng@deng-thinkpad.local",
            os: "linux",
            commands: ["docker_settings", "docker_snapshot", "docker_events"],
          },
        });

        await vi.waitFor(() => expect(connectionState("remote").snapshot).toEqual(remoteSnap));
        expect(useServices.getState().settings?.connections.map((c) => c.id)).toEqual(["remote"]);
        expect(backend.cancel).toHaveBeenCalledOnce();

        // Completing the stale local snapshot must not leak back into the remote view.
        resolveStale(ok(ready));
        await staleRefresh;
        expect(useServices.getState().conns.box).toBeUndefined();
      } finally {
        stop();
        useRemote.setState({ session: null });
      }
    });

    it("refreshes immediately when a Restricted Mode project becomes trusted", async () => {
      useProject.setState({ project: { root: "/remote", name: "p", isGit: false, trusted: false } as never });
      backend.snapshot.mockRejectedValueOnce(new Error("Project is in Restricted Mode"));

      const stop = watch();
      try {
        await vi.waitFor(() => expect(connectionState("box").error).toContain("Restricted Mode"));
        backend.snapshot.mockResolvedValueOnce(ok(ready));
        useProject.setState({ project: { root: "/remote", name: "p", isGit: false, trusted: true } as never });
        await vi.waitFor(() => expect(connectionState("box").snapshot).toEqual(ready));
      } finally {
        stop();
        useProject.setState({ project: null });
      }
    });
  });
});

describe("Docker events stream", () => {
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  /** Watches on fake timers from the start, so the 10 s poll is under the test's control. */
  async function watching(run: (reopen: () => void) => Promise<void>) {
    vi.useFakeTimers();
    let stop = watch();
    try {
      await tick();
      await run(() => {
        stop();
        stop = watch();
      });
    } finally {
      stop();
      vi.useRealTimers();
    }
  }

  it("reopens the stream when the tree is shown again", async () => {
    await watching(async (reopen) => {
      expect(backend.events).toHaveBeenCalledOnce();

      reopen();
      await tick();
      expect(backend.events).toHaveBeenCalledTimes(2);
    });
  });

  it("reopens a stream that ended on its own with the next poll", async () => {
    backend.events.mockResolvedValueOnce(ok(null));
    await watching(async () => {
      await tick(1_000);
      expect(backend.events).toHaveBeenCalledOnce();

      await tick(9_000);
      expect(backend.events).toHaveBeenCalledTimes(2);
    });
  });

  it("reopens the stream on the new endpoint when the connection changes", async () => {
    await watching(async () => {
      expect(backend.events).toHaveBeenCalledOnce();

      const endpoint = { kind: "tcp", host: "build:2376", tlsCertDir: null } as const;
      await saveConnection({ id: "box", name: "Box", endpoint });
      await tick();
      expect(backend.events).toHaveBeenCalledTimes(2);
      expect(backend.events.mock.calls[1]?.[1]).toEqual(endpoint);
    });
  });

  it("reopens a stream that ended on its own at once when the tree is shown again", async () => {
    backend.events.mockResolvedValueOnce(ok(null));
    await watching(async (reopen) => {
      await tick(1_000);
      expect(backend.events).toHaveBeenCalledOnce();

      reopen();
      await tick();
      expect(backend.events).toHaveBeenCalledTimes(2);
    });
  });

  it("asks a daemon that refuses events only once per poll", async () => {
    backend.events.mockRejectedValue(new Error("events are not allowed"));
    await watching(async () => {
      await tick(60_000);
      expect(backend.events).toHaveBeenCalledTimes(7);
    });
  });

  it("leaves a disconnected connection without a stream", async () => {
    backend.events.mockResolvedValueOnce(ok(null));
    await watching(async () => {
      await disconnectConnection("box");
      await tick(20_000);
      expect(backend.events).toHaveBeenCalledOnce();
    });
  });
});
