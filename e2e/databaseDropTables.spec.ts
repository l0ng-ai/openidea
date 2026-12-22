import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const tables = ["orders", "customers", 'Line "Items"'];
async function openTree(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async (tables) => {
    const storePath = "/src/features/database/store.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(storePath);
    const { toolWindowService } = await import(servicesPath);
    let attempts = 0;
    Object.assign(window.__ipc.handlers, {
      db_connected: () => [],
      db_execute: ({ statements }: { statements: { text: string }[] }) =>
        statements.map((statement) => ({
          statement,
          error: ++attempts === 2 ? "permission denied for table customers" : null,
        })),
    });
    useDatabase.setState({
      loaded: true,
      foldersLoaded: true,
      sources: [{ id: "shop", name: "Fixture shop", driver: "sqlite" }],
      schemas: { shop: { status: "ok", value: ["main"] } },
      tables: {
        "shop\u0000main": {
          status: "ok",
          value: [...tables.map((name) => ({ name, kind: "table" })), { name: "daily_totals", kind: "view" }],
        },
      },
      treeExpanded: new Set(["shop", "shop/main", "shop/main/tables", "shop/main/views"]),
    });
    toolWindowService().show("database", true);
  }, tables);
  return page.getByRole("tree", { name: "Data sources" });
}

test("drops the selected tables, stops at the first failure and keeps the rest", async ({ workbench: page }) => {
  const tree = await openTree(page);
  await tree.getByText("orders", { exact: true }).click();
  await tree.getByText("customers", { exact: true }).click({ modifiers: ["Meta"] });
  await tree.getByText("customers", { exact: true }).click({ button: "right" });
  await page.screenshot({ path: test.info().outputPath("menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Drop 2 Tables…" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await expect(dialog.getByLabel("Preview SQL")).toHaveText("drop table orders;\ndrop table customers;");
  await page.screenshot({ path: test.info().outputPath("dialog.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog.getByLabel("Preview SQL")).toHaveText("drop table customers;");
  const executed = await page.evaluate(() =>
    window.__ipc.calls
      .filter(({ cmd }) => cmd === "db_execute")
      .map(({ args }) => (args as { statements: { text: string }[] }).statements[0]!.text),
  );
  expect(executed).toEqual(["drop table orders", "drop table customers"]);
});

test("disabled with a view and a table of different kinds in the selection, cancel runs nothing", async ({
  workbench: page,
}) => {
  const tree = await openTree(page);
  await tree.getByText("orders", { exact: true }).click();
  await tree.getByText("daily_totals", { exact: true }).click({ modifiers: ["Meta"] });
  await tree.getByText("orders", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Drop 2 Objects…" }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await expect(dialog.getByLabel("Preview SQL")).toHaveText("drop view daily_totals;\ndrop table orders;");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.__ipc.calls.filter(({ cmd }) => cmd === "db_execute"))).toEqual([]);
});
