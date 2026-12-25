import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const COLUMNS = ["id", "客户名称和收货地址", "delivery_address"];

/** Opens public.customer of a writable PostgreSQL source in the table editor, with `count` rows. */
async function openTable(page: Page, count: number) {
  await page.evaluate(
    async ({ names, count }) => {
      const storePath = "/src/features/database/store.ts";
      const tableInputPath = "/src/features/database/tableInput.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { useDatabase } = await import(/* @vite-ignore */ storePath);
      const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
      const { editorService } = await import(/* @vite-ignore */ contributionsPath);
      const result = {
        statement: "",
        columns: names.map((name) => ({ name, typeName: "TEXT" })),
        rows: Array.from({ length: count }, (_, i) => [String(i + 1), "x", "y"]),
        affected: null,
        hasMore: false,
        elapsedMs: 1,
        executionMs: 1,
      };
      const details = {
        columns: names.map((name) => ({
          name,
          dataType: "text",
          nullable: true,
          default: null,
          primaryKey: name === "id",
        })),
        indexes: [],
        foreignKeys: [],
        triggers: [],
      };
      window.__ipc.handlers.db_table_page = () => ({ result: { ...result, truncated: [] }, details, offset: 0 });
      window.__ipc.handlers.cancel_request = () => null;
      useDatabase.setState({
        loaded: true,
        sources: [{ id: "shop", name: "Shop", driver: "postgres", readOnly: false }],
      });
      await editorService().openInput(tableInput("shop", "public", "customer"), { focus: true });
    },
    { names: COLUMNS, count },
  );
  const grid = page.getByRole("grid", { name: "customer data", exact: true });
  await expect(grid.getByRole("gridcell").first()).toHaveText("1");
  return grid;
}

test.beforeEach(async ({ workbench: page }) => stubDesktop(page));

for (const size of [13, 20])
  test(`columns are wide enough for their names at font size ${size}`, async ({ workbench: page }) => {
    // `!important`: the settings set the variable too, when they load.
    await page.addStyleTag({ content: `:root { --openidea-editor-font-size: ${size}px !important; }` });
    const grid = await openTable(page, 3);
    await expect(grid).toHaveCSS("font-size", `${size}px`);
    for (const name of COLUMNS) {
      const header = grid.getByRole("columnheader").filter({ hasText: name }).getByText(name, { exact: true });
      await expect(header).toBeVisible();
      expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    }
  });

test("Add Row selects the new row and scrolls to it", async ({ workbench: page }) => {
  const grid = await openTable(page, 200);
  await page.getByRole("button", { name: "Add Row", exact: true }).click();
  const added = grid.getByRole("gridcell", { selected: true });
  await expect(added).toHaveCount(1);
  await expect(added).toBeInViewport({ ratio: 1 });
  await expect(grid).toBeFocused();
  expect(await grid.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
});
