import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

async function openLogcatWithLines(page: Page) {
  await page.evaluate(async () => {
    const tauriWindow = window as unknown as {
      __TAURI_INTERNALS__?: {
        transformCallback: () => number;
        invoke: (cmd: string) => Promise<unknown>;
      };
    };
    tauriWindow.__TAURI_INTERNALS__ ??= {
      transformCallback: () => 1,
      invoke: async () => {
        throw new Error("Tauri IPC unavailable in browser E2E");
      },
    };
    const ipcPath = "/src/platform/ipc.ts";
    const contribPath = "/src/workbench/contributions.ts";
    const storePath = "/src/features/logcat/store.ts";
    const { commands } = await import(ipcPath);
    const { toolWindowService } = await import(contribPath);
    const { setDevices, useLogcat } = await import(storePath);

    commands.androidDevices = async () => ({
      status: "ok",
      data: [{ serial: "emulator-5554", state: "device", model: "Pixel_8" }],
    });
    commands.iosBootedSimulators = async () => ({ status: "ok", data: [] });
    commands.androidLogcat = async (
      _request: number,
      _serial: string,
      _clear: boolean,
      channel: { onmessage: (batch: unknown[]) => void },
    ) => {
      queueMicrotask(() => {
        channel.onmessage([
          {
            time: "11-04 12:52:39.123",
            pid: 101,
            tid: 101,
            level: "info",
            tag: "GlideLoader",
            message: "loaded avatar image",
            processName: "com.example.app",
          },
          {
            time: "11-04 12:52:40.456",
            pid: 102,
            tid: 102,
            level: "error",
            tag: "OkHttp",
            message: "request timeout",
            processName: "com.example.app",
          },
        ]);
      });
      return new Promise(() => {});
    };
    commands.cancelRequest = async () => ({ status: "ok", data: null });

    setDevices([{ serial: "emulator-5554", state: "device", model: "Pixel_8" }]);
    useLogcat.setState({ serial: "emulator-5554", query: "", level: "verbose" });
    toolWindowService().show("logcat", true);
  });
}

test("Logcat filter completion and scoped Select All / Copy (#14269)", async ({ workbench: page }) => {
  await openLogcatWithLines(page);

  const filterInput = page.getByRole("textbox", { name: "Filter log lines" });
  const logPane = page.getByRole("log", { name: "Device log" });
  await expect(filterInput).toBeVisible();
  await expect(logPane).toContainText("GlideLoader");

  // 1. Typing a filter key prefix opens suggestions; Tab inserts `tag:` and lists observed tags.
  await filterInput.click();
  await filterInput.fill("ta");
  const list = page.getByRole("listbox", { name: "Filter log lines" });
  await expect(list).toBeVisible();
  await expect(list.getByRole("option", { name: /^tag:/ })).toBeVisible();

  await page.keyboard.press("Tab");
  await expect(filterInput).toHaveValue("tag:");
  await expect(list.getByRole("option", { name: /GlideLoader/ })).toBeVisible();

  await page.keyboard.type("Glide");
  await page.keyboard.press("Enter");
  await expect(filterInput).toHaveValue("tag:GlideLoader ");
  await expect(logPane).toContainText("loaded avatar image");
  await expect(logPane).not.toContainText("request timeout");

  // 2. Clearing the filter restores both rows; Select All in the log pane leaves the filter input untouched.
  await filterInput.fill("line:timeout");
  await page.keyboard.press("Enter");
  await expect(logPane).toContainText("request timeout");
  await expect(logPane).not.toContainText("loaded avatar image");

  await filterInput.fill("");
  await expect(logPane).toContainText("loaded avatar image");

  await logPane.focus();
  await page.keyboard.press("Meta+a");
  const selectionInfo = await page.evaluate(() => {
    const selection = document.getSelection();
    const log = document.querySelector('[role="log"]');
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Filter log lines"]');
    return {
      collapsed: selection?.isCollapsed ?? true,
      insideLog: Boolean(log && selection?.anchorNode && log.contains(selection.anchorNode)),
      inputSelectionLength:
        input && input.selectionStart != null && input.selectionEnd != null
          ? input.selectionEnd - input.selectionStart
          : 0,
      text: selection?.toString() ?? "",
    };
  });
  expect(selectionInfo.collapsed).toBe(false);
  expect(selectionInfo.insideLog).toBe(true);
  expect(selectionInfo.inputSelectionLength).toBe(0);
  expect(selectionInfo.text).toContain("loaded avatar image");
  expect(selectionInfo.text).toContain("request timeout");
});
