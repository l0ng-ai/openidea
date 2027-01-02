import type { Locator, Page } from "@playwright/test";
import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

/**
 * Opens table `orders` of an editable PostgreSQL source, or a query's result with its rows, whose columns can be
 * dragged; `status` and `shipped_at` have NULLs and empty strings.
 */
async function openOrders(page: Page, view: "table" | "result" = "table"): Promise<Locator> {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.evaluate(async (view) => {
    const columns = ["id", "customer", "status", "shipped_at"].map((name, i) => ({
      name,
      dataType: i ? "text" : "int8",
      primaryKey: i === 0,
      nullable: i > 0,
      default: null,
    }));
    const details = { columns, indexes: [], foreignKeys: [], triggers: [] };
    const result = {
      statement: "",
      columns: columns.map((c) => ({ name: c.name, typeName: c.dataType })),
      rows: [
        ["1", "customer-1@example.com", "", "2026-03-02"],
        ["2", "customer-2@example.com", null, null],
        ["3", "customer-3@example.com", "open", null],
        ["4", "customer-4@example.com", null, ""],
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
    });
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(/* @vite-ignore */ storePath);
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService, showServiceView } = await import(/* @vite-ignore */ contributionsPath);
    useDatabase.setState({ loaded: true, sources: [{ id: "shop", name: "Shop", driver: "postgres" }] });
    if (view === "table") {
      await editorService().openInput(tableInput("shop", "public", "orders"), { focus: true });
      return;
    }
    const outcome = { statement: { text: "SELECT 1", from: 0, to: 8 }, error: null, result };
    useDatabase.setState({
      consoles: { "shop.sql": "shop" },
      results: [{ id: 1, title: "orders data", path: "shop.sql", sourceId: "shop", outcome, page: 0, pageSize: 500 }],
      activeResult: 1,
    });
    showServiceView(RESULTS_VIEW);
  }, view);
  const grid = page.getByRole("grid", { name: "orders data", exact: true });
  await expect(grid.getByRole("gridcell", { name: "customer-4@example.com", exact: true })).toBeVisible();
  return grid;
}

/** Sets the background of an entry of Settings › Editor › Color Scheme › Database, or clears it. */
async function setBackground(page: Page, entry: string, hex: string | null) {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill(entry);
  await settings.getByRole("treeitem", { name: "Database", exact: true }).click();
  await settings
    .getByRole("tree", { name: "Color scheme attributes", exact: true })
    .getByRole("treeitem", { name: entry, exact: true })
    .click();
  const background = settings.getByRole("checkbox", { name: "Background", exact: true });
  await background.setChecked(hex !== null);
  if (hex !== null) await settings.getByRole("textbox", { name: "Background hex", exact: true }).fill(hex);
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toHaveCount(0);
}

/** Data row `r` (0-based) of the grid; the header row comes first. */
const cell = (grid: Locator, r: number, c: number) =>
  grid
    .getByRole("row")
    .nth(r + 1)
    .getByRole("gridcell")
    .nth(c);

/** The colour an element shows: its background, or the nearest one behind it. */
function shown(el: Locator): Promise<string | null> {
  return el.evaluate((node) => {
    for (let e: Element | null = node; e; e = e.parentElement) {
      const { backgroundColor } = getComputedStyle(e);
      if (backgroundColor !== "rgba(0, 0, 0, 0)") return backgroundColor;
    }
    return null;
  });
}

const [CUSTOMER, STATUS, SHIPPED_AT] = [1, 2, 3];

test("a Null data background fills NULL cells under the selection and pending changes", async ({ workbench: page }) => {
  const grid = await openOrders(page);
  const plain = await shown(cell(grid, 0, CUSTOMER));
  expect(await shown(cell(grid, 1, STATUS))).toBe(plain);

  await setBackground(page, "Null data", "#ffd60a");
  const nullData = "rgb(255, 214, 10)";
  await expect.poll(() => shown(cell(grid, 1, STATUS))).toBe(nullData);
  // An empty string is no NULL.
  await expect(cell(grid, 0, STATUS)).toHaveText("");
  expect(await shown(cell(grid, 0, STATUS))).toBe(plain);

  // A selected NULL cell shows the selection, as a selected cell with text does; the NULL beside it keeps its colour.
  await cell(grid, 1, CUSTOMER).click();
  await expect(cell(grid, 1, CUSTOMER)).toHaveAttribute("aria-selected", "true");
  const selection = await shown(cell(grid, 1, CUSTOMER));
  await cell(grid, 1, STATUS).click();
  await expect(cell(grid, 1, STATUS)).toHaveAttribute("aria-selected", "true");
  expect(await shown(cell(grid, 1, STATUS))).toBe(selection);
  expect(selection === nullData).toBe(false);
  expect(await shown(cell(grid, 1, SHIPPED_AT))).toBe(nullData);

  // A cell changed to NULL shows the change, as a cell changed to a text does.
  await cell(grid, 2, STATUS).click();
  await cell(grid, 2, STATUS).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Set NULL/ }).click();
  await expect(cell(grid, 2, STATUS)).toHaveText("<null>");
  await cell(grid, 2, CUSTOMER).dblclick();
  await grid.getByRole("textbox", { name: "Edit customer", exact: true }).fill("customer-33@example.com");
  await page.keyboard.press("Enter");
  // So does a NULL in a deleted row.
  await cell(grid, 3, CUSTOMER).click();
  await cell(grid, 3, CUSTOMER).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete Rows/ }).click();
  await cell(grid, 0, CUSTOMER).click();
  const changed = await shown(cell(grid, 2, CUSTOMER));
  expect(await shown(cell(grid, 2, STATUS))).toBe(changed);
  const deleted = await shown(cell(grid, 3, CUSTOMER));
  expect(await shown(cell(grid, 3, STATUS))).toBe(deleted);
  expect([changed, deleted].filter((color) => color === nullData || color === plain)).toEqual([]);
});

async function toggleStripes(page: Page) {
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsPath);
    await executeAction("db.toggleAlternateRowColors");
  });
}

test("Alternating row color sets the stripes that Alternate Row Colors draws", async ({ workbench: page }) => {
  const grid = await openOrders(page);
  const plain = await shown(cell(grid, 0, CUSTOMER));
  const rows = () => Promise.all([0, 1, 2, 3].map((r) => shown(cell(grid, r, CUSTOMER))));

  await setBackground(page, "Alternating row color", "#cfe8ff");
  expect(await rows()).toEqual([plain, plain, plain, plain]);

  await toggleStripes(page);
  const stripe = "rgb(207, 232, 255)";
  await expect.poll(rows).toEqual([plain, stripe, plain, stripe]);
});

test("a dragged column covers the one it passes in stripes without a background", async ({ workbench: page }) => {
  const grid = await openOrders(page, "result");
  const plain = await shown(cell(grid, 0, STATUS));
  await toggleStripes(page);
  await setBackground(page, "Alternating row color", null);

  const header = (await grid.getByRole("columnheader", { name: "status" }).boundingBox())!;
  await page.mouse.move(header.x + 12, header.y + header.height / 2);
  await page.mouse.down();
  await page.mouse.move(header.x - 60, header.y + header.height / 2, { steps: 5 });
  // The cells' own colour: one without a colour shows the text of the column under it.
  const own = (r: number) => cell(grid, r, STATUS).evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect.poll(() => Promise.all([0, 1, 2, 3].map(own))).toEqual([plain, plain, plain, plain]);
  await page.mouse.up();
});
