import type { Locator, Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const COLUMNS = [
  { name: "id", typeName: "INT4" },
  { name: "name", typeName: "TEXT" },
];
const ROWS = [
  ["1", "Ann"],
  ["2", "Bob"],
  ["3", "Cy"],
];
const DETAILS = {
  columns: [
    { name: "id", dataType: "integer", nullable: false, default: null, primaryKey: true },
    { name: "name", dataType: "text", nullable: true, default: null, primaryKey: false },
  ],
  indexes: [],
  foreignKeys: [],
  triggers: [],
};
const SOURCE = { id: "shop", name: "Shop", driver: "postgres", readOnly: false };
const DELETE_CY = [
  { id: "shop", schema: "public", table: "customer", edits: [{ kind: "delete", key: [{ column: "id", value: "3" }] }] },
];

/** Opens public.customer of a writable PostgreSQL source in the table editor. */
async function openTable(page: Page): Promise<Locator> {
  await page.evaluate(
    async ({ columns, rows, details, source }) => {
      const storePath = "/src/features/database/store.ts";
      const tableInputPath = "/src/features/database/tableInput.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { useDatabase } = await import(/* @vite-ignore */ storePath);
      const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
      const { editorService } = await import(/* @vite-ignore */ contributionsPath);
      const result = { statement: "", columns, rows, affected: null, hasMore: false, elapsedMs: 1, executionMs: 1 };
      window.__ipc.handlers.db_table_page = () => ({ result: { ...result, truncated: [] }, details, offset: 0 });
      window.__ipc.handlers.db_apply_edits = () => 1;
      // StrictMode mounts the editor twice in development, and the first mount cancels its page request.
      window.__ipc.handlers.cancel_request = () => null;
      useDatabase.setState({ loaded: true, sources: [source] });
      await editorService().openInput(tableInput("shop", "public", "customer"), { focus: true });
    },
    { columns: COLUMNS, rows: ROWS, details: DETAILS, source: SOURCE },
  );
  const grid = page.getByRole("grid", { name: "customer data", exact: true });
  await expect(grid.getByRole("gridcell")).toHaveText(ROWS.flat());
  return grid;
}

/** Shows the `SELECT * FROM customer` result of a writable source, editable through its primary key. */
async function showResult(page: Page): Promise<Locator> {
  await page.evaluate(
    async ({ columns, rows, details, source }) => {
      const storePath = "/src/features/database/store.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { useDatabase, RESULTS_VIEW } = await import(/* @vite-ignore */ storePath);
      const { showServiceView } = await import(/* @vite-ignore */ contributionsPath);
      window.__ipc.handlers.db_table_details = () => details;
      window.__ipc.handlers.db_apply_edits = () => 1;
      window.__ipc.handlers.db_edit_statements = () => ["DELETE FROM customer"];
      const text = "SELECT * FROM customer";
      useDatabase.setState({
        loaded: true,
        sources: [source],
        consoles: { "shop-console.sql": "shop" },
        completion: {
          shop: {
            defaultSchema: "public",
            tables: [{ schema: "public", name: "customer", kind: "table", columns: [] }],
            foreignKeys: [],
          },
        },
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
                columns,
                rows,
                affected: null,
                hasMore: false,
                elapsedMs: 1,
                executionMs: 1,
                truncated: [],
              },
            },
            page: 0,
            pageSize: 500,
          },
        ],
        activeResult: 1,
      });
      showServiceView(RESULTS_VIEW);
    },
    { columns: COLUMNS, rows: ROWS, details: DETAILS, source: SOURCE },
  );
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell")).toHaveText(ROWS.flat());
  return grid;
}

/** A button of the table editor's toolbar. */
const tableButton = (page: Page, name: string) =>
  page.getByRole("toolbar", { name: "Table actions" }).getByRole("button", { name, exact: true });

/** Shows only the rows matching "Cy" with the search bar's Filter rows. */
async function filterToCy(page: Page, grid: Locator) {
  await tableButton(page, "Search").click();
  await page.getByRole("textbox", { name: "Search in results", exact: true }).fill("Cy");
  await page.getByRole("checkbox", { name: "Filter rows", exact: true }).check();
  await expect(grid.getByRole("gridcell")).toHaveText(["3", "Cy"]);
}

/** Runs a row action with no argument, as its key binding or Find Action does. */
async function runAction(page: Page, id: string) {
  await page.evaluate(async (id) => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsPath);
    await executeAction(id);
  }, id);
}

test("Delete Rows from a shortcut deletes the row Filter rows shows, not the hidden one", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const grid = await openTable(page);
  await filterToCy(page, grid);
  await grid.getByRole("gridcell", { name: "Cy", exact: true }).click();

  await runAction(page, "db.deleteRows");
  await tableButton(page, "Submit").click();

  await expect.poll(() => ipcCalls(page, "db_apply_edits")).toEqual(DELETE_CY);
});

test("Restore Rows from a shortcut restores the row a filtered context menu deleted", async ({ workbench: page }) => {
  await stubDesktop(page);
  const grid = await openTable(page);
  await filterToCy(page, grid);
  const submit = tableButton(page, "Submit");
  const cy = grid.getByRole("gridcell", { name: "Cy", exact: true });
  await cy.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete Rows/ }).click();
  await expect(submit).toBeEnabled();

  await cy.click();
  await runAction(page, "db.restoreRows");

  await expect(submit).toBeDisabled();
});

test("Delete Rows from a shortcut deletes the top row of a result sorted descending", async ({ workbench: page }) => {
  await stubDesktop(page);
  const grid = await showResult(page);
  const header = grid.getByRole("columnheader", { name: /^name\b/ }).getByText("name", { exact: true });
  await header.click();
  await header.click();
  await expect(grid.getByRole("gridcell")).toHaveText(["3", "Cy", "2", "Bob", "1", "Ann"]);
  await grid.getByRole("gridcell", { name: "Cy", exact: true }).click();

  await runAction(page, "db.deleteRows");
  await page
    .getByRole("toolbar", { name: "Result actions" })
    .getByRole("button", { name: "Submit", exact: true })
    .click();

  await expect.poll(() => ipcCalls(page, "db_apply_edits")).toEqual(DELETE_CY);
});

test("Find Action runs Reload Page and Delete Rows on the table that had the focus", async ({ workbench: page }) => {
  await stubDesktop(page);
  const grid = await openTable(page);
  const findAction = async (name: string) => {
    await grid.getByRole("gridcell", { name: "Cy", exact: true }).click();
    await page.keyboard.press("Meta+Shift+A");
    const search = page.getByRole("dialog", { name: "Search Everywhere", exact: true });
    await search.getByRole("combobox").fill(name);
    await expect(search.getByRole("option", { name }).first()).toHaveAttribute("aria-selected", "true");
    await search.getByRole("combobox").press("Enter");
  };
  const requests = async () => (await ipcCalls(page, "db_table_page")).length;
  const before = await requests();

  await findAction("Reload Page");
  await expect.poll(requests).toBe(before + 1);

  await findAction("Delete Rows");
  await tableButton(page, "Submit").click();
  await expect.poll(() => ipcCalls(page, "db_apply_edits")).toEqual(DELETE_CY);
});
