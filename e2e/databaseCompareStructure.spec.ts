import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

async function openTree(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { loadSchemas, loadSources, useDatabase } = await import(/* @vite-ignore */ storePath);
    const { toolWindowService } = await import(/* @vite-ignore */ servicesPath);
    const column = (name: string, dataType: string) => ({
      name,
      dataType,
      nullable: false,
      default: null,
      primaryKey: name === "id",
    });
    Object.assign(window.__ipc.handlers, {
      db_saved_catalog: () => null,
      db_sources: () => [{ id: "pg", name: "Shop", driver: "postgres", options: { singleDatabase: true } }],
      db_connected: () => ["pg"],
      db_connect: () => null,
      db_schemas: () => ["public", "reporting"],
      db_tables: () => [{ name: "orders", kind: "table" }],
      db_table_details: ({ schema }: { schema: string }) => ({
        columns: [column("id", "bigint"), ...(schema === "public" ? [column("total", "numeric")] : [])],
        indexes: [],
        foreignKeys: [],
        triggers: [],
      }),
    });
    await loadSources();
    await loadSchemas("pg");
    useDatabase.setState({ treeExpanded: new Set(["pg"]) });
    toolWindowService().show("database", true);
  });
  return page.getByRole("tree", { name: "Data sources" });
}

test("the shortcut compares two selected schemas, the last one as the target", async ({ workbench: page }) => {
  const tree = await openTree(page);
  await tree.getByText("public", { exact: true }).click();
  await tree.getByText("reporting", { exact: true }).click({ modifiers: ["Meta"] });
  await page.keyboard.press("Meta+d");
  const dialog = page.getByRole("dialog", { name: "Compare Structure" });
  await expect(dialog.getByText("Migrates Shop.reporting to match Shop.public")).toBeVisible();
  await expect(dialog.getByRole("tree", { name: "Differences" }).getByText("total", { exact: true })).toBeVisible();
  await expect(dialog.getByText("1 of 1 tables differ")).toBeVisible();
});

test("a generated column and a plain one of the same type differ, and the script keeps the expression", async ({
  workbench: page,
}) => {
  const tree = await openTree(page);
  await page.evaluate(() => {
    const total = { name: "total", dataType: "integer", nullable: true, default: null, primaryKey: false };
    const computed = { generation: "computed", generationKind: "stored", generationExpression: "price * 3" };
    Object.assign(window.__ipc.handlers, {
      db_table_details: ({ schema }: { schema: string }) => ({
        columns: [schema === "public" ? { ...total, ...computed } : total],
        indexes: [],
        foreignKeys: [],
        triggers: [],
      }),
    });
  });
  await tree.getByText("public", { exact: true }).click();
  await tree.getByText("reporting", { exact: true }).click({ modifiers: ["Meta"] });
  await page.keyboard.press("Meta+d");
  const dialog = page.getByRole("dialog", { name: "Compare Structure" });
  await expect(
    dialog.getByText("integer → integer generated always as (price * 3) stored", { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByLabel("Migration script")).toContainText(
    "alter table reporting.orders add column total integer generated always as (price * 3) stored;",
  );
});

test("the toolbar button starts with the selected schema as the source", async ({ workbench: page }) => {
  const tree = await openTree(page);
  await tree.getByText("public", { exact: true }).click();
  await page
    .getByRole("toolbar", { name: "Database actions" })
    .getByRole("button", { name: /Compare Structure/ })
    .click();
  const dialog = page.getByRole("dialog", { name: "Compare Structure" });
  await expect(dialog.getByLabel("Source schema")).toHaveText("public");
  await expect(dialog.getByLabel("Target schema")).toHaveText("<schema>");
});

test("the shortcut still duplicates a data source", async ({ workbench: page }) => {
  const tree = await openTree(page);
  await tree.getByText("Shop", { exact: true }).click();
  await page.evaluate(() => Object.assign(window.__ipc.handlers, { db_save_sources: () => null }));
  await page.keyboard.press("Meta+d");
  await expect
    .poll(() => page.evaluate(() => window.__ipc.calls.some(({ cmd }) => cmd === "db_save_sources")))
    .toBe(true);
  await expect(page.getByRole("dialog", { name: "Compare Structure" })).toHaveCount(0);
});
