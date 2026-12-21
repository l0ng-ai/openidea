import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { notify, useNotifications } from "./notificationStore";

const { showSystemNotification } = vi.hoisted(() => ({
  showSystemNotification: vi.fn(async (_title: string, _body: string) => ({ status: "ok", data: null })),
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, showSystemNotification } };
});

beforeEach(() => {
  vi.useFakeTimers();
  showSystemNotification.mockClear();
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe("system toast coalescing", () => {
  it("shows the first toast at once and the rest of a burst as one, naming the last and how many more", () => {
    notify({ level: "info", title: "File a.ts changed" });
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    expect(showSystemNotification.mock.calls[0]).toEqual(["File a.ts changed", ""]);
    notify({ level: "info", title: "File b.ts changed", body: "written by an agent" });
    notify({ level: "info", title: "File c.ts changed", body: "written by an agent" });
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification).toHaveBeenCalledTimes(2);
    expect(showSystemNotification.mock.calls[1]).toEqual([
      "File c.ts changed",
      "written by an agent\n1 more notification",
    ]);
  });

  it("shows a lone balloon's toast as written, without waiting", () => {
    notify({ level: "info", title: "Git refresh failed", body: "no remote" });
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    expect(showSystemNotification.mock.calls[0]).toEqual(["Git refresh failed", "no remote"]);
    vi.advanceTimersByTime(10_000);
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting while balloons keep arriving", () => {
    notify({ level: "info", title: "First" });
    notify({ level: "info", title: "Second" });
    vi.advanceTimersByTime(2000);
    notify({ level: "info", title: "Third" });
    vi.advanceTimersByTime(2000);
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(showSystemNotification).toHaveBeenCalledTimes(2);
    expect(showSystemNotification.mock.calls[1]).toEqual(["Third", "1 more notification"]);
  });

  it("still summarises a steady stream every 30 seconds", () => {
    notify({ level: "info", title: "Start" });
    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(1000);
      notify({ level: "info", title: `Edit ${i}` });
    }
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(showSystemNotification).toHaveBeenCalledTimes(2);
    expect(showSystemNotification.mock.calls[1]![0]).toBe("Edit 29");
  });

  it("keeps a notification with `system: false` inside the IDE", () => {
    const id = notify({
      level: "warning",
      icon: "ext:pluginIcon/dengliu.slack/abcd",
      title: "Dependencies changed since the last install",
      system: false,
    });
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification).not.toHaveBeenCalled();
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({
      balloon: true,
      read: false,
      icon: "ext:pluginIcon/dengliu.slack/abcd",
    });
  });

  it("falls back to the count alone when a balloon has no body", () => {
    notify({ level: "warning", title: "Cannot reload Maven projects" });
    notify({ level: "warning", title: "Cannot reload Gradle projects" });
    notify({ level: "warning", title: "Cannot reload sbt projects" });
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification.mock.calls[1]).toEqual(["Cannot reload sbt projects", "1 more notification"]);
  });
});

describe("notification sound lifecycle", () => {
  it("closes the AudioContext after a notification chime and recreates it on the next chime", () => {
    const close = vi.fn(async () => {});
    const start = vi.fn();
    const stop = vi.fn();
    let created = 0;

    class StubAudioContext {
      state: AudioContextState = "running";
      currentTime = 0;
      destination = {};
      close = close;
      constructor() {
        created += 1;
      }
      createOscillator() {
        return {
          frequency: { value: 0 },
          onended: null as (() => void) | null,
          connect: (node: unknown) => node,
          disconnect: vi.fn(),
          start,
          stop,
        };
      }
      createGain() {
        return {
          gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: (node: unknown) => node,
          disconnect: vi.fn(),
        };
      }
    }

    vi.stubGlobal("AudioContext", StubAudioContext);
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const prevSettings = useProject.getState().settings;
    const base = prevSettings ?? ({} as NonNullable<ReturnType<typeof prevSettings>>);
    useProject.setState({
      settings: {
        ...base,
        notifications: { ...(base.notifications ?? {}), balloons: true, sound: true },
      } as NonNullable<ReturnType<typeof prevSettings>>,
    });

    try {
      notify({ level: "info", title: "Build finished", system: false });
      expect(created).toBe(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(close).toHaveBeenCalledTimes(1);

      notify({ level: "info", title: "Tests passed", system: false });
      expect(created).toBe(2);
      expect(start).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(1000);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      hasFocusSpy.mockRestore();
      useProject.setState({ settings: prevSettings });
      vi.unstubAllGlobals();
    }
  });
});

describe("muted groups", () => {
  const prevSettings = () => useProject.getState().settings;

  function muteSystem() {
    const base = prevSettings() ?? ({} as NonNullable<ReturnType<typeof prevSettings>>);
    useProject.setState({
      settings: {
        ...base,
        notifications: {
          ...(base.notifications ?? {}),
          balloons: true,
          groups: { ...(base.notifications?.groups ?? {}), system: { display: "none" } },
        },
      } as NonNullable<ReturnType<typeof prevSettings>>,
    });
  }

  it("keeps error balloons popping when the group's popups are off (\"Don't Show Again\")", () => {
    muteSystem();
    const id = notify({ level: "error", title: "Cannot send the request: unresolved variable(s): token" });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({ balloon: true, logged: true });
  });

  it("still mutes info and warning balloons of the muted group", () => {
    muteSystem();
    const muted = notify({ level: "info", title: "Indexes ready" });
    expect(useNotifications.getState().items.find((x) => x.id === muted)).toMatchObject({
      balloon: false,
      logged: true,
    });
    const warning = notify({ level: "warning", title: "Outdated plugin" });
    expect(useNotifications.getState().items.find((x) => x.id === warning)).toMatchObject({
      balloon: false,
      logged: true,
    });
  });

  it("never mutes the answer to a command the user ran", () => {
    muteSystem();
    const id = notify({ level: "error", title: "Cannot send the request", userInitiated: true });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({ balloon: true });
  });
});
