import { expect, test } from "./fixtures";

test("Associate with File Type… fits a small window and works from the keyboard", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 480, height: 400 });
  const long = "Zebra Configuration Language for Regional Settlement and Reconciliation Pipelines";
  await page.evaluate(async (long) => {
    const store = "/src/features/settings/associateFileTypeStore.ts";
    const { useAssociateFileType } = await import(/* @vite-ignore */ store);
    const languages = [
      { id: "python", name: "Python", extensions: ["py"], filenames: [] },
      { id: "zebra", name: long, extensions: ["zebra"], filenames: [] },
    ];
    useAssociateFileType.setState({ request: { name: "ledger.tpl.acme", language: null, languages } });
  }, long);

  const dialog = page.getByRole("dialog", { name: "Associate with File Type", exact: true });
  const pattern = dialog.getByRole("combobox", { name: "File name pattern", exact: true });
  await expect(pattern).toBeFocused();
  await expect(pattern).toHaveValue("*.acme");
  const ok = dialog.getByRole("button", { name: "OK", exact: true });
  await expect(ok).toBeDisabled();

  await pattern.press("ArrowDown");
  const patterns = page.getByRole("listbox", { name: "File name pattern", exact: true });
  await expect(patterns.getByRole("option")).toHaveText(["*.acme", "*.tpl.acme", "ledger.tpl.acme"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(pattern).toHaveValue("*.tpl.acme");

  await dialog.getByRole("button", { name: /File type/ }).click();
  await page.keyboard.type("zebra");
  await page.keyboard.press("Enter");
  await expect(ok).toBeEnabled();
  await expect(ok).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
