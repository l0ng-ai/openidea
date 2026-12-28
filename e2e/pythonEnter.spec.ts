import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PATH = "/dev/acme-api/scripts/total.py";

/** Replaces the text with `total = price + tax` and presses Enter before `tax`. */
async function breakStatement(page: Page) {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const files = (await import(/* @vite-ignore */ backend)).docBackend().files;
    if (!files.has(path)) files.set(path, "\n");
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path, { focus: true });
  }, PATH);
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText("total = price + tax");
  for (let i = 0; i < "tax".length; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  return page.locator(".cm-line");
}

test("Enter inside an expression parenthesizes it, unless Smart Keys turns it off", async ({ workbench: page }) => {
  await expect(await breakStatement(page)).toHaveText(["total = (price +", "         tax)"]);

  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("textbox", { name: "Search settings" }).fill("Smart Keys");
  await dialog.getByRole("treeitem", { name: "Smart Keys", exact: true }).click();
  const option = dialog
    .getByRole("region", { name: "Python", exact: true })
    .getByRole("checkbox", { name: "Use parentheses instead of backslashes for breaking lines", exact: true });
  await expect(option).toBeChecked();
  await option.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect(await breakStatement(page)).toHaveText(["total = price + \\", "    tax"]);
});
