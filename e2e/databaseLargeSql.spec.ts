import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

function makeClickHouseJsonEachRow(targetBytes: number): string {
  const header = "INSERT INTO events (id, ts, kind, msg) FORMAT JSONEachRow\n";
  const rows: string[] = [];
  let bytes = header.length;
  for (let i = 1; bytes < targetBytes; i++) {
    const pad = "x".repeat(i % 200 === 0 ? 1200 : 80);
    const row = `{"id":${i},"ts":"2026-01-01 00:00:00","kind":"metric","msg":"${pad}"}\n`;
    rows.push(row);
    bytes += row.length;
  }
  return header + rows.join("");
}

async function setupClickHouseConsole(page: Page, id: string, consolePath: string, initialText: string) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ id, consolePath, initialText }) => {
      const storePath = "/src/features/database/store.ts";
      const projectPath = "/src/platform/project.ts";
      const backendPath = "/src/editor/core/backend.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { useDatabase, bindConsole } = await import(storePath);
      const { useProject } = await import(projectPath);
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(contributionsPath);

      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...(settings ?? {}),
          editor: { ...(settings?.editor ?? {}), maxCodeInsightFileSizeMb: 1 },
        } as never,
      });

      const source = { id, name: "ClickHouse Demo", driver: "clickhouse", database: "analytics" };
      Object.assign(window.__ipc.handlers, {
        db_sources: () => [source],
        db_connected: () => [id],
        db_databases: () => ({ names: ["analytics"], current: "analytics" }),
        db_schemas: () => ["default"],
        db_completion: () => ({
          defaultSchema: "default",
          tables: [
            {
              schema: "default",
              name: "events",
              columns: [
                { name: "id", type: "UInt64" },
                { name: "ts", type: "DateTime" },
                { name: "kind", type: "String" },
                { name: "msg", type: "String" },
              ],
            },
          ],
          foreignKeys: [],
        }),
        db_statements: ({ text }: { text: string }) => [{ from: 0, to: text.length }],
      });

      docBackend().files.set(consolePath, initialText);
      useDatabase.setState({ sources: [source], loaded: true, connected: new Set([id]), schemas: {}, databases: {} });
      bindConsole(consolePath, id);
      await editorService().openFile(consolePath, { focus: true });
    },
    { id, consolePath, initialText },
  );
}

test("disables DB console code insight after pasting large ClickHouse SQL without invoking db_statements", async ({
  workbench: page,
}) => {
  const consolePath = "/app-data/consoles/db/ch-demo/console_1.sql";
  const smallSql = 'INSERT INTO events (id, msg) FORMAT JSONEachRow\n{"id":1,"msg":"ok"}\n';
  await setupClickHouseConsole(page, "ch-demo", consolePath, smallSql);

  const toolbar = page.getByRole("toolbar", { name: "Query Console", exact: true });
  await expect(toolbar).toBeVisible();
  await expect.poll(async () => (await ipcCalls(page, "db_statements")).length).toBeGreaterThanOrEqual(1);

  const largeBanner = page.getByRole("status").filter({ hasText: /Code insight is disabled/ });
  await expect(largeBanner).toHaveCount(0);

  const bigSql = makeClickHouseJsonEachRow(1_150_000);

  const content = page.locator(".cm-content:visible").last();
  await content.click();
  await page.keyboard.press("Meta+a");
  const stmtCallsBeforePaste = (await ipcCalls(page, "db_statements")).length;
  await content.evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, bigSql);

  await expect(largeBanner.first()).toBeVisible();
  await expect(toolbar).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(async (name) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(name);
    }, theme);
    await page.setViewportSize({ width: 640, height: 720 });
    await expect
      .poll(() =>
        largeBanner.first().evaluate((panel) => {
          return panel.scrollWidth <= panel.clientWidth + 1;
        }),
      )
      .toBe(true);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  expect((await ipcCalls(page, "db_statements")).length).toBe(stmtCallsBeforePaste);
  await expect.poll(() => page.locator("body").innerText()).not.toContain("tauri://localhost");
});

test("reopens persisted large DB console without running SQL statement splitting or code insight", async ({
  workbench: page,
}) => {
  const consolePath = "/app-data/consoles/db/ch-reopen/console_6.sql";
  const bigSql = makeClickHouseJsonEachRow(1_150_000);
  await setupClickHouseConsole(page, "ch-reopen", consolePath, bigSql);

  await expect(page.getByRole("toolbar", { name: "Query Console", exact: true })).toBeVisible();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /Code insight is disabled/ })
      .first(),
  ).toBeVisible();
  await page.waitForTimeout(300);

  expect(await ipcCalls(page, "db_statements")).toHaveLength(0);
  await expect.poll(() => page.locator("body").innerText()).not.toContain("tauri://localhost");
});
