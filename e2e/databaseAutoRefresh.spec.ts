import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

/** From now on the table `users` holds one row, named `name`. */
function holdUser(page: Page, name: string) {
  return page.evaluate((name) => {
    const details = {
      columns: [
        { name: "id", dataType: "int4", primaryKey: true, nullable: false, default: null },
        { name: "name", dataType: "text", primaryKey: false, nullable: false, default: null },
      ],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    };
    const result = {
      statement: "SELECT * FROM users",
      columns: [
        { name: "id", typeName: "INT4" },
        { name: "name", typeName: "TEXT" },
      ],
      rows: [["1", name]],
      affected: null,
      hasMore: false,
      elapsedMs: 1,
      executionMs: 1,
      truncated: [],
    };
    Object.assign(window.__ipc.handlers, {
      cancel_request: () => null,
      db_table_page: () => ({ result, details, offset: 0 }),
      db_table_details: () => details,
    });
  }, name);
}

test("Auto-Refresh reads a table's rows again and asks before it drops a change", async ({ workbench: page }) => {
  await page.clock.install();
  await stubDesktop(page);
  await holdUser(page, "Ann");
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres" }],
      connected: new Set(["shop"]),
    });
    await editorService().openInput(tableInput("shop", "public", "users"), { focus: true });
  });
  const toolbar = page.getByRole("toolbar", { name: "Table actions", exact: true });
  const cell = (text: string) => page.getByRole("grid", { name: "users data" }).getByRole("gridcell", { name: text });
  const interval = (name: string) => page.getByRole("menuitemcheckbox", { name, exact: true });
  await expect(cell("Ann")).toBeVisible();

  await toolbar.getByRole("button", { name: "Auto-Refresh", exact: true }).click();
  await expect(interval("Disabled")).toHaveAttribute("aria-checked", "true");
  await interval("5 seconds").click();
  await holdUser(page, "Bob");
  await page.clock.runFor(5_000);
  await expect(cell("Bob")).toBeVisible();

  await cell("Bob").dblclick();
  await page.getByRole("textbox", { name: "Edit name", exact: true }).fill("Bobby");
  await page.keyboard.press("Enter");
  await page.clock.runFor(5_000);
  const question = page.getByRole("dialog", { name: "Auto-Refresh", exact: true });
  await expect(question).toContainText("Changes are not submitted. Data will be lost. Continue?");
  await expect(question.getByRole("button", { name: "Refresh", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await toolbar.getByRole("button", { name: "Auto-Refresh: 5 seconds (paused)", exact: true }).click();
  await expect(interval("Paused")).toHaveAttribute("aria-checked", "true");
  await expect(cell("Bobby")).toBeVisible();
  await page.keyboard.press("Escape");
  await toolbar.getByRole("button", { name: "Revert", exact: true }).click();

  await toolbar.getByRole("button", { name: "Auto-Refresh: 5 seconds (paused)", exact: true }).click();
  await page.getByRole("menuitem", { name: "Custom…", exact: true }).click();
  await page.getByRole("textbox", { name: "Update interval in seconds", exact: true }).fill("20");
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await expect(toolbar.getByRole("button", { name: "Auto-Refresh: 20 seconds", exact: true })).toBeVisible();
  const requests = async () => (await ipcCalls(page, "db_table_page")).length;
  const before = await requests();
  await page.clock.runFor(21_000);
  await expect.poll(requests).toBe(before + 1);
});
