import type { EditorView } from "@codemirror/view";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const alpha = "/dev/acme-api/inventory/console.sql";
const beta = "/dev/acme-api/retail/console.sql";
const empty = "/dev/acme-api/empty.sql";

test("follows the active SQL console and preserves the selected client when another query finishes", async ({
  workbench: page,
}, info) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ alpha, beta, empty }) => {
      let release: (() => void) | undefined;
      const projectPath = "/src/platform/project.ts";
      const storePath = "/src/features/database/store.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const { bindConsole, useDatabase } = await import(/* @vite-ignore */ storePath);
      useProject.setState({ settings: {} });
      useDatabase.setState({
        loaded: true,
        sources: [
          { id: "inventory", name: "Inventory SQLite", driver: "sqlite", readOnly: true },
          { id: "retail", name: "Retail SQLite", driver: "sqlite", readOnly: true },
        ],
        completion: {
          inventory: { defaultSchema: "main", tables: [], foreignKeys: [] },
          retail: { defaultSchema: "main", tables: [], foreignKeys: [] },
        },
      });
      bindConsole(alpha, "inventory");
      bindConsole(beta, "retail");
      bindConsole(empty, "inventory");
      Object.assign(window.__ipc.handlers, {
        settings_get: () => useProject.getState().settings,
        settings_get_global: () => useProject.getState().settings,
        settings_set: ({ value }: { value: string }) => ({
          database: { outputDestination: JSON.parse(value) },
        }),
        db_explain: () => [{ parent: null, operation: "Constant row", params: "", properties: [] }],
        db_connected: () => ["inventory", "retail"],
        db_statements: ({ text }: { text: string }) => [{ from: 0, to: text.length, text }],
        db_execute: async ({ statements }: { statements: Array<{ text: string }> }) => {
          const statement = statements[0]!;
          const text = statement.text;
          if (text.includes("Background failure")) {
            await new Promise<void>((resolve) => (release = resolve));
            return [{ statement, error: "Background failure", result: null }];
          }
          return [
            {
              statement,
              result: {
                columns: [{ name: "value", typeName: "text" }],
                rows: [[text.includes("Alpha") ? "Alpha row" : "Beta row"]],
                hasMore: false,
                elapsedMs: 2,
                executionMs: 1,
              },
              error: null,
            },
          ];
        },
        "test:finishDbRequest": () => release?.(),
      });
    },
    { alpha, beta, empty },
  );

  const open = async (path: string) =>
    page.evaluate(async (path) => {
      const contributionsPath = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ contributionsPath);
      await editorService().openFile(path, { focus: true });
    }, path);
  const run = async (path: string, sql: string) => {
    await open(path);
    const editor = page.locator(".cm-editor:visible .cm-content[contenteditable=true]");
    await editor.click();
    await editor.press("Meta+A");
    await page.keyboard.insertText(sql);
    await editor.press("Meta+Enter");
    await expect(editor).toBeFocused();
  };

  const panel = page.locator('section[aria-label="Database Output"]');
  await run(alpha, "select 'Alpha'");
  await expect(panel.getByRole("gridcell", { name: "Alpha row", exact: true })).toBeVisible();
  await run(beta, "select 'Beta'");
  await expect(panel.getByRole("gridcell", { name: "Beta row", exact: true })).toBeVisible();
  await open(alpha);
  await expect(panel.getByRole("gridcell", { name: "Alpha row", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("database-output-after.png"), animations: "disabled" });

  const client = panel.getByRole("button", { name: "SQL client", exact: true });
  await client.click();
  await expect(page.getByRole("option", { name: /console\.sql · Inventory SQLite/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /console\.sql · Retail SQLite/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath("database-output-clients.png"), animations: "disabled" });
  await page.getByRole("option", { name: /console\.sql · Retail SQLite/ }).click();
  await expect(client).toHaveText("console.sql · Retail SQLite");
  await expect(panel.getByRole("gridcell", { name: "Beta row", exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Open Client in Editor" }).click();
  const editor = page.locator(".cm-editor:visible .cm-content[contenteditable=true]");
  const consoleText = () =>
    editor.evaluate((el) =>
      (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view.state.doc.toString().trimEnd(),
    );
  await expect(editor).toBeFocused();
  await expect.poll(consoleText).toBe("select 'Beta'");
  expect(await ipcCalls(page, "db_execute")).toHaveLength(2);

  await open(alpha);
  const retail = page.getByRole("option", { name: /console\.sql · Retail SQLite/ });
  await client.press("ArrowDown");
  await expect(retail).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(client).toHaveText("console.sql · Retail SQLite");

  await client.press("ArrowDown");
  await expect(retail).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(retail).toBeHidden();
  await expect(client).toHaveText("console.sql · Retail SQLite");

  await client.press("Escape");
  await expect(editor).toBeFocused();
  await expect.poll(consoleText).toBe("select 'Alpha'");
  await expect(client).toHaveText("console.sql · Retail SQLite");
  await expect(panel.getByRole("gridcell", { name: "Beta row", exact: true })).toBeVisible();
  expect(await ipcCalls(page, "db_execute")).toHaveLength(2);
  await editor.press("Meta+A");
  await page.keyboard.insertText("select 'Alpha while inspecting Beta'");
  await editor.press("Meta+Enter");
  await expect(editor).toBeFocused();
  await expect(client).toHaveText("console.sql · Inventory SQLite");
  await expect(panel.getByRole("gridcell", { name: "Alpha row", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("database-output-foreground-after.png"), animations: "disabled" });

  await run(alpha, "select 'Background failure'");
  await expect.poll(async () => (await ipcCalls(page, "db_execute")).length).toBe(4);
  await client.click();
  await retail.click();
  await page.evaluate(() => window.__ipc.handlers["test:finishDbRequest"]?.({}));
  await expect
    .poll(() =>
      page.evaluate(async (path) => {
        const storePath = "/src/features/database/store.ts";
        const { useDatabase } = await import(/* @vite-ignore */ storePath);
        return Object.hasOwn(useDatabase.getState().executions, path);
      }, alpha),
    )
    .toBe(false);
  await expect(client).toHaveText("console.sql · Retail SQLite");
  await expect(panel.getByRole("gridcell", { name: "Beta row", exact: true })).toBeVisible();

  await client.click();
  await page.getByRole("option", { name: /console\.sql · Inventory SQLite/ }).click();
  await expect(panel.getByRole("log")).toContainText("Background failure");
  await expect(panel.getByRole("log")).not.toContainText("select 'Beta'");
  await open(empty);
  await expect(panel.getByRole("log")).toBeVisible();
  await expect(panel.getByRole("log")).not.toContainText("Background failure");
  await open(beta);
  await client.click();
  await page.getByRole("option", { name: /console\.sql · Inventory SQLite/ }).click();
  await expect(panel.getByRole("log")).toContainText("Background failure");
  await page.getByRole("button", { name: "Explain Plan", exact: true }).click();
  await expect(panel.getByRole("tab", { name: "Query Plan" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("tree")).toContainText("Constant row");
  await expect(page.locator(".cm-editor:visible .cm-content[contenteditable=true]")).toBeFocused();
  await panel.getByRole("tab", { name: "Query Plan" }).focus();
  await page.keyboard.press("Meta+Shift+BracketLeft");
  await expect(panel.getByRole("gridcell", { name: "Beta row", exact: true })).toBeVisible();

  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Show query results in");
  await settings.getByRole("treeitem", { name: "Database", exact: true }).click();
  const destination = settings.getByRole("button", { name: "Show query results in", exact: true });
  await expect(destination).toHaveText("Database Output");
  await destination.click();
  await page.getByRole("option", { name: "Services", exact: true }).click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  expect(await ipcCalls(page, "settings_set")).toContainEqual({
    scope: "global",
    key: "database.outputDestination",
    value: '"services"',
  });
  const services = page.locator('section[aria-label="Services"]');
  await expect(services).toBeVisible();
  await expect(services.getByRole("tab", { name: "Query Plan" })).toBeVisible();
  await expect(panel).not.toBeVisible();
  expect(await ipcCalls(page, "db_execute")).toHaveLength(4);
});

for (const failed of [false, true]) {
  test(`keeps a newer result selected when an older Explain ${failed ? "fails" : "finishes"}`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    await page.evaluate(async () => {
      let finish: ((fail: boolean) => void) | undefined;
      const projectPath = "/src/platform/project.ts";
      const storePath = "/src/features/database/store.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const { useDatabase } = await import(/* @vite-ignore */ storePath);
      useProject.setState({ settings: {} });
      useDatabase.setState({
        loaded: true,
        sources: [{ id: "db", name: "Demo SQLite", driver: "sqlite", readOnly: true }],
        completion: { db: { defaultSchema: "main", tables: [], foreignKeys: [] } },
      });
      Object.assign(window.__ipc.handlers, {
        db_connected: () => ["db"],
        db_statements: ({ text }: { text: string }) => [{ from: 0, to: text.length, text }],
        db_explain: () =>
          new Promise((resolve, reject) => {
            finish = (fail) => {
              if (fail) reject(new Error("Delayed explain failure"));
              else resolve([{ parent: null, operation: "Delayed scan", params: "", properties: [] }]);
            };
          }),
        db_execute: ({ statements }: { statements: Array<{ text: string }> }) => [
          {
            statement: statements[0],
            result: {
              columns: [{ name: "value", typeName: "text" }],
              rows: [[statements[0]!.text]],
              hasMore: false,
              elapsedMs: 2,
              executionMs: 1,
            },
            error: null,
          },
        ],
        "test:finishExplain": ({ fail }: { fail: boolean }) => finish?.(fail),
      });
    });

    const open = (path: string) =>
      page.evaluate(async (path) => {
        const contributionsPath = "/src/workbench/contributions.ts";
        const { editorService } = await import(/* @vite-ignore */ contributionsPath);
        await editorService().openFile(path, { focus: true });
      }, path);
    const editor = page.locator(".cm-editor:visible .cm-content[contenteditable=true]");
    const edit = async (sql: string) => {
      await editor.click();
      await editor.press("Meta+A");
      await page.keyboard.insertText(sql);
    };
    const panel = page.locator('section[aria-label="Database Output"]');
    await open(beta);
    await edit("select 'Beta'");
    await editor.press("Meta+Enter");
    await expect(panel.getByRole("gridcell", { name: "select 'Beta'", exact: true })).toBeVisible();

    await open(alpha);
    await edit("select 'Older plan'");
    await page.getByRole("button", { name: "Explain Plan", exact: true }).click();
    await expect.poll(async () => (await ipcCalls(page, "db_explain")).length).toBe(1);
    await edit("select 'Newer run'");
    await editor.press("Meta+Enter");
    const result = panel.getByRole("gridcell", { name: "select 'Newer run'", exact: true });
    await expect(result).toBeVisible();
    await expect(editor).toBeFocused();

    if (failed) await open(beta);
    await page.evaluate((fail) => window.__ipc.handlers["test:finishExplain"]?.({ fail }), failed);
    const plan = panel.getByRole("tab", { name: "Query Plan", exact: true });
    if (failed) {
      await expect
        .poll(() =>
          page.evaluate(async (path) => {
            const storePath = "/src/features/database/store.ts";
            const { useDatabase } = await import(/* @vite-ignore */ storePath);
            return useDatabase
              .getState()
              .output.some(
                (line: { path?: string; text: string }) =>
                  line.path === path && line.text.includes("Delayed explain failure"),
              );
          }, alpha),
        )
        .toBe(true);
      await expect(panel.getByRole("gridcell", { name: "select 'Beta'", exact: true })).toBeVisible();
      await expect(editor).toBeFocused();
      await open(alpha);
    } else {
      await expect(plan).toBeVisible();
    }
    await expect(result).toBeVisible();
    await expect(editor).toBeFocused();

    if (failed) {
      await panel.getByRole("tab", { name: "Output", exact: true }).click();
      await expect(panel.getByRole("log")).toContainText("Delayed explain failure");
    } else {
      await plan.click();
      await expect(panel.getByRole("tree")).toContainText("Delayed scan");
    }
    expect(await ipcCalls(page, "db_execute")).toHaveLength(2);
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`Stop on a stalled MySQL console releases the toolbar and ignores late results (${theme})`, async ({
    workbench: page,
  }, info) => {
    await stubDesktop(page);
    await page.setViewportSize({ width: theme === "light" ? 1240 : 920, height: 740 });
    await page.evaluate(
      async ({ path, theme }) => {
        const themePath = "/src/workbench/theme.ts";
        await (await import(themePath)).setTheme(theme);
        const storePath = "/src/features/database/store.ts";
        const contributions = "/src/workbench/contributions.ts";
        const { useDatabase, bindConsole } = await import(storePath);
        useDatabase.setState({
          loaded: true,
          sources: [{ id: "db", name: "Local MySQL", driver: "mysql", readOnly: false }],
          completion: {},
        });
        bindConsole(path, "db");
        let release: (() => void) | undefined;
        Object.assign(window.__ipc.handlers, {
          db_connected: () => ["db"],
          db_completion: () => new Promise(() => {}),
          db_statements: ({ text }: { text: string }) => [{ text, from: 0, to: text.length }],
          cancel_request: () => null,
          db_execute: async ({ statements }: { statements: Array<{ text: string }> }) => {
            const statement = statements[0]!;
            const first = !release;
            if (first) await new Promise<void>((resolve) => (release = resolve));
            return [
              {
                statement,
                error: null,
                result: {
                  columns: [
                    { name: "db_name", typeName: "text" },
                    { name: "connectivity_check", typeName: "int" },
                  ],
                  rows: [[first ? "stale" : "demo", "1"]],
                  hasMore: false,
                  elapsedMs: 1,
                  executionMs: 1,
                },
              },
            ];
          },
          "test:finishStale": () => release?.(),
        });
        (await import(contributions)).editorService().openFile(path, { focus: true });
      },
      { path: alpha, theme },
    );
    const editor = page.locator(".cm-editor:visible .cm-content[contenteditable=true]");
    await editor.click();
    await editor.press("Meta+A");
    await page.keyboard.insertText("SELECT DATABASE() AS db_name, 1 AS connectivity_check;");
    const toolbar = page.getByRole("toolbar", { name: "Query Console" });
    const execute = toolbar.getByRole("button", { name: "Execute", exact: true });
    const stop = toolbar.getByRole("button", { name: "Cancel Running Statement" });
    const panel = page.locator('section[aria-label="Database Output"]');
    await execute.click({ timeout: 5000 });
    await expect.poll(async () => (await ipcCalls(page, "db_execute")).length).toBe(1);
    await expect(panel.getByText(/Executing in/)).toBeVisible();
    const request = (await ipcCalls(page, "db_execute"))[0]!.request;
    await stop.click();
    await expect(execute).toBeEnabled({ timeout: 1000 });
    await expect(stop).toBeDisabled();
    await expect(panel.getByText(/Executing in/)).toHaveCount(0);
    await expect(panel.getByText("Cancelled", { exact: true })).toBeVisible({ timeout: 2000 });
    expect(await ipcCalls(page, "cancel_request")).toContainEqual({ id: request });
    await page.screenshot({ path: info.outputPath(`stopped-${theme}.png`), animations: "disabled" });
    await execute.click();
    await expect(panel.getByRole("gridcell", { name: "demo", exact: true })).toBeVisible();
    await page.evaluate(() => window.__ipc.handlers["test:finishStale"]!({}));
    await expect(panel.getByRole("gridcell", { name: "demo", exact: true })).toBeVisible();
    await expect(panel.getByText("stale")).toHaveCount(0);
  });
}
