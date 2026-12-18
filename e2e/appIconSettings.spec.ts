import { expect, test } from "./fixtures";

const svg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`);

test("App icon offers the official icons and the user's own SVGs", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const search = dialog.getByRole("textbox", { name: "Search settings" });
  await search.fill("App icon");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).click();
  await search.clear();

  const icons = dialog.getByRole("radiogroup", { name: "App icon", exact: true });
  await expect(icons.getByRole("radio", { name: "Default", exact: true })).toBeChecked();
  const follow = dialog.getByRole("checkbox", { name: "Follow the light and dark mode of the OS", exact: true });
  const variants = icons.locator("label", { hasText: "Default" }).locator("img");
  await expect(variants).toHaveCount(1);
  await follow.check();
  await expect(variants).toHaveCount(2);
  await icons.getByRole("radio", { name: "Default", exact: true }).focus();
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowRight");
  await expect(icons.getByRole("radio", { name: "Custom", exact: true })).toBeChecked();

  // A custom icon has a file per mode instead of the switch.
  await expect(follow).toHaveCount(0);
  const [light, dark] = [0, 1].map((i) => dialog.locator('input[type="file"]').nth(i));
  const preview = icons.locator("label", { hasText: "Custom" }).locator("img");
  await light!.setInputFiles({ name: "a.svg", mimeType: "image/svg+xml", buffer: svg('<image href="a.png"/>') });
  await expect(dialog.getByText("The SVG must contain vector shapes only")).toBeVisible();
  await expect(preview).toHaveCount(0);
  // Drawing to a canvas must work in every engine, or the icon could not be rendered.
  await light!.setInputFiles({
    name: "a.svg",
    mimeType: "image/svg+xml",
    buffer: svg('<circle cx="5" cy="5" r="4"/>'),
  });
  await expect(preview).toHaveCount(1);
  await dark!.setInputFiles({
    name: "b.svg",
    mimeType: "image/svg+xml",
    buffer: svg('<circle cx="5" cy="5" r="4" fill="#fc3"/>'),
  });
  await expect(preview).toHaveCount(2);

  await page.setViewportSize({ width: 520, height: 800 });
  for (const radio of await icons.locator("label").all()) {
    await radio.scrollIntoViewIfNeeded();
    await expect(radio).toBeInViewport({ ratio: 1 });
  }
});
