import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** Shows the TODO tool window with one row in a synthetic file of the sample project. */
async function showTodo(page: Page) {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const todoModule = "/src/features/todo/store.ts";
    const layoutModule = "/src/workbench/toolwindows/store.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { setLiveTodos } = await import(/* @vite-ignore */ todoModule);
    const { showToolWindow } = await import(/* @vite-ignore */ layoutModule);
    const path = `${useProject.getState().project.root}/src/orders.ts`;
    setLiveTodos(path, [{ path, line: 8, col: 3, keyword: "TODO", text: "TODO: validate orders" }]);
    showToolWindow("todo", true);
  });
  const pane = page.locator('[data-toolwindow="todo"]');
  const row = pane.getByRole("treeitem", { name: /TODO: validate orders/ });
  await expect(row).toBeVisible();
  return row;
}

test("right-clicking a TODO row offers Jump to Source and the copy actions", async ({ workbench: page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const row = await showTodo(page);
  await row.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Jump to Source" })).toBeVisible();
  const copy = page.getByRole("menuitem", { name: "Copy", exact: true });
  await expect(copy).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Copy Location", exact: true })).toBeVisible();

  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("TODO: validate orders");

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Location", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/src\/orders\.ts:9$/);
});

test("Cmd/Ctrl+C on the selected TODO row copies its text", async ({ workbench: page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const row = await showTodo(page);
  await row.click();
  await page.keyboard.press("ControlOrMeta+C");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("TODO: validate orders");
});
