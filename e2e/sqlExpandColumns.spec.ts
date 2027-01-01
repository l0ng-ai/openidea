import { expect, test } from "./fixtures";

test("pasting multiple lines in a SQL comment keeps the prefix and undoes together", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const contributions = "/src/workbench/contributions.ts";
    const { editorService } = await import(contributions);
    await editorService().openFile("/acme-api/query.sql", { focus: true });
  });
  const editor = page.locator(".cm-content:visible").last();
  await editor.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText("  --   ");
  await editor.evaluate((node) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "one\r\n  two\r\nthree");
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(editor.locator(".cm-line")).toHaveCount(3);
  expect(await editor.locator(".cm-line").allTextContents()).toEqual(["  --   one", "  --     two", "  --   three"]);
  await page.keyboard.press("Meta+z");
  await expect(editor).toHaveText("--");
});

test("Expand column list uses the console schema and undoes in one step", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const store = "/src/features/database/store.ts";
    const { useDatabase } = await import(store);
    const path = "/acme-api/query.sql";
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "pg", name: "Shop", driver: "postgres" }],
      consoles: { [path]: "pg" },
      databases: { pg: { status: "ok", value: { current: "app", names: ["app"] } } },
      schemas: { pg: { status: "ok", value: ["public", "shop"] } },
      completion: {
        pg: {
          defaultSchema: "public",
          tables: [
            { schema: "public", name: "products", kind: "table", columns: [{ name: "other" }] },
            { schema: "shop", name: "products", kind: "table", columns: [{ name: "id" }, { name: "title" }] },
          ],
          foreignKeys: [],
        },
      },
    });
    const contributions = "/src/workbench/contributions.ts";
    const { editorService } = await import(contributions);
    await editorService().openFile(path, { focus: true });
  });
  const editor = page.locator(".cm-content:visible").last();
  const picker = page.getByRole("button", { name: "Database and schema" });
  await expect(picker).toHaveText("app.public");
  await picker.click();
  await page.getByRole("option", { name: "shop", exact: true }).click();
  await expect(picker).toHaveText("app.shop");
  await editor.click();
  await page.keyboard.press("Meta+a");
  const sql = "SELECT p.* FROM products p;";
  await page.keyboard.insertText(sql);
  await page.keyboard.press("Home");
  for (let i = 0; i < sql.indexOf("*"); i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Expand column list" }).click();
  await expect(editor).toHaveText("SELECT p.id, p.title FROM products p;");
  await page.keyboard.press("Meta+z");
  await expect(editor).toHaveText(sql);
});
