import { beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Map<string, (e: { payload: unknown }) => void>();
const emitted: Array<{ to: string; event: string; payload: unknown }> = [];
const windowLabel = { value: "main" };
const NOTIFY = "openidea://settings/notify";

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: (to: string, event: string, payload: unknown) => {
    emitted.push({ to, event, payload });
    return Promise.resolve();
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    get label() {
      return windowLabel.value;
    },
    unminimize: () => Promise.resolve(),
    show: () => Promise.resolve(),
    setFocus: () => Promise.resolve(),
    listen: (event: string, cb: (e: { payload: unknown }) => void) => {
      listeners.set(event, cb);
      return Promise.resolve(() => listeners.delete(event));
    },
  }),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, call: () => Promise.resolve(null) };
});

import { clearNotifications, dismissBalloon, notify, useNotifications } from "@/workbench/notificationStore";
import { installNotificationForwarder, installSettingsHost } from "../window/bridge";

describe("settings window notifications", () => {
  beforeEach(() => {
    listeners.clear();
    emitted.length = 0;
    clearNotifications();
    windowLabel.value = "main";
    installSettingsHost();
    windowLabel.value = "settings-main";
  });

  it("records a balloon shown in the settings window in the project window's history", () => {
    const off = installNotificationForwarder("main");
    try {
      notify({ group: "plugins", level: "info", title: "code2api", body: "令牌有效", verbatim: true, system: false });
      const sent = emitted.filter((e) => e.event === NOTIFY);
      expect(sent).toEqual([
        {
          to: "main",
          event: NOTIFY,
          payload: {
            level: "info",
            title: "code2api",
            body: "令牌有效",
            group: "plugins",
            key: undefined,
            icon: undefined,
            verbatim: true,
            suppressGroupAction: undefined,
            time: expect.any(Number),
          },
        },
      ]);
      listeners.get(NOTIFY)!.call(null, { payload: sent[0]!.payload });
      const recorded = useNotifications.getState().items.find((n) => n.title === "code2api");
      expect(recorded).toMatchObject({ body: "令牌有效", group: "plugins", logged: true, read: false, balloon: false });
    } finally {
      off();
    }
  });

  it("sends each notification once and skips what the history cannot show", () => {
    const off = installNotificationForwarder("main");
    try {
      const id = notify({ group: "plugins", level: "info", title: "asked", body: "shown here", system: false });
      notify({ group: "system", level: "info", title: "rich", body: null, system: false });
      dismissBalloon(id);
      const titles = emitted.filter((e) => e.event === NOTIFY).map((e) => (e.payload as { title: string }).title);
      expect(titles).toEqual(["asked"]);
    } finally {
      off();
    }
  });
});
