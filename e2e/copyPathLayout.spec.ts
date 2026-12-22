import type { Locator } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

async function popupBox(popup: Locator) {
  await expect(popup).toHaveAttribute("data-positioned", "true");
  await popup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  return (await popup.boundingBox())!;
}

test("Copy Path/Reference keeps its preview and shortcut visible and can be resized", async ({
  workbench: page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const editor = await openFromTree(page, "build.gradle.kts");
  await editor.locator(".cm-content").press("Meta+Shift+C");

  const popup = page.getByRole("dialog", { name: "Copy Path/Reference…" });
  const absolute = popup.getByRole("option", { name: /^Absolute Path(?! with)/ });
  const preview = absolute.locator('[title$="/build.gradle.kts"]');
  const shortcut = absolute.getByText(/⌘/);
  await expect(preview).toBeVisible();
  await expect(popup).toHaveCSS("width", "500px");
  await expect(shortcut).toBeVisible();
  const previewBox = (await preview.boundingBox())!;
  const shortcutBox = (await shortcut.boundingBox())!;
  expect(shortcutBox.x + shortcutBox.width).toBeLessThan(previewBox.x);
  await expect(preview).toHaveCSS("font-size", "13px");

  const handle = popup.getByRole("separator", { name: "Resize" });
  const height = (await popup.boundingBox())!.height;
  const corner = (await handle.boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + 125, corner.y + 25, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await handle.boundingBox())!.x + corner.width / 2).toBeCloseTo(corner.x + 125, 0);
  await expect.poll(async () => (await popup.boundingBox())!.height).toBeGreaterThan(height + 10);

  await page.setViewportSize({ width: 440, height: 660 });
  await expect(popup).toBeInViewport({ ratio: 1 });
  await expect(shortcut).toBeInViewport({ ratio: 1 });
  await expect(preview).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 720, height: 220 });
  await expect(popup).toBeInViewport({ ratio: 1 });
  const path = await preview.getAttribute("title");
  await page.keyboard.type("absolute");
  await expect(absolute).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(popup).toBeHidden();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(path);
});

test("Copy Path/Reference… in the Project view previews what each row copies", async ({ workbench: page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("treeitem", { name: "build.gradle.kts" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Path/Reference…" }).click();

  const popup = page.getByRole("dialog", { name: "Copy Path/Reference…" });
  const name = popup.getByRole("option", { name: /^File Name/ });
  await expect(name.locator('[title="build.gradle.kts"]')).toBeVisible();
  await expect(popup.getByRole("option", { name: /^Path From Content Root/ })).toBeVisible();
  await page.keyboard.type("file name");
  await expect(name).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(popup).toBeHidden();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("build.gradle.kts");
});

test("Copy Path/Reference… in the active editor stays at a fixed top-centre position", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  const popup = page.getByRole("dialog", { name: "Copy Path/Reference…" });
  const tab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "build.gradle.kts" });
  const lines = editor.locator(".cm-line");

  await lines.nth(1).click();
  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Path/Reference…" }).click();
  await expect(
    popup.getByRole("option", { name: /^Absolute Path with line number/ }).locator('[title$=":2"]'),
  ).toBeVisible();
  const fromMenu = await popupBox(popup);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();

  await lines.nth(17).click();
  await editor.locator(".cm-content").press("Meta+Shift+C");
  await expect(
    popup.getByRole("option", { name: /^Absolute Path with line number/ }).locator('[title$=":18"]'),
  ).toBeVisible();
  const fromShortcut = await popupBox(popup);

  const { width, height } = page.viewportSize()!;
  expect(Math.abs(fromShortcut.x - fromMenu.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(fromShortcut.y - fromMenu.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(fromMenu.x + fromMenu.width / 2 - width / 2)).toBeLessThanOrEqual(1);
  expect(fromMenu.y).toBeLessThan(height / 3);
});
