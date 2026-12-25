import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const pair = ["sample_a", 'Sample "B"'] as const;
async function openTree(page: Page, driver: "postgres" | "sqlServer" = "postgres") {
  await stubDesktop(page);
  await page.evaluate(
    async ({ driver, pair }) => {
      const storePath = "/src/features/database/store.ts";
      const servicesPath = "/src/workbench/contributions.ts";
      const { useDatabase } = await import(storePath);
      const { toolWindowService } = await import(servicesPath);
      const value = { names: ["maintenance", ...pair, "untouched"], current: "maintenance" };
      Object.assign(window.__ipc.handlers, {
        db_server_version: () => 150000,
        db_drop_database: () => null,
        db_disconnect: () => null,
        db_connected: () => [],
        db_databases: () => value,
      });
      useDatabase.setState({
        loaded: true,
        foldersLoaded: true,
        sources: [{ id: "fixture", name: "Fixture server", driver, introspection: { allDatabases: true } }],
        databases: { fixture: { status: "ok", value } },
        treeExpanded: new Set(["fixture"]),
      });
      toolWindowService().show("database", true);
    },
    { driver, pair },
  );
  return page.getByRole("tree", { name: "Data sources" });
}

const destructiveCalls = (page: Page) =>
  page.evaluate(() => window.__ipc.calls.filter(({ cmd }) => cmd === "db_drop_database" || cmd === "db_disconnect"));

for (const driver of ["postgres", "sqlServer"] as const) {
  for (const force of [false, true]) {
    test(`${driver} drops exactly the confirmed databases (close other sessions: ${force})`, async ({
      workbench: page,
    }) => {
      const tree = await openTree(page, driver);
      const first = tree.getByText(pair[0], { exact: true });
      await first.click();
      await tree.getByText(pair[1], { exact: true }).click({ modifiers: ["Meta"] });
      await first.click({ button: "right" });
      await expect(tree.getByRole("treeitem", { selected: true })).toHaveCount(2);
      await page.getByRole("menuitem", { name: /Drop…/ }).click();
      const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
      if (force) await dialog.getByRole("checkbox", { name: "Close the sessions of other clients" }).check();
      const names = [pair[0], driver === "postgres" ? '"Sample ""B"""' : '[Sample "B"]'];
      const statements = names.map((name) =>
        force && driver === "sqlServer"
          ? `alter database ${name} set single_user with rollback immediate;\ndrop database ${name};`
          : `drop database ${name}${force ? " with (force)" : ""};`,
      );
      await page.screenshot({ path: test.info().outputPath("confirm-drop.png"), animations: "disabled" });
      await expect(dialog.getByLabel("Preview SQL")).toHaveText(statements.join("\n"));
      await expect(dialog.getByText(pair.join(", "), { exact: true })).toBeVisible();
      expect(await destructiveCalls(page)).toEqual([]);
      // A later selection change does not change what the open dialog confirms.
      await page.evaluate(async () => {
        const path = "/src/features/database/store.ts";
        const { useDatabase } = await import(path);
        useDatabase.setState({ selectedNodes: [], selectedNode: null });
      });
      await dialog.getByRole("button", { name: "OK" }).click();
      await expect(dialog).toHaveCount(0);
      expect(await destructiveCalls(page)).toEqual(
        pair.flatMap((database, i) => [
          { cmd: "db_disconnect", args: { id: `fixture:${database}`, wholeSource: null } },
          { cmd: "db_drop_database", args: { id: "fixture", database, statement: statements[i] } },
        ]),
      );
    });
  }
}

test("retries only the failed database and those not yet attempted", async ({ workbench: page }) => {
  const tree = await openTree(page);
  await page.evaluate(() => {
    let attempts = 0;
    window.__ipc.handlers.db_drop_database = () => {
      if (++attempts === 2) throw { kind: "internal", message: "Fixture database is busy", data: null };
      return null;
    };
  });
  await tree.getByText(pair[0], { exact: true }).click();
  await tree.getByText("untouched", { exact: true }).click({ modifiers: ["Shift"] });
  await tree.getByText(pair[1], { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /Drop…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  const ok = dialog.getByRole("button", { name: "OK" });
  await ok.click();
  await expect(dialog.getByLabel("Preview SQL")).toHaveText('drop database "Sample ""B""";\ndrop database untouched;');
  await expect(dialog.getByText('Sample "B", untouched', { exact: true })).toBeVisible();
  await expect(dialog.getByRole("alert")).toContainText("Fixture database is busy");
  const dropped = async () =>
    (await destructiveCalls(page)).filter(({ cmd }) => cmd === "db_drop_database").map(({ args }) => args.database);
  expect(await dropped()).toEqual([...pair]);
  await ok.click();
  await expect(dialog).toHaveCount(0);
  expect(await dropped()).toEqual([...pair, pair[1], "untouched"]);
});

test("right-click outside a selection confirms just that database; cancel does nothing", async ({
  workbench: page,
}) => {
  const tree = await openTree(page);
  await tree.getByText(pair[0], { exact: true }).click();
  await tree.getByText(pair[1], { exact: true }).click({ modifiers: ["Meta"] });
  await tree.getByText("untouched", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /Drop…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Confirm Drop" });
  await expect(dialog.getByLabel("Preview SQL")).toHaveText("drop database untouched;");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await destructiveCalls(page)).toEqual([]);
});
