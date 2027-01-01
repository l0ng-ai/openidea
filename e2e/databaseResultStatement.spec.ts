import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

/** Longer than the popup shows at once. */
const REPORT = `SELECT id, email\nFROM customers\nWHERE id IN (\n${Array.from({ length: 60 }, (_, i) => `  ${i},`).join("\n")}\n  60)`;

test("SQL on a result shows its statement and finds it in the console", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, bindConsole } = await import(/* @vite-ignore */ storePath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    const path = "/app-data/consoles/db/shop/console.sql";
    const sources = [{ id: "shop", name: "Shop", driver: "postgres" }];
    const completion = { defaultSchema: "public", tables: [], foreignKeys: [] };
    const outcome = (statement: { text: string }) => ({
      statement,
      error: null,
      result: {
        statement: statement.text,
        columns: [{ name: "email", typeName: "TEXT" }],
        rows: [[statement.text.includes("customers") ? "customer-1@example.com" : "order-1"]],
        affected: null,
        hasMore: false,
        elapsedMs: 1,
        executionMs: 1,
        truncated: [],
      },
    });
    Object.assign(window.__ipc.handlers, {
      db_sources: () => sources,
      db_connected: () => ["shop"],
      db_completion: () => completion,
      db_statements: ({ text }: { text: string }) => {
        let offset = 0;
        return text.split(";").flatMap((part) => {
          const from = offset + part.length - part.trimStart().length;
          offset += part.length + 1;
          const sql = part.trim();
          return sql ? [{ from, to: from + sql.length, text: sql }] : [];
        });
      },
      db_execute_stream: ({ statements, onProgress }: { statements: Array<{ text: string }>; onProgress: unknown }) => {
        statements.forEach((statement, index) => {
          window.__ipc.send(onProgress, { type: "started", index });
          window.__ipc.send(onProgress, { type: "completed", index, outcome: outcome(statement) });
        });
        window.__ipc.send(onProgress, { type: "done", error: null });
        return null;
      },
      fs_probe: () => ({ size: 1, binary: false }),
    });
    useDatabase.setState({ sources, loaded: true, connected: new Set(["shop"]), completion: { shop: completion } });
    bindConsole(path, "shop");
    await editorService().openFile(path, { focus: true });
  });
  const editor = page.locator(".cm-editor:visible .cm-content[contenteditable=true]");
  await editor.focus();
  await editor.press("Meta+A");
  await page.keyboard.insertText(`SELECT * FROM orders;\n\n${REPORT};`);
  const consoleBar = page.getByRole("toolbar", { name: "Query Console", exact: true });
  await consoleBar.getByRole("button", { name: "Execute Script", exact: true }).click();
  await expect(page.getByRole("gridcell", { name: "customer-1@example.com", exact: true })).toBeVisible();

  const sql = page.getByRole("button", { name: "SQL", exact: true });
  const popup = page.getByRole("dialog", { name: "SQL", exact: true });
  await sql.click();
  await expect(popup.locator("pre")).toHaveText(REPORT, { useInnerText: true });
  // From the toolbar to the text, which the keys scroll.
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  const below = () => popup.locator("pre").evaluate((pre) => pre.getBoundingClientRect().bottom);
  const edge = await popup.evaluate((el) => el.getBoundingClientRect().bottom);
  await expect.poll(below).toBeLessThanOrEqual(edge);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect(sql).toBeFocused();

  // The statement moves down before it is looked for.
  await editor.focus();
  await editor.press("Meta+Home");
  await page.keyboard.insertText("-- first\n-- second\n");
  await expect(page.locator(".cm-editor:visible .cm-line").first()).toHaveText("-- first");
  await sql.click();
  await popup.getByRole("button", { name: "Navigate to Source", exact: true }).click();
  await expect(popup).toBeHidden();
  await expect(editor).toBeFocused();
  await expect(page.locator(".cm-editor:visible .cm-activeLine")).toHaveText("SELECT id, email");

  // The same on a result under its statement.
  await consoleBar.getByRole("button", { name: "In-Editor Results", exact: true }).click();
  await consoleBar.getByRole("button", { name: "Execute Script", exact: true }).click();
  const orders = page.locator(".cm-openidea-db-inline").first();
  await orders.getByRole("button", { name: "SQL", exact: true }).click();
  await expect(popup.locator("pre")).toHaveText("-- first\n-- second\nSELECT * FROM orders", { useInnerText: true });
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
});
