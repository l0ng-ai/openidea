import { expect, stubDesktop, test } from "./fixtures";

const ROWS = 60;

/** Opens table `orders` of the PostgreSQL source `shop`, with more rows than the editor shows at once. */
test.beforeEach(async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async (rowCount) => {
    const column = (name: string, dataType: string, primaryKey = false) => ({
      name,
      dataType,
      primaryKey,
      nullable: !primaryKey,
      default: null,
    });
    const details = {
      columns: [column("id", "int8", true), column("customer", "text"), column("status", "text")],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    };
    const result = {
      statement: "",
      columns: [
        { name: "id", typeName: "INT8" },
        { name: "customer", typeName: "TEXT" },
        { name: "status", typeName: "TEXT" },
      ],
      rows: Array.from({ length: rowCount }, (_, i) => [String(i + 1), `customer-${i + 1}`, "open"]),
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
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres" }],
      connected: new Set(["shop"]),
    });
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    await editorService().openInput(tableInput("shop", "public", "orders"), { focus: true });
  }, ROWS);
  await expect(page.getByRole("gridcell", { name: "customer-1", exact: true })).toBeVisible();
});

test("a click at the pager's height, beside it, selects the cell of the row drawn there", async ({
  workbench: page,
}) => {
  const pager = (await page.getByRole("toolbar", { name: "Table pages" }).boundingBox())!;
  const firstCustomer = (await page.getByRole("gridcell", { name: "customer-1", exact: true }).boundingBox())!;
  const y = pager.y + pager.height / 2;
  expect(firstCustomer.x + firstCustomer.width < pager.x).toBe(true);

  await page.mouse.click(firstCustomer.x + firstCustomer.width / 2, y);

  const selected = page.locator('[role="gridcell"][aria-selected="true"]');
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveText(/^customer-\d+$/);
  const cell = (await selected.boundingBox())!;
  expect(cell.y <= y && y <= cell.y + cell.height).toBe(true);
});

test("a row the selection moves down to stops above the pager", async ({ workbench: page }) => {
  const pager = (await page.getByRole("toolbar", { name: "Table pages" }).boundingBox())!;
  const selected = page.locator('[role="gridcell"][aria-selected="true"]');
  await page.getByRole("gridcell", { name: "customer-1", exact: true }).click();
  // Halfway down the grid scrolls for each row, at the end it has no more rows to scroll to.
  for (const stop of [ROWS / 2, ROWS]) {
    while ((await selected.textContent()) !== `customer-${stop}`) await page.keyboard.press("ArrowDown");
    const cell = (await selected.boundingBox())!;
    expect(cell.y + cell.height <= pager.y).toBe(true);
  }
});

test("a cell edited where the pager is drawn is moved clear of it", async ({ workbench: page }) => {
  const pager = (await page.getByRole("toolbar", { name: "Table pages" }).boundingBox())!;
  const firstCustomer = (await page.getByRole("gridcell", { name: "customer-1", exact: true }).boundingBox())!;

  await page.mouse.dblclick(firstCustomer.x + firstCustomer.width / 2, pager.y + pager.height / 2);

  const editor = (await page.getByRole("grid").getByRole("textbox").boundingBox())!;
  expect(editor.y + editor.height <= pager.y).toBe(true);
});

test("the wheel over the pager scrolls the rows under it", async ({ workbench: page }) => {
  const pager = (await page.getByRole("toolbar", { name: "Table pages" }).boundingBox())!;
  await page.mouse.move(pager.x + pager.width / 2, pager.y + pager.height / 2);

  await page.mouse.wheel(0, 240);

  await expect.poll(() => page.getByRole("grid").evaluate((grid) => grid.scrollTop)).toBe(240);
});
