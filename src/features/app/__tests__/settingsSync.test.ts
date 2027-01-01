import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Map<string, () => void>();
const settingsSyncNow = vi.fn();
const settingsSyncHasLocalChanges = vi.fn();
const pluginMarket = vi.fn();
const pickItems = vi.fn();

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: (type: string, handler: () => void) => {
      listeners.set(type, handler);
      return () => listeners.delete(type);
    },
    commands: {
      ...actual.commands,
      settingsSyncNow,
      settingsSyncHasLocalChanges,
      pluginMarket,
      pluginList: () => Promise.resolve({ status: "ok", data: { plugins: [] } }),
    },
  };
});

vi.mock("@/workbench/inputDialogs", () => ({ pickItems }));
const ask = vi.fn();
vi.mock("@/workbench/messages", () => ({ ask }));

const {
  claimAutoSync,
  installAutoSync,
  markPluginsHandled,
  offerPlugins,
  pendingPlugins,
  settingsSyncActions,
  syncedStorage,
  writeSyncedStorage,
} = await import("../settingsSync");
const { provideNotificationService } = await import("@/workbench/contributions");
const { useProject } = await import("@/platform/project");

describe("Settings Sync storage", () => {
  it("splits IDE state by category and keeps project-scoped entries out", () => {
    expect(
      syncedStorage({
        "openidea.liveTemplates.v1": "[]",
        "openidea.emmet.settings": '{"enabled":true}',
        "openidea.fileTemplates.v1.project:/p": "{}",
        "openidea.macros.v1": "{}",
        "openidea.projectTree.options": "{}",
      }),
    ).toEqual({
      templates: { "openidea.liveTemplates.v1": "[]", "openidea.emmet.settings": '{"enabled":true}' },
      macros: { "openidea.macros.v1": "{}" },
      ui: { "openidea.projectTree.options": "{}" },
    });
  });

  it("replaces only the changed categories and never writes other keys", () => {
    localStorage.clear();
    localStorage.setItem("openidea.macros.v1", "old");
    localStorage.setItem("openidea.postfix.v1", "mine");
    localStorage.setItem("openidea.projectTree.options", "gone");
    const sent = syncedStorage();
    writeSyncedStorage(
      { ui: { "openidea.vim.v1": "on", "openidea.recentProjects": "x" }, macros: { "openidea.macros.v1": "new" } },
      sent,
      localStorage,
    );
    expect(localStorage.getItem("openidea.macros.v1")).toBe("new");
    expect(localStorage.getItem("openidea.postfix.v1")).toBe("mine");
    expect(localStorage.getItem("openidea.projectTree.options")).toBeNull();
    expect(localStorage.getItem("openidea.vim.v1")).toBe("on");
    expect(localStorage.getItem("openidea.recentProjects")).toBeNull();
  });

  it("keeps what changed here while the sync ran", () => {
    localStorage.clear();
    localStorage.setItem("openidea.toolWindowLayouts.v1", "before");
    localStorage.setItem("openidea.projectTree.options", "before");
    const sent = syncedStorage();
    localStorage.setItem("openidea.toolWindowLayouts.v1", "edited during the sync");
    localStorage.setItem("openidea.vim.v1", "added during the sync");
    writeSyncedStorage(
      { ui: { "openidea.toolWindowLayouts.v1": "remote", "openidea.vim.v1": "remote" } },
      sent,
      localStorage,
    );
    expect(localStorage.getItem("openidea.toolWindowLayouts.v1")).toBe("edited during the sync");
    expect(localStorage.getItem("openidea.vim.v1")).toBe("added during the sync");
    expect(localStorage.getItem("openidea.projectTree.options")).toBeNull();
  });
});

describe("automatic Settings Sync", () => {
  it("runs once for windows that ask at about the same time", () => {
    localStorage.clear();
    expect(claimAutoSync(60_000, 1_000_000)).toBe(true);
    expect(claimAutoSync(60_000, 1_030_000)).toBe(false);
    expect(claimAutoSync(5_000, 1_036_000)).toBe(true);
    expect(claimAutoSync(5_000, 1_038_000)).toBe(false);
    // The clock went back: the stored time is ahead, and expired.
    expect(claimAutoSync(60_000, 900_000)).toBe(true);
  });

  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const synced = {
    result: { needsChoice: false, overwritten: [], settingsChanged: false, storage: {}, pluginsElsewhere: {} },
    settings: null,
  };
  let dispose = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    settingsSyncNow.mockReset().mockImplementation(() => ok(synced));
    settingsSyncHasLocalChanges.mockReset().mockImplementation(() => ok(true));
    useProject.setState({
      settings: { settingsSync: { repository: "git@example.test:me/s.git", auto: true } } as never,
    });
  });
  afterEach(() => {
    dispose();
    vi.useRealTimers();
  });

  it("syncs once on startup and 30 seconds after the last change, without asking for credentials", async () => {
    dispose = installAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
    expect(settingsSyncNow.mock.calls[0]?.[2]).toBe(false);
    useProject.setState({});
    await vi.advanceTimersByTimeAsync(0);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);

    listeners.get("settingsChanged")!();
    await vi.advanceTimersByTimeAsync(20_000);
    listeners.get("settingsChanged")!();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settingsSyncNow).toHaveBeenCalledTimes(2);
  });

  it("stays off the network when nothing that syncs changed", async () => {
    dispose = installAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    settingsSyncHasLocalChanges.mockImplementation(() => ok(false));
    listeners.get("settingsChanged")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settingsSyncHasLocalChanges).toHaveBeenCalledTimes(1);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
  });

  it("gates a WebDAV auto sync on the server URL, not the git repository", async () => {
    useProject.setState({
      settings: {
        settingsSync: { backend: "webdav", repository: "git@example.test:me/s.git", webdavUrl: "  ", auto: true },
      } as never,
    });
    dispose = installAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(settingsSyncNow).not.toHaveBeenCalled();

    useProject.setState({
      settings: {
        settingsSync: { backend: "webdav", webdavUrl: "https://dav.example.test/dav/openidea", auto: true },
      } as never,
    });
    listeners.get("settingsChanged")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
  });

  it("answers the first-sync question about the repository it named", async () => {
    vi.useRealTimers();
    const asked = { ...synced, result: { ...synced.result, needsChoice: true, target: "git first.git" } };
    settingsSyncNow.mockImplementationOnce(() => ok(asked));
    ask.mockResolvedValueOnce({ button: "replaceRemote" });
    await settingsSyncActions()[0]!.run({ ctx: {} } as never);
    expect(settingsSyncNow).toHaveBeenCalledTimes(2);
    expect(settingsSyncNow.mock.calls[0]?.[1]).toBeNull();
    expect(settingsSyncNow.mock.calls[1]?.[1]).toEqual({ mode: "replaceRemote", target: "git first.git" });
  });

  it("syncs again after a sync that was running when the settings changed", async () => {
    let finish = () => {};
    settingsSyncNow.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ status: "ok", data: synced }))),
    );
    dispose = installAutoSync();
    await vi.advanceTimersByTimeAsync(0);
    listeners.get("settingsChanged")!();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(settingsSyncNow).toHaveBeenCalledTimes(2);
  });
});

describe("overwriting settings", () => {
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const synced = {
    result: { needsChoice: false, overwritten: [], settingsChanged: false, storage: {}, pluginsElsewhere: {} },
    settings: null,
  };
  const action = (id: string) => settingsSyncActions().find((a) => a.id === id)!;

  beforeEach(() => {
    localStorage.clear();
    settingsSyncNow.mockReset().mockImplementation(() => ok(synced));
    ask.mockReset();
  });

  it("asks what the overwrite drops, then syncs in that direction against the current repository", async () => {
    ask.mockResolvedValueOnce({ button: "ok" });
    await action("file.syncSettingsReplaceLocal").run({ ctx: {} } as never);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].focusCancel).toBe(true);
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
    expect(settingsSyncNow.mock.calls[0]?.[1]).toEqual({ mode: "replaceLocal", target: "" });
    expect(settingsSyncNow.mock.calls[0]?.[2]).toBe(true);

    ask.mockResolvedValueOnce({ button: "ok" });
    await action("file.syncSettingsReplaceRemote").run({ ctx: {} } as never);
    expect(settingsSyncNow.mock.calls[1]?.[1]).toEqual({ mode: "replaceRemote", target: "" });
  });

  it("syncs nothing when the confirmation is cancelled", async () => {
    ask.mockResolvedValueOnce({ button: "cancel" });
    await action("file.syncSettingsReplaceRemote").run({ ctx: {} } as never);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(settingsSyncNow).not.toHaveBeenCalled();
  });

  it("skips the prompt when the caller already confirmed in its own window", async () => {
    await action("file.syncSettingsReplaceLocal").run({ ctx: {}, arg: true } as never);
    expect(ask).not.toHaveBeenCalled();
    expect(settingsSyncNow).toHaveBeenCalledTimes(1);
    expect(settingsSyncNow.mock.calls[0]?.[1]).toEqual({ mode: "replaceLocal", target: "" });

    await action("file.syncSettingsReplaceRemote").run({ ctx: {}, arg: true } as never);
    expect(ask).not.toHaveBeenCalled();
    expect(settingsSyncNow.mock.calls[1]?.[1]).toEqual({ mode: "replaceRemote", target: "" });
  });
});

describe("plugins from other computers", () => {
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const entry = (id: string, name: string, over: object = {}) => ({
    id,
    name,
    compatible: true,
    installed: null,
    ...over,
  });
  const notified: Array<{ body?: unknown; actions?: Array<{ label: string; run: () => void }> }> = [];

  beforeEach(() => {
    localStorage.clear();
    notified.length = 0;
    pickItems.mockReset();
    provideNotificationService({ notify: (n) => void notified.push(n) });
    pluginMarket
      .mockReset()
      .mockImplementation(() =>
        ok([
          entry("a.one", "One"),
          entry("a.old", "Old", { compatible: false }),
          entry("a.here", "Here", { installed: "1.0.0" }),
        ]),
      );
  });

  it("lists what can be installed under the marketplace's names, and keeps it pending until answered", async () => {
    const elsewhere = ["a.one", "a.old", "a.here", "a.unknown"];
    await offerPlugins(elsewhere, false);
    expect(notified).toHaveLength(1);
    expect(String(notified[0]?.body)).toContain("One");
    // Closing or losing the notification answers nothing.
    await offerPlugins(elsewhere, false);
    expect(notified).toHaveLength(2);
    expect(pendingPlugins(elsewhere)).toEqual(elsewhere);
    // An automatic sync doesn't repeat the same offer.
    await offerPlugins(elsewhere, true);
    expect(notified).toHaveLength(2);

    // Cancelling the list answers nothing either.
    pickItems.mockResolvedValueOnce(null);
    notified[1]?.actions?.[0]?.run();
    await vi.waitFor(() => expect(pickItems).toHaveBeenCalledTimes(1));
    expect(pickItems.mock.calls[0]?.[0].items).toEqual([{ key: "a.one", label: "One (a.one)" }]);
    expect(pendingPlugins(["a.one"])).toEqual(["a.one"]);

    notified[1]?.actions?.[1]?.run();
    expect(pendingPlugins(elsewhere)).toEqual(["a.old", "a.here", "a.unknown"]);
    await offerPlugins(elsewhere, false);
    expect(notified).toHaveLength(2);
  });

  it("declines what was left unpicked and keeps a picked plugin pending until it is installed", async () => {
    pluginMarket.mockImplementation(() => ok([entry("b.one", "One"), entry("b.two", "Two")]));
    await offerPlugins(["b.one", "b.two"], false);
    pickItems.mockResolvedValueOnce(["b.two"]);
    notified[0]?.actions?.[0]?.run();
    await vi.waitFor(() => expect(pendingPlugins(["b.one", "b.two"])).toEqual(["b.two"]));
  });

  it("falls back to the cached listing, and an empty one answers nothing", async () => {
    pluginMarket.mockImplementation((refresh: boolean) =>
      refresh ? Promise.reject(new Error("offline")) : ok([entry("c.one", "One")]),
    );
    await offerPlugins(["c.one"], false);
    expect(notified).toHaveLength(1);
    pluginMarket.mockImplementation(() => ok([]));
    await offerPlugins(["c.one"], false);
    expect(notified).toHaveLength(1);
    expect(pendingPlugins(["c.one"])).toEqual(["c.one"]);
  });

  it("never offers a handled plugin again", () => {
    markPluginsHandled(["d.one"]);
    expect(pendingPlugins(["d.one", "d.two"])).toEqual(["d.two"]);
  });
});
