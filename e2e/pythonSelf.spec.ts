import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PATH = "/dev/acme-api/scripts/shapes.py";
const CLASS = "class Square:\n    side = 2\n";

/** Replaces the text and types a method below the class attribute. */
async function typeMethod(page: Page, keys: string) {
  await page.evaluate(
    async ({ path, text }) => {
      const backend = "/src/editor/core/backend.ts";
      const files = (await import(/* @vite-ignore */ backend)).docBackend().files;
      if (!files.has(path)) files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(path, { focus: true });
    },
    { path: PATH, text: CLASS },
  );
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(CLASS + "    ");
  await page.keyboard.type(keys);
  return editor.locator(".cm-line").nth(2);
}

test("typing ( after a method's name adds self, unless Smart Keys turns it off", async ({ workbench: page }) => {
  await expect(await typeMethod(page, "def area(")).toHaveText("    def area(self)");
  await page.keyboard.type(", scale):");
  await expect(page.locator(".cm-line").nth(2)).toHaveText("    def area(self, scale):");
  await expect(await typeMethod(page, "def area(self):")).toHaveText("    def area(self):");

  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("textbox", { name: "Search settings" }).fill("Smart Keys");
  await dialog.getByRole("treeitem", { name: "Smart Keys", exact: true }).click();
  const option = dialog
    .getByRole("region", { name: "Python", exact: true })
    .getByRole("checkbox", { name: "Insert 'self' when defining a method", exact: true });
  await expect(option).toBeChecked();
  await option.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect(await typeMethod(page, "def area(")).toHaveText("    def area()");
});
