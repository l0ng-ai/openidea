import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import {
  canSuppress,
  clearNotifications,
  mutedNotificationTitle,
  notify,
  suppressKey,
  useNotifications,
} from "./notificationStore";

const { showSystemNotification, settingsSet } = vi.hoisted(() => ({
  showSystemNotification: vi.fn(async (_title: string, _body: string) => ({ status: "ok", data: null })),
  settingsSet: vi.fn(async (_scope: string, _key: string, _value: string) => ({ status: "ok", data: {} })),
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, showSystemNotification, settingsSet } };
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
    const base = prevSettings ?? ({} as NonNullable<typeof prevSettings>);
    useProject.setState({
      settings: {
        ...base,
        notifications: { ...(base.notifications ?? {}), balloons: true, sound: true },
      } as NonNullable<typeof prevSettings>,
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

describe("muted notifications", () => {
  let savedSettings: ReturnType<typeof useProject.getState>["settings"];

  beforeEach(() => {
    savedSettings = useProject.getState().settings;
    clearNotifications();
    settingsSet.mockReset().mockImplementation(async (_scope: string, key: string, value: string) => {
      const current = useProject.getState().settings ?? ({} as NonNullable<typeof savedSettings>);
      const next =
        key === "notifications.muted"
          ? {
              ...current,
              notifications: {
                ...(current.notifications ?? {}),
                muted: JSON.parse(value) as string[],
              },
            }
          : current;
      return { status: "ok", data: next };
    });
  });

  afterEach(() => {
    clearNotifications();
    useProject.setState({ settings: savedSettings });
  });

  function setNotifications(notifications: Record<string, unknown>) {
    const base = savedSettings ?? ({} as NonNullable<typeof savedSettings>);
    useProject.setState({
      settings: {
        ...base,
        notifications: { ...(base.notifications ?? {}), ...notifications },
      } as NonNullable<typeof savedSettings>,
    });
  }

  it("drops a notification muted by key while other notifications still balloon", async () => {
    setNotifications({ balloons: true, groups: { system: { display: "balloon", log: true } } });
    const first = notify({ key: "k1", level: "info", title: "t" });
    expect(useNotifications.getState().items.find((x) => x.id === first)).toMatchObject({ balloon: true });

    await suppressKey({ key: "k1", title: "t" });

    expect(settingsSet).toHaveBeenCalledWith("global", "notifications.muted", JSON.stringify(["k1"]));
    expect(useProject.getState().settings?.notifications?.groups?.system?.display).toBe("balloon");

    const muted = notify({ key: "k1", level: "info", title: "t" });
    expect(useNotifications.getState().items.find((x) => x.id === muted)).toBeUndefined();

    const other = notify({ key: "k2", level: "info", title: "other" });
    expect(useNotifications.getState().items.find((x) => x.id === other)).toMatchObject({
      balloon: true,
      logged: true,
    });
  });

  it("mutes a notification without a key by its title", async () => {
    setNotifications({ balloons: true });
    await suppressKey({ title: "No key notice" });

    expect(settingsSet).toHaveBeenCalledWith("global", "notifications.muted", JSON.stringify(["No key notice"]));
    const id = notify({ level: "warning", title: "No key notice" });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toBeUndefined();
  });

  it("still pops up a muted notification when userInitiated is true", async () => {
    setNotifications({ balloons: true, muted: ["k1"] });
    const id = notify({ key: "k1", level: "error", title: "Command failed", userInitiated: true });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({ balloon: true });
  });

  it("does not offer Don't Show Again for an already muted notification", () => {
    setNotifications({ balloons: true, muted: ["k1"] });
    expect(canSuppress({ level: "info", group: "system", key: "k1", title: "t" })).toBe(false);
    expect(canSuppress({ level: "info", group: "system", key: "k2", title: "t" })).toBe(true);
  });

  it("keeps No popup hiding errors too unless userInitiated", () => {
    setNotifications({ balloons: true, groups: { system: { display: "none", log: true } } });
    const id = notify({ level: "error", title: "Background failure" });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({
      balloon: false,
      logged: true,
    });
    const initiated = notify({ level: "error", title: "Command failure", userInitiated: true });
    expect(useNotifications.getState().items.find((x) => x.id === initiated)).toMatchObject({ balloon: true });
  });

  it("shows a muted notification's live title, falling back to its id", () => {
    useNotifications.setState({
      items: [
        {
          id: 1,
          key: "k1",
          level: "info",
          title: "Shown title",
          time: 0,
          read: false,
          balloon: false,
          sticky: false,
          group: "system",
          logged: true,
        },
      ],
    });
    const items = useNotifications.getState().items;
    expect(mutedNotificationTitle("k1", items)).toBe("Shown title");
    expect(mutedNotificationTitle("gone", items)).toBe("gone");
  });
});
