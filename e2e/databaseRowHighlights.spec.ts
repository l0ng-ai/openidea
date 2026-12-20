import type { Locator, Page } from "@playwright/test";
import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

async function showResult(page: Page) {
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(/* @vite-ignore */ storePath);
    const { showServiceView } = await import(/* @vite-ignore */ contributionsPath);
    const text = "SELECT * FROM customer";
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres", readOnly: true }],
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
                { name: "customer_id", typeName: "INT4" },
                { name: "first_name", typeName: "TEXT" },
              ],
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
}

/** Runs the Alternate Row Colors action, as Find Action does. */
async function toggleAlternateRowColors(page: Page) {
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsPath);
    await executeAction("db.toggleAlternateRowColors");
  });
}

/** The background colour of each data row, or of its row number (the row's first child), top to bottom. */
function rowColors(grid: Locator, numbers = false): Promise<string[]> {
  return grid.evaluate(
    (el, numbers) =>
      [...el.querySelectorAll('[role="row"]')]
        .slice(1)
        .map((row) => getComputedStyle(numbers ? row.firstElementChild! : row).backgroundColor),
    numbers,
  );
}

/** Which data rows have the same background as data row `row`. */
async function sameAs(grid: Locator, row: number): Promise<boolean[]> {
  const colors = await rowColors(grid);
  return colors.map((color) => color === colors[row]);
}

/** The background colour of a cell and of its row. */
function cellAndRowColors(cell: Locator): Promise<string[]> {
  return cell.evaluate((el) => [
    getComputedStyle(el).backgroundColor,
    getComputedStyle(el.parentElement!).backgroundColor,
  ]);
}

/** The grid of "Result 1", once its cells are shown. */
async function openGrid(page: Page): Promise<Locator> {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();
  return grid;
}

/** Cell `col` (the first by default) of data row `row`; row 0 of the grid is the header. */
const cellOf = (grid: Locator, row: number, col = 0) =>
  grid
    .getByRole("row")
    .nth(row + 1)
    .getByRole("gridcell")
    .nth(col);

test("the row of a clicked cell differs from the other rows", async ({ workbench: page }) => {
  const grid = await openGrid(page);
  expect(await sameAs(grid, 0)).toEqual([true, true, true, true]);

  await cellOf(grid, 2).click();
  await expect.poll(() => sameAs(grid, 0)).toEqual([true, true, false, true]);
  // Its row number takes the row's colour, as IDEA's getRowHeaderBackground paints a selected row's number.
  const [rows, numbers] = [await rowColors(grid), await rowColors(grid, true)];
  expect([numbers[2] === rows[2], numbers[2] === numbers[0]]).toEqual([true, false]);
});

test("a Shift-click to another row shades every row of the selection", async ({ workbench: page }) => {
  const grid = await openGrid(page);
  await cellOf(grid, 0).click();
  await cellOf(grid, 2).click({ modifiers: ["Shift"] });
  await expect.poll(() => sameAs(grid, 0)).toEqual([true, true, true, false]);
});

test("with Alternate Row Colors on, the current row differs from a plain and from a striped row", async ({
  workbench: page,
}) => {
  const grid = await openGrid(page);
  await toggleAlternateRowColors(page);
  // Rows 1 and 3 are striped.
  await expect.poll(() => sameAs(grid, 0)).toEqual([true, false, true, false]);

  await cellOf(grid, 1).click();
  await expect.poll(() => sameAs(grid, 1)).toEqual([false, true, false, false]);
});

test("a selected cell keeps the selection colour on the current row", async ({ workbench: page }) => {
  const grid = await openGrid(page);
  const selected = cellOf(grid, 1);
  await selected.click();
  await expect(selected).toHaveAttribute("aria-selected", "true");
  const [plainCell, plainRow] = await cellAndRowColors(selected);
  expect(plainCell === plainRow).toBe(false);

  // With stripes on, the current row changes colour and the selected cell does not.
  await toggleAlternateRowColors(page);
  await expect.poll(async () => (await cellAndRowColors(selected))[1] === plainRow).toBe(false);
  const [stripedCell, stripedRow] = await cellAndRowColors(selected);
  expect([stripedCell === stripedRow, stripedCell === plainCell]).toEqual([false, true]);
});
