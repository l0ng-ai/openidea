import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.DB_BATCH_DROP_EVIDENCE;

async function openTablesTree(
  page: Page,
  opts: {
    theme?: "light" | "dark";
    driver?: "mysql" | "postgres";
    readOnly?: boolean;
    extraSource?: boolean;
  } = {},
) {
  const { theme = "light", driver = "mysql", readOnly = false, extraSource = false } = opts;
  await page.setViewportSize({ width: 1200, height: 800 });
  await stubDesktop(page);
  await page.evaluate(
    async ({ theme, driver, readOnly, extraSource }) => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme(theme);

      const storePath = "/src/features/database/store.ts";
      const servicesPath = "/src/workbench/contributions.ts";
      const { useDatabase, tablesKey } = await import(/* @vite-ignore */ storePath);
      const { toolWindowService } = await import(/* @vite-ignore */ servicesPath);

      const schema = driver === "postgres" ? "public" : "app";
      const tables = [
        { name: "orders", kind: "table" as const },
        { name: "customers", kind: "table" as const },
        { name: "invoices", kind: "table" as const },
        { name: "active_orders", kind: "view" as const },
        { name: "open_invoices", kind: "view" as const },
      ];
      Object.assign(window.__ipc.handlers, {
        db_connected: () => (extraSource ? ["shop", "other"] : ["shop"]),
        db_schemas: () => [schema],
        db_tables: () => tables,
        db_execute: ({ statements }: { statements: { text: string }[] }) =>
          statements.map((statement) => ({
            statement,
            result: { columns: [], rows: [], affected: 0, elapsedMs: 1 },
            error: null,
          })),
      });
      const sources = [
        {
          id: "shop",
          name: driver === "postgres" ? "Shop Postgres" : "Shop MySQL",
          driver,
          database: schema,
          ...(readOnly ? { readOnly: true } : {}),
          ...(driver === "postgres" ? { options: { singleDatabase: true } } : {}),
        },
        ...(extraSource ? [{ id: "other", name: "Archive MySQL", driver: "mysql" as const, database: "archive" }] : []),
      ];
      useDatabase.setState({
        loaded: true,
        foldersLoaded: true,
        sources,
        connected: new Set(extraSource ? ["shop", "other"] : ["shop"]),
        // The specs select ranges and read the SQL in the order `tables` lists them.
        naturalOrder: false,
        schemas: {
          shop: { status: "ok", value: [schema] },
          ...(extraSource ? { other: { status: "ok", value: ["archive"] } } : {}),
        },
        tables: {
          [tablesKey("shop", schema)]: { status: "ok", value: tables },
          ...(extraSource
            ? { [tablesKey("other", "archive")]: { status: "ok", value: [{ name: "logs", kind: "table" as const }] } }
            : {}),
        },
        treeExpanded: new Set([
          "shop",
          `shop/${schema}`,
          `shop/${schema}/tables`,
          `shop/${schema}/views`,
          ...(extraSource ? ["other", "other/archive", "other/archive/tables"] : []),
        ]),
      });
      toolWindowService().show("database", true);
    },
    { theme, driver, readOnly, extraSource },
  );
  return page.getByRole("tree", { name: "Data sources" });
}

const executedSql = (page: Page) =>
  page.evaluate(() =>
    window.__ipc.calls
      .filter(({ cmd }) => cmd === "db_execute")
      .map(({ args }) => ((args.statements as { text: string }[]) ?? []).map((s) => s.text)),
  );

for (const theme of ["light", "dark"] as const) {
  test(`drops multiple selected tables with count label and DDL preview (${theme})`, async ({ workbench: page }) => {
    const tree = await openTablesTree(page, { theme });
    const orders = tree.getByText("orders", { exact: true });
    const invoices = tree.getByText("invoices", { exact: true });
    await orders.click();
    await invoices.click({ modifiers: ["Shift"] });
    await expect(tree.getByRole("treeitem", { selected: true })).toHaveCount(3);
    await orders.click({ button: "right" });

    const menu = page.getByRole("menu", { name: "Context menu" });
    const dropItem = menu.getByRole("menuitem", { name: /Drop 3 Tables…/ });
    await expect(dropItem).toBeVisible();
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-menu-${theme}.png`, animations: "disabled" });

    await dropItem.click();
    const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
    await expect(dialog.getByText("orders, customers, invoices", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Preview SQL")).toHaveText(
      "drop table app.orders;\ndrop table app.customers;\ndrop table app.invoices;",
    );
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-dialog-${theme}.png`, animations: "disabled" });

    await dialog.getByRole("checkbox", { name: "Use IF EXISTS syntax" }).check();
    await expect(dialog.getByLabel("Preview SQL")).toHaveText(
      "drop table if exists app.orders;\ndrop table if exists app.customers;\ndrop table if exists app.invoices;",
    );

    await dialog.getByRole("button", { name: "OK" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await executedSql(page)).toEqual([
      ["drop table if exists app.orders", "drop table if exists app.customers", "drop table if exists app.invoices"],
    ]);
  });
}

test("drops multiple views via Delete key and disables Drop on cross-source and read-only selections", async ({
  workbench: page,
}) => {
  const tree = await openTablesTree(page, { extraSource: true });
  const v1 = tree.getByText("active_orders", { exact: true });
  const v2 = tree.getByText("open_invoices", { exact: true });
  await v1.click();
  await v2.click({ modifiers: ["Meta"] });
  await v1.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /Drop 2 Views…/ })).toBeEnabled();
  await page.keyboard.press("Escape");

  // Delete key uses the same batch drop path.
  await page.keyboard.press("Delete");
  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await expect(dialog.getByText("active_orders, open_invoices", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Preview SQL")).toHaveText(
    "drop view app.active_orders;\ndrop view app.open_invoices;",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  const orders = tree.getByText("orders", { exact: true });
  // Cross-source tables disable Drop.
  const otherLog = tree.getByText("logs", { exact: true });
  await orders.click();
  await otherLog.click({ modifiers: ["Meta"] });
  await orders.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /Drop…/ })).toBeDisabled();
  await page.keyboard.press("Escape");
});

test("stops on first failure, reports dropped and failed tables, and retries only the remaining tables", async ({
  workbench: page,
}) => {
  const tree = await openTablesTree(page, { driver: "postgres" });
  await page.evaluate(() => {
    let attempt = 0;
    const dropped = new Set<string>();
    const allTables = [
      { name: "orders", kind: "table" as const },
      { name: "customers", kind: "table" as const },
      { name: "invoices", kind: "table" as const },
      { name: "active_orders", kind: "view" as const },
      { name: "open_invoices", kind: "view" as const },
    ];
    window.__ipc.handlers.db_tables = () => allTables.filter((t) => !dropped.has(t.name));
    window.__ipc.handlers.db_execute = (args) => {
      const statements = args.statements as { text: string }[];
      attempt++;
      if (attempt === 1) {
        dropped.add("orders");
        return [
          { statement: statements[0], result: { columns: [], rows: [], affected: 0, elapsedMs: 1 }, error: null },
          { statement: statements[1], result: null, error: "other objects depend on table customers" },
        ];
      }
      for (const s of statements) {
        const m = /\.([a-z_]+)/.exec(s.text);
        if (m) dropped.add(m[1]!);
      }
      return statements.map((statement) => ({
        statement,
        result: { columns: [], rows: [], affected: 0, elapsedMs: 1 },
        error: null,
      }));
    };
  });

  const orders = tree.getByText("orders", { exact: true });
  const invoices = tree.getByText("invoices", { exact: true });
  await orders.click();
  await invoices.click({ modifiers: ["Shift"] });
  await orders.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Drop 3 Tables…/ }).click();

  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await dialog.getByRole("button", { name: "OK" }).click();

  await expect(dialog.getByRole("alert")).toContainText("Dropped: orders");
  await expect(dialog.getByRole("alert")).toContainText("Failed on customers: other objects depend on table customers");
  await expect(dialog.getByText("customers, invoices", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Preview SQL")).toHaveText(
    "drop table public.customers;\ndrop table public.invoices;",
  );

  // Cancelling after partial failure and pressing Delete in the tree targets only the remaining 2 tables.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(tree.getByText("orders", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Delete");
  const retryDialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await expect(retryDialog.getByText("customers, invoices", { exact: true })).toBeVisible();
  await expect(retryDialog.getByLabel("Preview SQL")).toHaveText(
    "drop table public.customers;\ndrop table public.invoices;",
  );

  // Enable CASCADE and confirm the remaining tables; subsequent Delete is a no-op.
  await retryDialog.getByRole("checkbox", { name: "Use DROP CASCADE syntax" }).check();
  await retryDialog.getByRole("button", { name: "OK" }).click();
  await expect(retryDialog).toHaveCount(0);
  await page.keyboard.press("Delete");
  await expect(page.getByRole("dialog", { name: "Confirm Drop" })).toHaveCount(0);
  expect(await executedSql(page)).toEqual([
    ["drop table public.orders", "drop table public.customers", "drop table public.invoices"],
    ["drop table public.customers cascade", "drop table public.invoices cascade"],
  ]);
});

for (const theme of ["light", "dark"] as const) {
  test(`drops tables and views together, views first (${theme})`, async ({ workbench: page }) => {
    const tree = await openTablesTree(page, { theme });
    const orders = tree.getByText("orders", { exact: true });
    await orders.click();
    await tree.getByText("active_orders", { exact: true }).click({ modifiers: ["Meta"] });
    await orders.click({ button: "right" });
    const item = page.getByRole("menuitem", { name: /Drop 2 Objects…/ });
    await expect(item).toBeEnabled();
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/mixed-menu-${theme}.png`, animations: "disabled" });
    await item.click();
    const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
    await expect(dialog.getByLabel("Preview SQL")).toHaveText("drop view app.active_orders;\ndrop table app.orders;");
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/mixed-dialog-${theme}.png`, animations: "disabled" });
    await dialog.getByRole("button", { name: "OK" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await executedSql(page)).toEqual([["drop view app.active_orders", "drop table app.orders"]]);
  });
}

test("disables Drop on a read-only data source", async ({ workbench: page }) => {
  const tree = await openTablesTree(page, { readOnly: true });
  const orders = tree.getByText("orders", { exact: true });
  const invoices = tree.getByText("invoices", { exact: true });
  await orders.click();
  await invoices.click({ modifiers: ["Shift"] });
  await orders.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /Drop…/ })).toBeDisabled();
});
