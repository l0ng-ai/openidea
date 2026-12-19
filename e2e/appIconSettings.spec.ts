import { expect, test } from "./fixtures";

const file = (body: string) => ({
  name: "a.svg",
  mimeType: "image/svg+xml",
  buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${body}</svg>`),
});

test("App icon previews the user's own SVG and resets to the installed icon", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const search = dialog.getByRole("textbox", { name: "Search settings" });
  await search.fill("App icon");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).click();
  await search.clear();

  const choose = dialog.getByRole("button", { name: "Choose SVG…", exact: true });
  const reset = choose.locator("..").getByRole("button", { name: "Reset", exact: true });
  const preview = choose.locator("..").locator("img");
  const input = choose.locator("..").locator('input[type="file"]');
  const installed = (await preview.getAttribute("src"))!;
  await expect(reset).toHaveCount(0);

  await input.setInputFiles(file('<image href="a.png"/>'));
  await expect(dialog.getByText("The SVG must contain vector shapes only")).toBeVisible();
  await expect(preview).toHaveAttribute("src", installed);
  // Drawing to a canvas must work in every engine, or the icon could not be rendered.
  await input.setInputFiles(file('<circle cx="5" cy="5" r="4"/>'));
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(dialog.getByText("Shown in the Dock or taskbar while OpenIDEA is running")).toBeVisible();

  await page.setViewportSize({ width: 520, height: 800 });
  for (const button of [choose, reset]) {
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await reset.focus();
  await page.keyboard.press("Enter");
  await expect(preview).toHaveAttribute("src", installed);
  await expect(reset).toHaveCount(0);
  await expect(choose).toBeFocused();
});
