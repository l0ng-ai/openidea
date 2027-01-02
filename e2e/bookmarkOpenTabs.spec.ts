import { expect, openFromTree, test } from "./fixtures";

test("Bookmark Open Tabs… puts the open tabs' files into a new bookmark list, Open All Bookmarked Files opens them again", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 880, height: 640 });
  await openFromTree(page, "build.gradle.kts");
  await openFromTree(page, "README.md");

  await page
    .getByRole("tablist", { name: "Editor tabs" })
    .getByRole("tab", { name: "README.md", exact: true })
    .click({ button: "right" });
  await page.getByRole("menu", { name: "Context menu" }).getByRole("menuitem", { name: "Bookmark Open Tabs…" }).click();

  const dialog = page.getByRole("dialog", { name: "New Bookmark List" });
  await dialog.getByLabel("List name").fill("Release review");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toHaveCount(0);

  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("toolwindow.bookmarks");
  });
  const tree = page.getByRole("tree", { name: "Bookmarks" });
  await page.getByRole("button", { name: "Expand All", exact: true }).click();
  const list = tree.getByRole("treeitem", { name: /Release review/ });
  await expect(list).toBeVisible();
  await expect(tree.getByText("build.gradle.kts", { exact: true })).toBeVisible();
  await expect(tree.getByText("README.md", { exact: true })).toBeVisible();

  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("editor.closeAllTabs");
  });
  await expect(tabs.getByRole("tab")).toHaveCount(0);

  await list.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Context menu" })
    .getByRole("menuitem", { name: "Open All Bookmarked Files" })
    .click();
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(tabs.getByRole("tab", { name: "build.gradle.kts", exact: true })).toBeVisible();
  await expect(tabs.getByRole("tab", { name: "README.md", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".cm-content").first()).toBeFocused();
});
