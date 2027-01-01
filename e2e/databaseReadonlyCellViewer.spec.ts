import { expect, stubDesktop, test } from "./fixtures";

const SYNTHETIC_DDL = [
  "CREATE TABLE analytics.sample_events",
  "(",
  "    `event_date` Date,",
  "    `project_id` UInt32,",
  "    `payload` String",
  ")",
  "ENGINE = MergeTree",
  "ORDER BY (event_date, project_id)",
].join("\n");

test("double-clicking a non-JSON cell in a read-only grid opens a read-only viewer dialog with Copy", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async (ddl) => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, executeConsole, bindConsole } = await import(storePath);
    const { toolWindowService } = await import(contributionsPath);

    const id = "ch-synthetic";
    const path = "/app-data/consoles/db/ch-synthetic/console_2.sql";
    const source = {
      id,
      name: "Analytics CH",
      driver: "clickhouse",
      host: "127.0.0.1",
      port: 8123,
      database: "analytics",
      readOnly: true,
    };

    Object.assign(window.__ipc.handlers, {
      db_sources: () => [source],
      db_source_folders: () => [],
      db_connected: () => [id],
      db_databases: () => ({ names: ["analytics"], current: "analytics" }),
      db_schemas: () => ["analytics"],
      db_completion: () => ({ defaultSchema: "analytics", tables: [], foreignKeys: [] }),
      db_statements: () => [{ from: 0, to: 41, text: "SHOW CREATE TABLE analytics.sample_events" }],
      db_execute: () => [
        {
          statement: { from: 0, to: 41, text: "SHOW CREATE TABLE analytics.sample_events" },
          result: {
            statement: "SHOW CREATE TABLE analytics.sample_events",
            columns: [{ name: "statement", typeName: "String" }],
            rows: [[ddl]],
            affected: null,
            hasMore: false,
            elapsedMs: 12,
            executionMs: 10,
            truncated: [],
          },
          error: null,
        },
      ],
    });

    useDatabase.setState({
      sources: [source],
      loaded: true,
      connected: new Set([id]),
      completion: { [id]: { defaultSchema: "analytics", tables: [], foreignKeys: [] } },
      results: [],
      output: [],
    });
    toolWindowService().show("database", true);
    bindConsole(path, id);
    await executeConsole(path, "SHOW CREATE TABLE analytics.sample_events", 0, 41);
  }, SYNTHETIC_DDL);

  const grid = page.getByRole("grid");
  const cell = grid.getByRole("gridcell").first();
  await expect(cell).toBeVisible();

  await cell.dblclick();
  const dialog = page.getByRole("dialog", { name: "Value of statement" });
  await expect(dialog).toBeVisible();
  const textbox = dialog.getByRole("textbox", { name: "Value of statement" });
  await expect(textbox).toHaveValue(SYNTHETIC_DDL);
  await expect(textbox).toHaveJSProperty("readOnly", true);
  await expect(dialog.getByRole("button", { name: "Copy" })).toBeVisible();

  await dialog.getByRole("button", { name: "Close" }).last().click();
  await expect(dialog).toBeHidden();
});
