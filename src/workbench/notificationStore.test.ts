import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/platform/i18n";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { installNotifyEvents, notify, useNotifications } from "./notificationStore";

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
    const id = notify({ level: "warning", title: "Dependencies changed since the last install", system: false });
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification).not.toHaveBeenCalled();
    expect(useNotifications.getState().items.find((x) => x.id === id)).toMatchObject({ balloon: true, read: false });
  });

  it("falls back to the count alone when a balloon has no body", () => {
    notify({ level: "warning", title: "Cannot reload Maven projects" });
    notify({ level: "warning", title: "Cannot reload Gradle projects" });
    notify({ level: "warning", title: "Cannot reload sbt projects" });
    vi.advanceTimersByTime(3000);
    expect(showSystemNotification.mock.calls[1]).toEqual(["Cannot reload sbt projects", "1 more notification"]);
  });
});

describe("backend warnings in the UI language", () => {
  afterEach(() => setLocale("en"));

  it("translates the Go source tree warning and keeps its values", async () => {
    await setLocale("zh");
    const uninstall = installNotifyEvents();
    emitLocalIdeEvent({
      type: "notify",
      level: "warning",
      title: "Go source tree analysis unavailable",
      body: "The Go source tree /src/my go needs Go 1.26 or newer, but the SDK /sdk/go1.25.8 is Go 1.25.8. Choose another SDK in Settings › Languages & Frameworks › Go.",
    });
    uninstall();
    const shown = useNotifications.getState().items.find((n) => n.level === "warning")!;
    expect(shown.title).toBe("无法分析 Go 源码树");
    expect(shown.body).toBe(
      "Go 源码树 /src/my go 需要 Go 1.26 或更高版本，但 SDK /sdk/go1.25.8 的版本是 Go 1.25.8。请在“设置 › 语言和框架 › Go”中选择其他 SDK。",
    );
  });
});
