import { expect, stubDesktop, test } from "./fixtures";

test("System Settings: Project shows the recent projects limit and accepts typed values", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const search = dialog.getByRole("textbox", { name: "Search settings" });
  await search.fill("Keep recent projects");
  await dialog.getByRole("treeitem", { name: "System Settings", exact: true }).click();
  await search.clear();

  const limit = dialog.getByRole("textbox", { name: "Recent projects limit", exact: true });
  await expect(limit).toBeVisible();
  await expect(limit).toHaveValue("0");
  await limit.fill("50");
  await expect(limit).toHaveValue("50");
  await limit.fill("0");
  await expect(limit).toHaveValue("0");
});
