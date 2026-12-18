import { expect, test } from "./fixtures";

test("clicking the top-left corner cell selects the entire result grid", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(storePath);
    const { showServiceView } = await import(contributionsPath);
    const sql = "SELECT id, name, engine FROM default.events";
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "ch", name: "ClickHouse", driver: "clickhouse", readOnly: true }],
      consoles: { "console_1.sql": "ch" },
      results: [
        {
          id: 1,
          title: "Result 1",
          path: "console_1.sql",
          sourceId: "ch",
          outcome: {
            statement: { text: sql, from: 0, to: sql.length },
            error: null,
            result: {
              statement: sql,
              columns: [
                { name: "id", typeName: "UInt64" },
                { name: "name", typeName: "String" },
                { name: "engine", typeName: "String" },
              ],
              rows: [
                ["1", "alpha", "MergeTree"],
                ["2", "beta", "MergeTree"],
                ["3", "gamma", "ReplacingMergeTree"],
              ],
              affected: null,
              hasMore: false,
              elapsedMs: 12,
              executionMs: 12,
            },
          },
          page: 0,
          pageSize: 500,
        },
      ],
      activeResult: 1,
    });
    showServiceView(RESULTS_VIEW);
  });

  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  const cells = grid.getByRole("gridcell");
  await expect(cells).toHaveCount(9);

  await cells.nth(4).click();
  await expect(grid.locator('[role="gridcell"][aria-selected="true"]')).toHaveCount(1);

  const corner = grid.getByRole("button", { name: "Select All" });
  await corner.click();
  await expect(grid.locator('[role="gridcell"][aria-selected="true"]')).toHaveCount(9);
});
