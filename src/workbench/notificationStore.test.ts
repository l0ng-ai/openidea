import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import {
  canSuppress,
  canSuppressInProject,
  clearNotifications,
  isMuted,
  notify,
  projectMutedNotifications,
  restoreInProject,
  suppressKey,
  suppressKeyInProject,
  useNotifications,
} from "./notificationStore";

const { showSystemNotification, settingsSet } = vi.hoisted(() => ({
  showSystemNotification: vi.fn(async (_title: string, _body: string, _silent: boolean) => ({
    status: "ok",
    data: null,
  })),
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
    expect(showSystemNotification.mock.calls[0]).toEqual(["File a.ts changed", "", false]);
    notify({ level: "info", title: "File b.ts changed", body: "written by an agent" });
    notify({ level: "info", title: "File c.ts changed", body: "written by an agent" });
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification).toHaveBeenCalledTimes(2);
    expect(showSystemNotification.mock.calls[1]).toEqual([
      "File c.ts changed",
      "written by an agent\n1 more notification",
      false,
    ]);
  });

  it("shows a lone balloon's toast as written, without waiting", () => {
    notify({ level: "info", title: "Git refresh failed", body: "no remote" });
    expect(showSystemNotification).toHaveBeenCalledTimes(1);
    expect(showSystemNotification.mock.calls[0]).toEqual(["Git refresh failed", "no remote", false]);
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
    expect(showSystemNotification.mock.calls[1]).toEqual(["Third", "1 more notification", false]);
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

  it("shows a silent toast only while every balloon in it is silent", () => {
    notify({ level: "info", title: "Task finished", silent: true });
    expect(showSystemNotification.mock.calls[0]).toEqual(["Task finished", "", true]);
    notify({ level: "info", title: "Second", silent: true });
    notify({ level: "info", title: "Third" });
    vi.runAllTimers();
    expect(showSystemNotification.mock.calls[1]).toEqual(["Third", "1 more notification", false]);
  });

  it("falls back to the count alone when a balloon has no body", () => {
    notify({ level: "warning", title: "Cannot reload Maven projects" });
    notify({ level: "warning", title: "Cannot reload Gradle projects" });
    notify({ level: "warning", title: "Cannot reload sbt projects" });
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification.mock.calls[1]).toEqual(["Cannot reload sbt projects", "1 more notification", false]);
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
                muted: JSON.parse(value) as unknown[],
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

    expect(settingsSet).toHaveBeenCalledWith(
      "global",
      "notifications.muted",
      JSON.stringify([{ id: "k1", title: "t", verbatim: false }]),
    );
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

    expect(settingsSet).toHaveBeenCalledWith(
      "global",
      "notifications.muted",
      JSON.stringify([{ id: "No key notice", title: "No key notice", verbatim: false }]),
    );
    const id = notify({ level: "warning", title: "No key notice" });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toBeUndefined();
  });

  it("mutes by the mute id, which does not replace earlier notifications", async () => {
    setNotifications({ balloons: true });
    const send = (muteId: string, body: string) => notify({ muteId, level: "info", title: "Done", body });
    const ids = [send("one", "a"), send("one", "b"), send("two", "c")];
    const shown = () => useNotifications.getState().items.filter((x) => ids.includes(x.id) && x.balloon);
    expect(shown()).toHaveLength(3);

    await suppressKey({ muteId: "one", title: "Done" });

    expect(shown().map((x) => x.body)).toEqual(["c"]);
    const after = [send("one", "d"), send("two", "e")];
    expect(after.map((id) => useNotifications.getState().items.some((x) => x.id === id))).toEqual([false, true]);
  });

  it("still pops up a muted notification when userInitiated is true", async () => {
    setNotifications({ balloons: true, muted: [{ id: "k1", title: "t" }] });
    const id = notify({ key: "k1", level: "error", title: "Command failed", userInitiated: true });
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({ balloon: true });
  });

  it("does not offer Don't Show Again for an already muted notification", () => {
    setNotifications({ balloons: true, muted: [{ id: "k1", title: "t" }] });
    expect(canSuppress({ level: "info", group: "system", key: "k1", title: "t" })).toBe(false);
    expect(canSuppress({ level: "info", group: "system", key: "k2", title: "t" })).toBe(true);
  });

  it("does not offer Don't Show Again for the result of the user's own command", () => {
    const n = { level: "info", group: "vcs", title: "2 files updated in 1 commit" } as const;
    const offered = (id: number) => canSuppress(useNotifications.getState().items.find((x) => x.id === id)!);
    expect(offered(notify({ ...n, key: "updated", userInitiated: true }))).toBe(false);
    expect(offered(notify({ ...n, key: "background" }))).toBe(true);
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

  it("keeps the muted notification's title and text mode, replacing an earlier entry", async () => {
    setNotifications({
      balloons: true,
      muted: [
        { id: "k1", title: "old" },
        { id: "a", title: "A" },
      ],
    });
    await suppressKey({ key: "k1", title: "Plugin says hi", verbatim: true });
    expect(settingsSet).toHaveBeenCalledWith(
      "global",
      "notifications.muted",
      JSON.stringify([
        { id: "a", title: "A", verbatim: false },
        { id: "k1", title: "Plugin says hi", verbatim: true },
      ]),
    );
  });

  describe("in one project", () => {
    const openProject = (root: string | null) =>
      useProject.setState({ project: root === null ? null : ({ root, name: "p" } as never) });
    const shown = (id: number) => useNotifications.getState().items.some((x) => x.id === id);

    beforeEach(() => {
      localStorage.clear();
      setNotifications({ balloons: true, muted: [] });
      openProject("/work/a");
    });

    afterEach(() => {
      localStorage.clear();
      openProject(null);
    });

    it("mutes the notification there only, without touching the settings files", () => {
      const first = notify({ key: "k1", level: "info", title: "t" });
      suppressKeyInProject({ key: "k1", title: "t" });
      expect(settingsSet).not.toHaveBeenCalled();
      // The balloon closes; the tool window keeps the entry.
      expect(useNotifications.getState().items.find((x) => x.id === first)).toMatchObject({ balloon: false });

      expect(shown(notify({ key: "k1", level: "info", title: "t" }))).toBe(false);
      expect(shown(notify({ key: "k2", level: "info", title: "other" }))).toBe(true);
      expect(shown(notify({ key: "k1", level: "info", title: "t", userInitiated: true }))).toBe(true);

      openProject("/work/b");
      expect(shown(notify({ key: "k1", level: "info", title: "t" }))).toBe(true);
      openProject("/work/a");
      expect(isMuted({ key: "k1" })).toBe(true);
    });

    it("lists what is muted and restores it", () => {
      suppressKeyInProject({ key: "k2", title: "Plugin says hi", verbatim: true });
      suppressKeyInProject({ title: "No key notice" });
      expect(projectMutedNotifications("/work/a")).toEqual([
        { id: "k2", title: "Plugin says hi", verbatim: true },
        { id: "No key notice", title: "No key notice", verbatim: false },
      ]);
      expect(projectMutedNotifications("/work/b")).toEqual([]);

      expect(restoreInProject("/work/a", new Set(["k2"])).map((m) => m.id)).toEqual(["No key notice"]);
      expect(isMuted({ key: "k2" })).toBe(false);
      restoreInProject("/work/a", new Set(["No key notice"]));
      expect(localStorage.length).toBe(0);
    });

    it("ignores unreadable stored data", () => {
      suppressKeyInProject({ key: "k1", title: "t" });
      const key = localStorage.key(0)!;
      for (const raw of ["{", "null", '{"id":"k1"}', '[null,1,{"title":"x"},{"id":2}]']) {
        localStorage.setItem(key, raw);
        expect(projectMutedNotifications("/work/a")).toEqual([]);
      }
    });

    it("is offered with a project open, but not for app-wide updates", () => {
      expect(canSuppressInProject({ level: "info", group: "system", key: "k1" })).toBe(true);
      expect(canSuppressInProject({ level: "error", group: "system", key: "k1" })).toBe(false);
      expect(canSuppressInProject({ level: "info", group: "updates", key: "app.update" })).toBe(false);
      suppressKeyInProject({ key: "k1", title: "t" });
      expect(canSuppressInProject({ level: "info", group: "system", key: "k1" })).toBe(false);
      openProject(null);
      expect(canSuppressInProject({ level: "info", group: "system", key: "k2" })).toBe(false);
    });
  });
});
