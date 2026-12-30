import { expect, test, type IpcStub } from "./fixtures";
import type { Page } from "@playwright/test";

/** Boot the real standalone Settings module, with only native window IPC simulated.
 * This checks the DOM and draft lifecycle, not the OS window manager's z-order. */
export async function stubSettingsWindow(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "userAgent", {
      get: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140",
    });
    let pinned = true;
    let next = 1;
    const callbacks = new Map<number, (message: unknown) => void>();
    const listeners: { event: string; handler: number }[] = [];
    const ipc: IpcStub = {
      handlers: {
        app_info: () => ({
          platform: "windows",
          version: "0.1.63",
          windowButtons: { left: [], right: ["minimize", "maximize", "close"] },
        }),
        window_take_settings_init: () => ({
          launch: { settingsPage: "general.system", newProjects: false },
          remote: null,
          project: null,
          globalSettings: {},
          updates: false,
        }),
        window_take_launch: () => null,
        settings_get_global: () => ({}),
        settings_get: () => ({}),
        project_current: () => null,
        remote_current: () => null,
        log_frontend: () => null,
        window_settings_pin: ({ pinned: desired }) => {
          if (typeof desired === "boolean") pinned = desired;
          return pinned;
        },
        "plugin:window|get_all_windows": () => ["settings-main", "main"],
        "plugin:window|is_focused": () => true,
      },
      calls: [],
      send(channel, message) {
        callbacks.get((channel as { id: number }).id)?.(message);
      },
      emit(event) {
        ipc.dispatch("ide://event", event);
      },
      dispatch(event, payload) {
        for (const l of listeners) {
          if (l.event === event) callbacks.get(l.handler)?.({ event, id: 0, payload });
        }
      },
    };
    window.__ipc = ipc;
    Object.defineProperty(window, "__TAURI_EVENT_PLUGIN_INTERNALS__", {
      configurable: true,
      value: { unregisterListener: () => {} },
    });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {
        metadata: {
          currentWindow: { label: "settings-main" },
          currentWebview: { label: "settings-main", windowLabel: "settings-main" },
        },
        transformCallback(cb: (message: unknown) => void) {
          const id = next++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        convertFileSrc: (path: string) => path,
        async invoke(cmd: string, args: Record<string, unknown> = {}) {
          ipc.calls.push({ cmd, args });
          if (cmd === "plugin:event|listen") {
            listeners.push({ event: args.event as string, handler: args.handler as number });
            return listeners.length;
          }
          const handler = ipc.handlers[cmd];
          if (!handler && cmd.startsWith("plugin:")) return null;
          if (!handler) throw { kind: "unavailable", message: cmd + " is not stubbed", data: null };
          return handler(args);
        },
      },
    });
  });
}

test("native Settings pin toggles minimize without losing an unsaved draft", async ({ page }) => {
  await stubSettingsWindow(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Unpin Settings" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Minimize", exact: true })).toHaveCount(0);

  await page.getByRole("treeitem", { name: "System Settings", exact: true }).click();
  const exit = page.getByRole("checkbox", { name: "Confirm before exiting the IDE" });
  const checked = await exit.isChecked();
  await exit.setChecked(!checked);
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toBeEnabled();

  await page.getByRole("button", { name: "Unpin Settings" }).click();
  await expect(page.getByRole("button", { name: "Pin Settings above IDE window" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  const minimize = page.getByRole("button", { name: "Minimize", exact: true });
  await expect(minimize).toBeVisible();
  await minimize.click();
  await expect
    .poll(() => page.evaluate(() => window.__ipc.calls.some((c) => c.cmd === "plugin:window|minimize")))
    .toBe(true);
  expect(await exit.isChecked()).toBe(!checked);
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toBeEnabled();

  await page.getByRole("button", { name: "Pin Settings above IDE window" }).click();
  await expect(page.getByRole("button", { name: "Unpin Settings" })).toHaveAttribute("aria-pressed", "true");
  await expect(minimize).toHaveCount(0);
  expect(await exit.isChecked()).toBe(!checked);
  expect(
    await page.evaluate(() =>
      window.__ipc.calls
        .filter((c) => c.cmd === "window_settings_pin" && typeof c.args.pinned === "boolean")
        .map((c) => c.args.pinned),
    ),
  ).toEqual([false, true]);
});

test("in-page Settings does not expose the native pin", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Unpin Settings" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Pin Settings above IDE window" })).toHaveCount(0);
});
