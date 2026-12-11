import { expect, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 402, height: 874 } });

test("phone Settings gives the Font options and preview a usable height", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "phone");
  const settingsButton = page.getByRole("button", { name: "Settings", exact: true });
  await settingsButton.tap();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  const fontItem = dialog.getByRole("treeitem", { name: "Font", exact: true });
  await fontItem.tap();
  const options = dialog.getByRole("region", { name: "Font options" });
  const preview = dialog.getByRole("textbox", { name: "Font preview" });
  await expect(options).toBeVisible();
  await expect(preview).toBeVisible();
  expect((await options.boundingBox())!.height).toBeGreaterThan(140);
  expect((await preview.boundingBox())!.height).toBeGreaterThan(140);
  await expect(options.getByRole("combobox", { name: "Font", exact: true })).toBeInViewport();
  await dialog.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(fontItem).toBeVisible();
});

test("Android Back closes a settings sub-page before closing the sheet", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  await dialog.getByRole("treeitem", { name: "Font", exact: true }).tap();
  await expect(dialog.getByRole("region", { name: "Font options" })).toBeVisible();
  const back = () =>
    page.evaluate(() => window.dispatchEvent(new Event("openidea:android-back", { cancelable: true })));
  expect(await back()).toBe(false);
  await expect(dialog.getByRole("treeitem", { name: "Font", exact: true })).toBeVisible();
  expect(await back()).toBe(false);
  await expect(dialog).toHaveCount(0);
});
