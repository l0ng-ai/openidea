import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("runs a SQL file from the Project tree directly on the backend without opening it or reading text into JS", async ({
  workbench: page,
}) => {
  const scriptPath = "/dev/acme-api/bulk_load.sql";

  await page.evaluate(async (path) => {
    const fsModule = "/src/features/project-tree/fs.ts";
    const storeModule = "/src/features/project-tree/store.ts";
    const { projectFs } = await import(/* @vite-ignore */ fsModule);
    const { useProjectTree, loadDir } = await import(/* @vite-ignore */ storeModule);
    const root = useProjectTree.getState().root;
    await projectFs(root).createFile(path);
    await loadDir(root, true);
  }, scriptPath);

  await stubDesktop(page);

  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const { useDatabase } = await import(/* @vite-ignore */ storePath);
    const source = { id: "ch-script", name: "ClickHouse Local", driver: "clickhouse", database: "default" };
    let finishStream: (() => void) | null = null;
    (window as unknown as { __finishSqlFileStream?: () => void }).__finishSqlFileStream = () => finishStream?.();

    Object.assign(window.__ipc.handlers, {
      db_sources: () => [source],
      db_connected: () => [],
      db_connect: () => null,
      db_disconnect: () => null,
      db_execute_file_stream: async ({ onProgress }: { onProgress: unknown }) => {
        window.__ipc.send(onProgress, { type: "prepared", total: 2 });
        window.__ipc.send(onProgress, { type: "started", index: 0 });
        await new Promise<void>((resolve) => {
          finishStream = resolve;
        });
        window.__ipc.send(onProgress, {
          type: "completed",
          index: 0,
          outcome: {
            statement: { from: 0, to: 42, text: "INSERT INTO events FORMAT JSONEachRow\n…" },
            result: {
              statement: "INSERT INTO events FORMAT JSONEachRow\n…",
              columns: [],
              rows: [],
              affected: 5000,
              hasMore: false,
              elapsedMs: 12,
              executionMs: 12,
              truncated: [],
            },
            error: null,
          },
        });
        window.__ipc.send(onProgress, { type: "done", error: null });
      },
    });

    useDatabase.setState({ sources: [source], loaded: true, connected: new Set() });
  });

  const treeItem = page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: /bulk_load\.sql/ });
  await expect(treeItem).toBeVisible();
  await treeItem.click({ button: "right" });

  const runItem = page.getByRole("menuitem", { name: "Run SQL Script", exact: true });
  await expect(runItem).toBeVisible();
  await runItem.click();

  await expect(page.getByText("Executing statement 1 of 2 in bulk_load.sql…")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

  await page.evaluate(() => {
    (window as unknown as { __finishSqlFileStream?: () => void }).__finishSqlFileStream?.();
  });

  await expect(page.getByRole("log")).toContainText("1 statement ran on 1 database.");
  await expect(page.getByRole("log")).toContainText("INSERT INTO events FORMAT JSONEachRow");

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(async (name) => {
      const path = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ path)).setTheme(name);
    }, theme);
    await expect(page.getByRole("log")).toBeVisible();
  }

  const calls = await ipcCalls(page, "db_execute_file_stream");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ id: "ch-script", path: scriptPath });
  expect(await ipcCalls(page, "fs_read_text")).toHaveLength(0);
  expect(await ipcCalls(page, "db_statements")).toHaveLength(0);
  expect(await page.evaluate(() => document.querySelectorAll(".cm-editor").length)).toBe(0);
});
