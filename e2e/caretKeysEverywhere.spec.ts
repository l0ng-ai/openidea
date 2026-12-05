import { expect, stubDesktop, test } from "./fixtures";

test("rebound caret keys move the project tree, Go to File's list and text fields (#7714)", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const keymapPath = "/src/platform/keymap.ts";
    const { useKeymap } = await import(/* @vite-ignore */ keymapPath);
    useKeymap.setState({
      overrides: {
        "editor.up": ["Meta+K"],
        "editor.down": ["Meta+J"],
        "editor.left": ["Ctrl+H"],
        "editor.lineStart": ["Meta+H"],
      },
    });
  });
  // The project tree: ⌘J / ⌘K move the selection (⌘K is also Commit in the preset).
  const tree = page.getByRole("tree", { name: "Project" });
  await page.getByRole("treeitem", { name: /acme-api/ }).click();
  const selected = tree.locator('[role="treeitem"][aria-selected="true"]');
  await page.keyboard.press("Meta+j");
  await expect(selected).toHaveText("build");
  await page.keyboard.press("Meta+k");
  await expect(selected).toContainText("acme-api");
  await expect(page.getByRole("dialog", { name: /Commit/ })).toHaveCount(0);

  // Go to File: ⌘J moves through the results, ⌃H / ⌘H move the caret of its field.
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.find_files = () =>
      ["Orders.kt", "OrderService.kt", "OrderRepository.kt"].map((name, i) => ({
        path: `/dev/acme-api/src/${name}`,
        relPath: `src/${name}`,
        score: 100 - i,
        indices: [],
      }));
  });
  await page.keyboard.press("Meta+Shift+o");
  const field = page.getByRole("combobox", { name: "Search query" });
  await expect(field).toBeFocused();
  await field.fill("Order");
  const lead = page.getByRole("listbox", { name: "Results" }).locator('[data-lead="true"]');
  await expect(lead).toBeVisible();
  const first = await lead.textContent();
  await page.keyboard.press("Meta+j");
  await expect(lead).not.toHaveText(first!);
  await page.keyboard.press("Meta+k");
  await expect(lead).toHaveText(first!);
  await page.keyboard.press("Control+h");
  // Moved, not deleted: macOS also maps ⌃H to Delete Backward in text fields.
  await expect(field).toHaveValue("Order");
  expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([4, 4]);
  await page.keyboard.press("Meta+h");
  expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 0]);
});
