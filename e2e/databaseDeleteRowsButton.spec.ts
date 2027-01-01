import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

/**
 * A writable PostgreSQL source `shop` whose table `users` is keyed on `id` and holds three rows,
 * so both the table editor and a plain select of it can edit the rows.
 */
async function stubUsers(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async () => {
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
      rows: [
        ["1", "Ann"],
        ["2", "Bob"],
        ["3", "Cy"],
      ],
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
      db_apply_edits: ({ edits }: Record<string, unknown>) => (edits as unknown[]).length,
    });
    const storePath = "/src/features/database/store.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres" }],
      connected: new Set(["shop"]),
    });
  });
}

test("the table editor's Delete Rows button marks the selected row for Submit", async ({ workbench: page }) => {
  await stubUsers(page);
  await page.evaluate(async () => {
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    await editorService().openInput(tableInput("shop", "public", "users"), { focus: true });
  });
  const toolbar = page.getByRole("toolbar", { name: "Table actions", exact: true });
  const deleteRows = toolbar.getByRole("button", { name: "Delete Rows", exact: true });
  const submit = toolbar.getByRole("button", { name: "Submit", exact: true });
  const grid = page.getByRole("grid", { name: "users data", exact: true });
  const bob = grid.getByRole("gridcell", { name: "Bob" });
  const deleteOf = (id: string) => ({
    id: "shop",
    schema: "public",
    table: "users",
    edits: [{ kind: "delete", key: [{ column: "id", value: id }] }],
  });
  await expect(bob).toBeVisible();

  // Nothing is selected yet, so there is nothing to delete.
  await expect(deleteRows).toBeDisabled();
  await expect(submit).toBeDisabled();

  await bob.click();
  await expect(deleteRows).toBeEnabled();
  await deleteRows.click();
  await expect(submit).toBeEnabled();
  // The selected row is already marked for deletion, so the button has nothing left to delete.
  await expect(deleteRows).toBeDisabled();

  // The row is in the pending deletes the context menu's Delete Rows fills: that menu now offers to restore it.
  await bob.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Restore Rows" })).toBeEnabled();
  await page.keyboard.press("Escape");

  await submit.click();
  await expect.poll(() => ipcCalls(page, "db_apply_edits")).toEqual([deleteOf("2")]);

  // Filter rows leaves Cy alone on screen, in the first row: the button deletes Cy's row, not the first loaded one.
  await toolbar.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("textbox", { name: "Search in results" }).fill("Cy");
  await page.getByRole("checkbox", { name: "Filter rows", exact: true }).check();
  await expect(grid.getByRole("gridcell", { name: "Bob" })).toBeHidden();
  await grid.getByRole("gridcell", { name: "Cy" }).click();
  await expect(deleteRows).toBeEnabled();
  await deleteRows.click();
  await submit.click();
  await expect.poll(() => ipcCalls(page, "db_apply_edits")).toEqual([deleteOf("2"), deleteOf("3")]);
});

test("an editable query result's Delete Rows button marks the selected row", async ({ workbench: page }) => {
  await stubUsers(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(/* @vite-ignore */ storePath);
    const { showServiceView } = await import(/* @vite-ignore */ contributionsPath);
    const text = "SELECT * FROM users";
    useDatabase.setState({
      consoles: { "shop-console.sql": "shop" },
      results: [
        {
          id: 1,
          title: "Result 1",
          path: "shop-console.sql",
          sourceId: "shop",
          outcome: {
            statement: { text, from: 0, to: text.length },
            error: null,
            result: {
              statement: text,
              columns: [
                { name: "id", typeName: "INT4" },
                { name: "name", typeName: "TEXT" },
              ],
              rows: [
                ["1", "Ann"],
                ["2", "Bob"],
              ],
              affected: null,
              hasMore: false,
              elapsedMs: 1,
              executionMs: 1,
            },
          },
          page: 0,
          pageSize: 500,
        },
      ],
      activeResult: 1,
    });
    showServiceView(RESULTS_VIEW);
  });
  const toolbar = page.getByRole("toolbar", { name: "Result actions", exact: true });
  const deleteRows = toolbar.getByRole("button", { name: "Delete Rows", exact: true });
  const submit = toolbar.getByRole("button", { name: "Submit", exact: true });
  const bob = page.getByRole("grid", { name: "Result 1", exact: true }).getByRole("gridcell", { name: "Bob" });
  await expect(bob).toBeVisible();
  await expect(deleteRows).toBeDisabled();

  await bob.click();
  await deleteRows.click();
  await expect(submit).toBeEnabled();
  await bob.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Restore Rows" })).toBeEnabled();
});
