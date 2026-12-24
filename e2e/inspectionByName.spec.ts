import { expect, test } from "./fixtures";

test("Run Inspection by Name filters its list and runs the chosen inspection from the keyboard", async ({
  workbench: page,
}) => {
  await page.evaluate(() =>
    localStorage.setItem(
      "openidea.inspections.seenCodes",
      JSON.stringify([
        { producer: "eslint", code: "no-console", source: "eslint", sample: "" },
        { producer: "eslint", code: "no-unused-vars", source: "eslint", sample: "" },
        { producer: "pyright", code: "reportMissingImports", source: "Pyright", sample: "" },
      ]),
    ),
  );
  await page.keyboard.press("Meta+Shift+A");
  const search = page.getByRole("dialog", { name: "Search Everywhere", exact: true });
  await search.getByRole("combobox").fill("Run Inspection by Name");
  await expect(search.getByRole("option", { name: /Run Inspection by Name/ })).toBeVisible();
  await search.getByRole("combobox").press("Enter");

  const dialog = page.getByRole("dialog", { name: "Run Inspection by Name" });
  const field = dialog.getByRole("textbox", { name: "Inspection" });
  await expect(field).toBeFocused();
  const options = dialog.getByRole("option");
  await expect(options).toHaveCount(5);
  await field.fill("eslint");
  await expect(options).toHaveCount(3);
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(1)).toContainText("no-console");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("region", { name: "Inspection Results" })).toBeVisible();
});
