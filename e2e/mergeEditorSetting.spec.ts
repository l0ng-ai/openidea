import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const PLUGIN = "test.merge-editor";
const evidence = process.env.SETTINGS_EVIDENCE;

declare global {
  interface Window {
    __unregisterMergeEditor?: () => void;
  }
}

/** Settings persisted as `vcs.mergeEditor`, with `chosen` as the global value. */
async function stubSettings(page: Page, chosen: string) {
  await page.evaluate((chosen) => {
    const global = { mergeEditor: chosen };
    const effective = () => ({ vcs: { ...global } });
    const handlers = window.__ipc.handlers;
    handlers.settings_get_global = effective;
    handlers.settings_get = effective;
    handlers.settings_set = ({ key, value }) => {
      // Switching themes for the evidence screenshots writes `appearance.theme`.
      if (key === "vcs.mergeEditor") global.mergeEditor = JSON.parse(String(value));
      return effective();
    };
  }, chosen);
}

/** The fixture plugin's `[[contributes.mergeEditor]]`, projected as the plugin host would. */
async function enableFixture(page: Page) {
  await page.evaluate(async (pluginId) => {
    const module = "/src/features/plugins/projection.ts";
    const { uiPoint } = await import(/* @vite-ignore */ module);
    window.__unregisterMergeEditor = uiPoint("mergeEditor").project(
      { pluginId, point: "mergeEditor", key: "open", decl: { command: "open" } },
      { plugin: { id: pluginId, name: "Merge Editor Fixture" } },
    );
  }, PLUGIN);
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate(async (theme) => {
    const themePath = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ themePath)).setTheme(theme);
  }, theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function openConfirmation(page: Page) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const search = dialog.getByRole("textbox", { name: "Search settings" });
  await search.fill("Merge editor");
  await dialog.getByRole("treeitem", { name: "Confirmation", exact: true }).click();
  await search.clear();
  return dialog;
}

async function mergeEditorWrites(page: Page) {
  return (await ipcCalls(page, "settings_set")).filter((c) => c.key === "vcs.mergeEditor");
}

async function shoot(page: Page, name: string) {
  if (!evidence) return;
  for (const theme of ["light", "dark"] as const) {
    await setTheme(page, theme);
    await page.screenshot({ path: `${evidence}/${name}-${theme}.png`, animations: "disabled" });
  }
  await setTheme(page, "light");
}

test("the merge editor setting lists enabled plugins and keeps Built-in until one is chosen", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1120, height: 740 });
  await stubDesktop(page);
  await stubSettings(page, "");
  await enableFixture(page);
  const dialog = await openConfirmation(page);
  const select = dialog.getByRole("button", { name: "Merge editor", exact: true });
  await expect(select).toHaveText("Built-in");
  await select.scrollIntoViewIfNeeded();
  await shoot(page, "merge-editor-setting");

  await select.press("Enter");
  const list = page.getByRole("listbox", { name: "Merge editor", exact: true });
  await expect(list.getByRole("option")).toHaveText(["Built-in", "Merge Editor Fixture"]);
  await shoot(page, "merge-editor-options");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(select).toHaveText("Merge Editor Fixture");

  expect(await mergeEditorWrites(page)).toEqual([]);
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect
    .poll(() => mergeEditorWrites(page))
    .toEqual([{ scope: "global", key: "vcs.mergeEditor", value: JSON.stringify(PLUGIN) }]);
});

test("a chosen merge editor whose plugin is gone shows as not available", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1120, height: 740 });
  await stubDesktop(page);
  await stubSettings(page, PLUGIN);
  await enableFixture(page);
  await page.evaluate(() => window.__unregisterMergeEditor?.());
  const dialog = await openConfirmation(page);
  const select = dialog.getByRole("button", { name: "Merge editor", exact: true });
  await expect(select).toHaveText(PLUGIN);
  await select.scrollIntoViewIfNeeded();
  await select.press("Enter");
  const list = page.getByRole("listbox", { name: "Merge editor", exact: true });
  await expect(list.getByRole("option", { name: "Built-in", exact: true })).toBeEnabled();
  const missing = list.getByRole("option", { name: new RegExp(PLUGIN.replace(".", "\\.")) });
  await expect(missing).toContainText("Not available");
  // Not selectable: Select marks the option's content aria-disabled.
  await expect(missing.locator('[aria-disabled="true"]')).toBeVisible();
  await shoot(page, "merge-editor-not-available");
});
