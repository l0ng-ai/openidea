import { test, expect, type Page } from "@playwright/test";

async function titleBarHeight(page: Page) {
  return page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--h-titlebar")));
}

// Reduced motion skips the opening animation, which scales the dialog while it runs.
test.use({ viewport: { width: 1200, height: 640 }, reducedMotion: "reduce" });

test("a dialog taller than the window stays below the macOS window buttons", async ({ page }) => {
  await page.goto("/e2e/dialogTitleBar.html");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(await titleBarHeight(page));
});

test("resizing by an odd number of pixels keeps the title sharp", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 910 });
  await page.goto("/e2e/dialogTitleBar.html");
  const dialog = page.getByRole("dialog");
  const title = dialog.locator("[data-dialog-titlebar] span");
  await expect(title).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const box = (await title.boundingBox())!;
  const clip = { ...box, width: 250 };
  const before = await page.screenshot({ clip });

  // The opposite corner stays put, but a half-pixel translation can blur the text.
  const start = (await dialog.boundingBox())!;
  const grip = (await dialog.locator('[data-resize="se"]').boundingBox())!;
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 41, y + 25);
  await page.mouse.up();
  const end = (await dialog.boundingBox())!;
  expect(end.width - start.width).toBe(41);
  expect(end.height - start.height).toBe(25);
  expect((await page.screenshot({ clip })).equals(before)).toBe(true);
});

test("dragging a dialog up stops below the macOS window buttons", async ({ page }) => {
  await page.goto("/e2e/dialogTitleBar.html");
  const title = page.getByRole("dialog").locator("[data-dialog-titlebar] span").last();
  const start = (await title.boundingBox())!;
  await page.mouse.move(start.x + 40, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, 0, { steps: 8 });
  await page.mouse.up();
  const box = (await page.getByRole("dialog").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(await titleBarHeight(page));
});
