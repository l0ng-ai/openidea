import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

const showContextMenu = (page: Page) =>
  page.evaluate(async () => {
    const path = "/src/platform/actions.ts";
    (await import(/* @vite-ignore */ path)).executeAction("edit.showContextMenu");
  });

test("Show Context Menu opens the menu of the selected file and of the editor at the caret", async ({
  workbench: page,
}) => {
  const file = page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: "settings.gradle.kts" });
  await file.click();
  await showContextMenu(page);
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: /^Delete…/ })).toBeVisible();
  const row = (await file.boundingBox())!;
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThan(row.x);
  expect(box.x).toBeLessThan(row.x + row.width);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await file.dblclick();
  const content = page.locator(".cm-content").first();
  await expect(content).toBeFocused();
  await showContextMenu(page);
  await expect(menu.getByRole("menuitem", { name: /^Paste/ })).toBeVisible();
});
