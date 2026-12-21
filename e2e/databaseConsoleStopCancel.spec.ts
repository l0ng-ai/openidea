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
