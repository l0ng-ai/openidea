import type { Locator, Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, stubSettingsWrites, test } from "./fixtures";

/**
 * Shows a four-row result with two numeric columns on different scales (customer_id 1 to 4, amount 1000
 * to 4000, none at the middle of a range, where a diverging wash is none), a text column and a boolean
 * column.
 */
async function showResult(page: Page) {
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(/* @vite-ignore */ storePath);
    const { showServiceView } = await import(/* @vite-ignore */ contributionsPath);
    const text = "SELECT * FROM payment";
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
                { name: "amount", typeName: "NUMERIC" },
                { name: "active", typeName: "BOOL" },
              ],
              rows: [
                ["1", "MARY", "1000", "t"],
                ["2", "PATRICIA", "2500", "f"],
                ["3", "LINDA", "3200", "t"],
                ["4", "BARBARA", "4000", "f"],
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

const [CUSTOMER_ID, FIRST_NAME, AMOUNT, ACTIVE] = [0, 1, 2, 3];

/** The backgrounds of one column's four cells, top to bottom. */
function columnColors(grid: Locator, col: number): Promise<string[]> {
  return grid.evaluate(
    (el, col) =>
      [...el.querySelectorAll('[role="row"]')]
        .slice(1)
        .map((row) => getComputedStyle(row.querySelectorAll('[role="gridcell"]')[col]!).backgroundColor),
    col,
  );
}

/** How many different backgrounds the cells of one column have. */
async function washes(grid: Locator, col: number): Promise<number> {
  return new Set(await columnColors(grid, col)).size;
}

/** Opens the toolbar's Table Coloring Options menu and returns one of its rows. */
async function coloringOption(page: Page, name: string): Promise<Locator> {
  await page.getByRole("button", { name: "Table Coloring Options", exact: true }).click();
  return page.getByRole("menuitemcheckbox", { name, exact: true });
}

test("Table Coloring Options › Table Color Mapping shades numeric cells in the chosen range", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();
  expect(await washes(grid, CUSTOMER_ID)).toBe(1);
  expect(await washes(grid, AMOUNT)).toBe(1);

  // No mapping yet: Off is checked, and the range and the boolean switch can be neither picked nor read.
  await expect(await coloringOption(page, "Off")).toHaveAttribute("aria-checked", "true");
  for (const name of ["Each Column Independently", "Whole Table", "Color Boolean Columns"]) {
    const option = page.getByRole("menuitemcheckbox", { name, exact: true });
    await expect(option).toHaveAttribute("aria-disabled", "true");
    await expect(option).toHaveAttribute("aria-checked", "false");
  }

  // Whole Table is the default range, 1 to 4000: the amounts lie across it, the four ids all at its low end.
  await page.getByRole("menuitemcheckbox", { name: "Diverging", exact: true }).click();
  await expect.poll(() => washes(grid, AMOUNT)).toBe(4);
  expect(await washes(grid, CUSTOMER_ID)).toBe(1);
  expect(await washes(grid, FIRST_NAME)).toBe(1);
  expect(await ipcCalls(page, "settings_set")).toContainEqual({
    scope: "global",
    key: "database.tableColorMapping",
    value: '"diverging"',
  });

  // In its own range, 1 to 4, each id gets its own wash.
  await expect(await coloringOption(page, "Whole Table")).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: "Each Column Independently", exact: true }).click();
  await expect.poll(() => washes(grid, CUSTOMER_ID)).toBe(4);
  expect(await ipcCalls(page, "settings_set")).toContainEqual({
    scope: "global",
    key: "database.tableColorMappingScope",
    value: '"column"',
  });

  // A selected cell shows the selection, not its wash: the same colour on a shaded cell as on a text cell.
  const cell = (col: number) => grid.getByRole("row").nth(1).getByRole("gridcell").nth(col);
  const background = (col: number) => cell(col).evaluate((el) => getComputedStyle(el).backgroundColor);
  const wash = await background(CUSTOMER_ID);
  await cell(CUSTOMER_ID).click();
  await expect(cell(CUSTOMER_ID)).toHaveAttribute("aria-selected", "true");
  const selectedWash = await background(CUSTOMER_ID);
  expect(selectedWash === wash).toBe(false);
  await cell(FIRST_NAME).click();
  await expect(cell(FIRST_NAME)).toHaveAttribute("aria-selected", "true");
  expect((await background(FIRST_NAME)) === selectedWash).toBe(true);

  await (await coloringOption(page, "Off")).click();
  await expect.poll(() => washes(grid, AMOUNT)).toBe(1);
  expect(await washes(grid, CUSTOMER_ID)).toBe(1);
});

test("Table Coloring Options › Color Boolean Columns shades true and false cells while a mapping is on", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();
  // The boolean column's cells, top to bottom (true, false, true, false), named by their background:
  // "plain" is the text column's, "a" the first other colour met and "b" the second.
  const booleanCells = async () => {
    const plain = (await columnColors(grid, FIRST_NAME))[0];
    const seen: string[] = [];
    return (await columnColors(grid, ACTIVE)).map((color) => {
      if (color === plain) return "plain";
      if (!seen.includes(color)) seen.push(color);
      return ["a", "b"][seen.indexOf(color)] ?? "other";
    });
  };
  expect(await booleanCells()).toEqual(["plain", "plain", "plain", "plain"]);

  await (await coloringOption(page, "Sequential")).click();
  await expect.poll(booleanCells).toEqual(["a", "b", "a", "b"]);

  const booleans = await coloringOption(page, "Color Boolean Columns");
  await expect(booleans).toHaveAttribute("aria-checked", "true");
  await booleans.click();
  await expect.poll(booleanCells).toEqual(["plain", "plain", "plain", "plain"]);
  expect(await ipcCalls(page, "settings_set")).toContainEqual({
    scope: "global",
    key: "database.colorBooleanColumns",
    value: "false",
  });
});

test("Table Coloring Options › a row filter keeps the wash of the rows left", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();

  // Each column in its own range: a range taken from the one row left would be a single value, and plain.
  await (await coloringOption(page, "Diverging")).click();
  await (await coloringOption(page, "Each Column Independently")).click();
  await expect.poll(() => washes(grid, AMOUNT)).toBe(4);
  const [, , , highest] = await columnColors(grid, AMOUNT);

  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("textbox", { name: "Search in results" }).fill("BARBARA");
  await page.getByRole("checkbox", { name: "Filter rows", exact: true }).check();
  // The header and BARBARA's row, whose amount is still the highest of the four loaded.
  await expect(grid.getByRole("row")).toHaveCount(2);
  expect(await columnColors(grid, AMOUNT)).toEqual([highest]);
});
