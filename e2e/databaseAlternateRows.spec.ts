import type { Locator, Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, stubSettingsWrites, test } from "./fixtures";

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

/** Each data row of the grid: whether its background differs from the first data row's. */
function shadedRows(grid: Locator): Promise<boolean[]> {
  return grid.evaluate((el) => {
    const rows = [...el.querySelectorAll('[role="row"]')].slice(1);
    const plain = getComputedStyle(rows[0]!).backgroundColor;
    return rows.map((row) => getComputedStyle(row).backgroundColor !== plain);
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

test("Alternate Row Colors action shades every second row", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();
  expect(await shadedRows(grid)).toEqual([false, false, false, false]);

  await toggleAlternateRowColors(page);
  await expect.poll(() => shadedRows(grid)).toEqual([false, true, false, true]);
  expect(await ipcCalls(page, "settings_set")).toContainEqual({
    scope: "global",
    key: "database.alternateRowColors",
    value: "true",
  });

  // A selected cell of a shaded row shows the selection: it differs from the unselected cell beside it.
  const cells = grid.getByRole("row").nth(2).getByRole("gridcell");
  await cells.first().click();
  await expect(cells.first()).toHaveAttribute("aria-selected", "true");
  const background = (cell: Locator) => cell.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect((await background(cells.first())) === (await background(cells.nth(1)))).toBe(false);

  // The stripes go; the row of the selected cell keeps the current row's colour.
  await toggleAlternateRowColors(page);
  await expect.poll(() => shadedRows(grid)).toEqual([false, true, false, false]);
});

test("Settings › Tools › Database › Alternate row colors shades the open grid", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await showResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await expect(grid.getByRole("gridcell").first()).toBeVisible();

  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Alternate row colors");
  await settings.getByRole("treeitem", { name: "Database", exact: true }).click();
  const toggle = settings.getByRole("checkbox", { name: "Alternate row colors", exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();

  await expect.poll(() => shadedRows(grid)).toEqual([false, true, false, true]);
});
