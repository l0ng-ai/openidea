import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openConsoleWithHangingMetadata(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, bindConsole } = await import(storePath);
    const { editorService, toolWindowService } = await import(contributionsPath);

    const id = "ch-synthetic";
    const path = "/app-data/consoles/db/ch-synthetic/console_1.sql";
    const source = {
      id,
      name: "Analytics CH",
      driver: "clickhouse",
      host: "127.0.0.1",
      port: 8123,
      database: "analytics",
      readOnly: true,
    };

    let rejectExecute: ((reason?: unknown) => void) | undefined;
    Object.assign(window.__ipc.handlers, {
      db_sources: () => [source],
      db_source_folders: () => [],
      db_connected: () => [id],
      db_databases: () => ({ names: ["analytics"], current: "analytics" }),
      db_schemas: () => ["analytics"],
      // Simulate cold huge catalog completion hanging indefinitely in the background.
      db_completion: () => new Promise(() => {}),
      db_statements: () => [{ from: 0, to: 37, text: "SELECT count() FROM analytics.events" }],
      db_execute: () =>
        new Promise((_resolve, reject) => {
          rejectExecute = reject;
        }),
      cancel_request: () => {
        rejectExecute?.({ kind: "cancelled", message: "Cancelled" });
        return null;
      },
      read_text_file: () => "SELECT count() FROM analytics.events;",
      write_text_file: () => null,
    });

    useDatabase.setState({
      sources: [source],
      loaded: true,
      connected: new Set([id]),
      schemas: {},
      databases: {},
      completion: {},
      results: [],
      output: [],
      running: {},
      executions: {},
    });
    toolWindowService().show("database", true);
    bindConsole(path, id);
    await editorService().openFile(path, { focus: true });
  });
}

test("Stop button immediately cancels a stalled ClickHouse query without waiting on cold completion", async ({
  workbench: page,
}) => {
  await openConsoleWithHangingMetadata(page);

  const toolbar = page.getByRole("toolbar", { name: "Query Console", exact: true });
  await expect(toolbar).toBeVisible();
  await toolbar
    .getByRole("button", { name: /^Execute/, exact: false })
    .first()
    .click();

  await expect.poll(async () => (await ipcCalls(page, "db_execute")).length).toBe(1);
  const stopButton = page.locator('section[aria-label="Database Output"]').getByRole("button", { name: "Stop" });
  await expect(stopButton).toBeVisible();

  await stopButton.click();
  await expect.poll(async () => (await ipcCalls(page, "cancel_request")).length).toBe(1);
  await expect(stopButton).toBeHidden({ timeout: 2000 });
  await expect(page.locator('section[aria-label="Database Output"]')).toContainText("Cancelled");
});

test("⌘F2 cancels the statement the focused console runs", async ({ workbench: page }) => {
  await openConsoleWithHangingMetadata(page);
  const toolbar = page.getByRole("toolbar", { name: "Query Console", exact: true });
  const cancel = toolbar.getByRole("button", { name: "Cancel Running Statements", exact: true });
  await expect(cancel).toBeDisabled();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Meta+Enter");
  await expect.poll(async () => (await ipcCalls(page, "db_execute")).length).toBe(1);
  await expect(cancel).toBeEnabled();

  await page.keyboard.press("Meta+F2");
  const [execute] = await ipcCalls(page, "db_execute");
  await expect.poll(() => ipcCalls(page, "cancel_request")).toEqual([{ id: execute!.request }]);
  await expect(cancel).toBeDisabled();
});

test("the table editor cancels a filter's query and shows the earlier rows", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const details = {
      columns: [
        { name: "id", dataType: "int4", primaryKey: true, nullable: false, default: null },
        { name: "name", dataType: "text", primaryKey: false, nullable: false, default: null },
      ],
      indexes: [],
      foreignKeys: [],
      triggers: [],
    };
    const result = {
      statement: "SELECT * FROM users",
      columns: [
        { name: "id", typeName: "INT4" },
        { name: "name", typeName: "TEXT" },
      ],
      rows: [
        ["1", "Ann"],
        ["2", "Bob"],
      ],
      affected: null,
      hasMore: false,
      elapsedMs: 1,
      executionMs: 1,
      truncated: [],
    };
    // A filtered page never arrives by itself, only its cancellation.
    let rejectPage: ((reason: unknown) => void) | undefined;
    Object.assign(window.__ipc.handlers, {
      db_table_page: ({ filter }: Record<string, unknown>) =>
        filter ? new Promise((_resolve, reject) => (rejectPage = reject)) : { result, details, offset: 0 },
      db_table_details: () => details,
      cancel_request: () => {
        rejectPage?.({ kind: "cancelled", message: "Cancelled" });
        return null;
      },
    });
    const storePath = "/src/features/database/store.ts";
    const tableInputPath = "/src/features/database/tableInput.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    const { tableInput } = await import(/* @vite-ignore */ tableInputPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "shop", name: "Shop", driver: "postgres" }],
      connected: new Set(["shop"]),
    });
    await editorService().openInput(tableInput("shop", "public", "users"), { focus: true });
  });
  const cancel = page
    .getByRole("toolbar", { name: "Table actions", exact: true })
    .getByRole("button", { name: "Cancel Running Statements", exact: true });
  const where = page.getByRole("textbox", { name: "WHERE filter" });
  const applyFilter = async () => {
    await where.fill("id > 1");
    await where.press("Escape");
    await where.press("Enter");
  };
  await expect(page.getByRole("gridcell", { name: "Bob" })).toBeVisible();
  await expect(cancel).toBeDisabled();
  // Development mode mounts the editor twice, which cancels the first mount's load.
  await page.evaluate(() => void (window.__ipc.calls.length = 0));

  // The focus is still in the filter field.
  await applyFilter();
  await expect(cancel).toBeEnabled();
  await page.keyboard.press("Meta+F2");
  await expect(cancel).toBeDisabled();
  await expect(where).toHaveValue("");
  await expect(page.getByRole("gridcell", { name: "Bob" })).toBeVisible();

  // Find Action offers it for the table behind the popup.
  await applyFilter();
  await expect(cancel).toBeEnabled();
  await page.keyboard.press("Meta+Shift+a");
  await page.keyboard.type("Cancel Running Statements");
  await expect(page.getByRole("option", { name: /Cancel Running Statements/ }).first()).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(cancel).toBeDisabled();

  await applyFilter();
  await cancel.click();
  await expect(cancel).toBeDisabled();
  await expect(page.getByRole("gridcell", { name: "Bob" })).toBeVisible();
  // One query per filter, none for the restored rows, each cancelled by its own id.
  const requests = (await ipcCalls(page, "db_table_page")).map((call) => ({ id: call.request }));
  expect(requests).toHaveLength(3);
  expect(await ipcCalls(page, "cancel_request")).toEqual(requests);
});
