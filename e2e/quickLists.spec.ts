import { expect, test } from "./fixtures";

const EVIDENCE = process.env.QUICK_LISTS_EVIDENCE;

test("creates a Quick List in Settings, binds Alt+A in Keymap, and opens and runs it from the keyboard", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });

  // Open a file so the editor is visible behind the popup when verifying shortcut invocation.
  await page.getByRole("treeitem", { name: "README.md" }).dblclick();
  await expect(page.locator(".cm-content")).toBeVisible();

  // Open Settings › Appearance & Behavior › Quick Lists.
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsPath);
    await executeAction("file.settings", "quickLists");
  });

  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Breadcrumb")).toContainText("Appearance & Behavior");
  await expect(dialog.getByLabel("Breadcrumb")).toContainText("Quick Lists");

  // Create a Quick List named "My Tools".
  const listsToolbar = dialog.getByRole("toolbar", { name: "Quick lists" });
  await listsToolbar.getByRole("button", { name: "Add" }).click();
  await dialog.getByLabel("Display name").fill("My Tools");
  await dialog.getByLabel("Description").fill("Frequently used IDE actions");

  // Add two actions separated by a separator.
  const actionsToolbar = dialog.getByRole("toolbar", { name: "Quick list actions" });
  await actionsToolbar.getByRole("button", { name: "Add Action…" }).click();
  const addDialog1 = page.getByRole("dialog", { name: "Add Action" });
  await addDialog1.getByLabel("Search actions").fill("Find in Files");
  await addDialog1
    .getByRole("option", { name: /Find in Files/ })
    .first()
    .click();
  await addDialog1.getByRole("button", { name: "OK" }).click();

  await actionsToolbar.getByRole("button", { name: "Add Separator" }).click();

  await actionsToolbar.getByRole("button", { name: "Add Action…" }).click();
  const addDialog2 = page.getByRole("dialog", { name: "Add Action" });
  await addDialog2.getByLabel("Search actions").fill("Settings…");
  await expect(addDialog2.getByRole("option").first()).toContainText("Settings…");
  await addDialog2.getByRole("button", { name: "OK" }).click();

  await expect(dialog.getByRole("listbox", { name: "Quick list actions" })).toContainText("Find in Files");
  await expect(dialog.getByRole("listbox", { name: "Quick list actions" })).toContainText("Separator");
  await expect(dialog.getByRole("listbox", { name: "Quick list actions" })).toContainText("Settings…");

  const waitAnimations = () =>
    page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.allSettled(document.getAnimations().map((a) => a.finished));
    });

  if (EVIDENCE) {
    await waitAnimations();
    await dialog.screenshot({ path: `${EVIDENCE}/after-settings-light.png` });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await waitAnimations();
    await dialog.screenshot({ path: `${EVIDENCE}/after-settings-dark.png` });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Jump straight to Keymap (staged Quick List is immediately visible before Apply) and bind Alt+A.
  await dialog.getByRole("button", { name: "Configure in Keymap…" }).click();
  await expect(dialog.getByLabel("Breadcrumb")).toContainText("Keymap");
  await dialog.getByLabel("Search actions").fill("My Tools");
  const quickListRow = dialog.getByRole("treeitem", { name: /My Tools/ });
  await expect(quickListRow).toBeVisible();
  await quickListRow.click();
  await dialog.getByRole("button", { name: "Add Keyboard Shortcut" }).click();

  const recordDialog = page.getByRole("dialog", { name: "Keyboard Shortcut" });
  await expect(recordDialog).toBeVisible();
  await page.keyboard.press("Alt+KeyA");
  await recordDialog.getByRole("button", { name: "OK" }).click();
  await expect(quickListRow).toContainText(/⌥A|Alt\+A/);

  // Apply and close Settings (saves both quickLists and keymapOverrides).
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();

  // Focus editor and press Alt+A to open the centered numbered Quick List popup.
  await page.locator(".cm-content").click();
  await page.keyboard.press("Alt+KeyA");
  const popup = page.getByRole("menu", { name: "My Tools" });
  await expect(popup).toBeVisible();
  await expect(popup.getByRole("menuitem", { name: /Find in Files/ })).toBeVisible();
  await expect(popup.getByRole("menuitem", { name: /Settings…/ })).toBeVisible();
  await expect(popup.locator('[data-menu-number="1"]')).toHaveText("1");
  await expect(popup.locator('[data-menu-number="2"]')).toHaveText("2");

  if (EVIDENCE) {
    await waitAnimations();
    await page.screenshot({ path: `${EVIDENCE}/after-popup-light.png` });
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Alt+KeyA");
    await expect(popup).toBeVisible();
    await waitAnimations();
    await page.screenshot({ path: `${EVIDENCE}/after-popup-dark.png` });
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Alt+KeyA");
    await expect(popup).toBeVisible();
  }

  // Pressing digit "2" runs the second item ("Settings…") and opens Settings.
  await page.keyboard.press("2");
  await expect(popup).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});
