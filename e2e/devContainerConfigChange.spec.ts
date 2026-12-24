import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const FILES = [".devcontainer/Dockerfile", ".devcontainer/devcontainer.json"];

/** Opens the dev container of a folder, as Recent Projects does; its configuration has changed. */
async function open(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async (files) => {
    const remote = "/src/platform/remote.ts";
    const { connectRemote } = await import(/* @vite-ignore */ remote);
    window.__ipc.handlers.remote_devcontainer_config_change = () => ({ container: "3f1c2b9a7d4e", files });
    window.__ipc.handlers.remote_devcontainer_remove = () => null;
    window.__ipc.handlers.remote_connect = () => {
      throw { kind: "unavailable", message: "stopped here", detail: null };
    };
    void connectRemote({ kind: "devContainer", folder: "/work/demo-app", config: "" }, "/work/demo-app").catch(
      () => {},
    );
  }, FILES);
  const dialog = page.getByRole("dialog", { name: "Dev Container Configuration Changed" });
  await expect(dialog).toContainText(FILES[0]!);
  await expect(dialog).toContainText(FILES[1]!);
  return dialog;
}

test("rebuilds the container before connecting", async ({ workbench: page }) => {
  const dialog = await open(page);
  await expect(dialog.getByRole("button", { name: "Rebuild" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => ipcCalls(page, "remote_connect")).toHaveLength(1);
  expect(await ipcCalls(page, "remote_devcontainer_remove")).toEqual([
    { folder: "/work/demo-app", config: "", container: "3f1c2b9a7d4e" },
  ]);
});

test("opens the existing container as it is", async ({ workbench: page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "Open Existing Container" }).click();
  await expect.poll(() => ipcCalls(page, "remote_connect")).toHaveLength(1);
  expect(await ipcCalls(page, "remote_devcontainer_remove")).toHaveLength(0);
});

test("connects to nothing when cancelled", async ({ workbench: page }) => {
  const dialog = await open(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await ipcCalls(page, "remote_connect")).toHaveLength(0);
  expect(await ipcCalls(page, "remote_devcontainer_remove")).toHaveLength(0);
});
