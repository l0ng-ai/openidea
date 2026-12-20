import type { Locator, Page } from "@playwright/test";
import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

/** Opens the customer table of an editable PostgreSQL source in a table editor tab. */
async function openTable(page: Page): Promise<Locator> {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.evaluate(async () => {
    const columns = [
      { name: "customer_id", dataType: "int4", nullable: false, default: null, primaryKey: true },
      { name: "first_name", dataType: "text", nullable: true, default: null, primaryKey: false },
    ];
    window.__ipc.handlers.cancel_request = () => null;
    window.__ipc.handlers.db_table_page = () => ({
      details: { columns, indexes: [], foreignKeys: [], triggers: [] },
      offset: 0,
      result: {
        statement: "SELECT * FROM public.customer",
        columns: columns.map((c) => ({ name: c.name, typeName: c.dataType })),
        rows: [
          ["1", "MARY"],
          ["2", "PATRICIA"],
          ["3", "LINDA"],
          ["4", "BARBARA"],
        ],
        affected: null,
        hasMore: false,
        elapsedMs: 1,
        executionMs: 1,
        truncated: [],
      },
    });
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    useDatabase.setState({ loaded: true, sources: [{ id: "shop", name: "Shop", driver: "postgres" }] });
    await editorService().openInput(tableInput("shop", "public", "customer"), { focus: true });
  });
  const grid = page.getByRole("grid", { name: "customer data", exact: true });
  await expect(grid.getByRole("gridcell", { name: "BARBARA", exact: true })).toBeVisible();
  return grid;
}

/** Data row `r` (0-based) of the grid; the header row comes first. */
const row = (grid: Locator, r: number) => grid.getByRole("row").nth(r + 1);
const cell = (grid: Locator, r: number, c: number) => row(grid, r).getByRole("gridcell").nth(c);
const rowNumber = (grid: Locator, r: number) => row(grid, r).locator(":scope > :first-child");

/** The colour an element shows: its own background, or the nearest one behind it (a row's stripe, the grid's). */
function shown(el: Locator): Promise<string | null> {
  return el.evaluate((node) => {
    for (let e: Element | null = node; e; e = e.parentElement) {
      const color = getComputedStyle(e).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)") return color;
    }
    return null;
  });
}

/** The text colour an element shows. */
const textColor = (el: Locator) => el.evaluate((node) => getComputedStyle(node).color);

/** The colour the page resolves for a theme token, as a background. */
function tokenColor(page: Page, token: string): Promise<string> {
  return page.evaluate((token) => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.backgroundColor = `var(${token})`;
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, token);
}

/** Marks row `r` for deletion from the cell context menu; its second cell stays selected. */
async function deleteRow(page: Page, grid: Locator, r: number) {
  const target = cell(grid, r, 1);
  await target.click();
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete Rows/ }).click();
}

test("a row marked for deletion fills its cells and row number over the stripe and under the selection", async ({
  workbench: page,
}) => {
  const grid = await openTable(page);
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsPath);
    await executeAction("db.toggleAlternateRowColors");
  });
  const stripe = await tokenColor(page, "--bg-current-line");
  const deleted = await tokenColor(page, "--db-row-deleted");
  const editor = await shown(grid);
  expect([deleted === editor, deleted === stripe]).toEqual([false, false]);
  // Rows 1 and 3 are striped.
  await expect.poll(() => shown(cell(grid, 3, 0))).toBe(stripe);

  await deleteRow(page, grid, 3);
  await expect.poll(() => shown(cell(grid, 3, 0))).toBe(deleted);
  expect(await shown(rowNumber(grid, 3))).toBe(deleted);
  // The row number reads like the row's text, not in the gutter grey.
  expect(await textColor(rowNumber(grid, 3))).toBe(await textColor(cell(grid, 3, 0)));
  // The cell that stays selected after Delete Rows shows the selection, not the fill.
  await expect(cell(grid, 3, 1)).toHaveAttribute("aria-selected", "true");
  expect(await shown(cell(grid, 3, 1))).toBe(await tokenColor(page, "--bg-editor-selection"));
  // An untouched striped row keeps its stripe; an untouched plain row and its row number keep their colours.
  expect(await shown(cell(grid, 1, 0))).toBe(stripe);
  expect(await shown(cell(grid, 2, 0))).toBe(editor);
  expect(await shown(rowNumber(grid, 2))).toBe(await tokenColor(page, "--bg-editor-gutter"));
});

test("a changed cell fills with the modification colour, its neighbour and row number do not", async ({
  workbench: page,
}) => {
  const grid = await openTable(page);
  const modified = await tokenColor(page, "--diff-modified");
  const editor = await shown(grid);
  expect(modified === editor).toBe(false);

  await cell(grid, 0, 1).dblclick();
  const field = grid.getByRole("textbox", { name: "Edit first_name", exact: true });
  await field.fill("MAY");
  await field.press("Enter");
  await expect(cell(grid, 0, 1)).toHaveText("MAY");
  // The selection would paint over the changed cell: move it to another row.
  await cell(grid, 2, 0).click();

  await expect.poll(() => shown(cell(grid, 0, 1))).toBe(modified);
  expect(await shown(cell(grid, 0, 0))).toBe(editor);
  // Only a deleted or added row fills its row number.
  expect(await shown(rowNumber(grid, 0))).toBe(await tokenColor(page, "--bg-editor-gutter"));
});

test("an added row fills its cells and row number with the insertion colour", async ({ workbench: page }) => {
  const grid = await openTable(page);
  const inserted = await tokenColor(page, "--diff-inserted");
  const editor = await shown(grid);
  expect(inserted === editor).toBe(false);

  await page.getByRole("button", { name: "Add Row", exact: true }).click();
  await expect(grid.getByRole("row")).toHaveCount(6);
  await cell(grid, 2, 0).click();

  await expect.poll(() => shown(cell(grid, 4, 0))).toBe(inserted);
  expect(await shown(cell(grid, 4, 1))).toBe(inserted);
  expect(await shown(rowNumber(grid, 4))).toBe(inserted);
  expect(await shown(cell(grid, 3, 0))).toBe(editor);
});
