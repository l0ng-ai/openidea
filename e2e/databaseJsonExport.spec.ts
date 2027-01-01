import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const expected =
  '[\n  {\n    "id": 9223372036854775807,\n    "amount": 1.0000000000000000002,\n    "note": "9007199254740993",\n    "empty": null\n  }\n]';

async function seedResult(page: Page, destination: "services" | "databaseOutput" = "services") {
  await stubDesktop(page);
  await page.evaluate(async (destination) => {
    window.__ipc.handlers.clipboard_write_text = () => null;
    window.__ipc.handlers.db_export_file = () => null;
    window.__ipc.handlers.fs_replace_file_bytes = () => null;
    window.__ipc.handlers["plugin:path|resolve_directory"] = () => "/tmp";
    const storePath = "/src/features/database/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useDatabase, RESULTS_VIEW } = await import(storePath);
    const { showServiceView, toolWindowService } = await import(contributionsPath);
    const text = "SELECT id, amount, note, empty FROM numbers";
    useDatabase.setState({
      loaded: true,
      sources: [{ id: "exact", name: "Exact numbers", driver: "postgres", readOnly: true }],
      consoles: { "exact-console.sql": "exact" },
      results: [
        {
          id: 1,
          title: "Result 1",
          path: "exact-console.sql",
          sourceId: "exact",
          outcome: {
            statement: { text, from: 0, to: text.length },
            error: null,
            result: {
              statement: text,
              columns: [
                { name: "id", typeName: "BIGINT" },
                { name: "amount", typeName: "NUMERIC(38,19)" },
                { name: "note", typeName: "TEXT" },
                { name: "empty", typeName: "TEXT" },
              ],
              rows: [["9223372036854775807", "1.0000000000000000002", "9007199254740993", null]],
              affected: null,
              hasMore: false,
              elapsedMs: 1,
              executionMs: 1,
            },
          },
          page: 0,
          pageSize: 500,
        },
      ],
      activeResult: 1,
    });
    if (destination === "databaseOutput") toolWindowService().show(destination, false);
    else showServiceView(RESULTS_VIEW);
  }, destination);
  await expect(page.getByRole("grid", { name: "Result 1", exact: true }).getByRole("gridcell")).toHaveCount(4);
}

async function openExport(page: Page) {
  await page.getByRole("button", { name: "Export Data", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export Data…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export Data", exact: true });
  await dialog.getByRole("button", { name: "Extractor", exact: true }).click();
  await page.getByRole("option", { name: "JSON", exact: true }).click();
  return dialog;
}

test("a result column follows the pointer, scrolls at the edge and cancels on Escape", async ({ workbench: page }) => {
  await seedResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  await grid.evaluate((node) => {
    node.style.width = "340px";
  });
  const header = grid.locator('[data-col-index="0"]');
  const cell = grid.getByRole("gridcell").first();
  const start = (await header.boundingBox())!;
  const bounds = (await grid.boundingBox())!;
  const y = start.y + start.height / 2;
  await page.mouse.move(start.x + 30, y);
  await page.mouse.down();
  await page.mouse.move(start.x + 90, y, { steps: 5 });
  await expect.poll(async () => (await cell.boundingBox())!.x).toBeCloseTo(start.x + 60, 0);
  expect((await header.boundingBox())!.x).toBeCloseTo(start.x + 60, 0);
  await page.mouse.move(bounds.x + bounds.width - 8, y, { steps: 5 });
  await expect.poll(() => grid.evaluate((node) => node.scrollLeft)).toBeGreaterThan(20);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await grid.evaluate((node) => {
    node.scrollLeft = 0;
  });
  await expect(header).toContainText("id");
  await expect.poll(async () => (await cell.boundingBox())!.x).toBeCloseTo(start.x, 0);
});

for (const mode of ["Float", "Window"]) {
  test(`${mode} supports column dragging in detached Database Output`, async ({ workbench: page }) => {
    await seedResult(page, "databaseOutput");
    const output = page.locator('section[aria-label="Database Output"]');
    await output.getByRole("button", { name: "Options", exact: true }).click();
    await page.getByRole("menuitem", { name: "View Mode" }).click();
    const popup = page.waitForEvent("popup");
    await page.getByRole("menuitemcheckbox", { name: mode, exact: true }).click();
    const child = await popup;
    const grid = child.getByRole("grid", { name: "Result 1", exact: true });
    const headers = grid.locator("[data-col-index]");
    await headers.nth(2).getByText("note").hover();
    await child.mouse.down();
    await headers.first().getByText("id").hover();
    await child.keyboard.press("Escape");
    await child.mouse.up();
    await expect(headers.first()).toContainText("id");
    await headers.nth(2).getByText("note").dragTo(headers.first().getByText("id"));
    await expect(headers.first()).toContainText("note");
    await expect(grid.getByRole("gridcell").first()).toContainText("9007199254740993");

    await child.getByRole("button", { name: "Options", exact: true }).click();
    await child.getByRole("menuitem", { name: "View Mode" }).click();
    await child.getByRole("menuitemcheckbox", { name: "Dock Pinned" }).click();
    const docked = output.locator("[data-col-index]");
    await docked.nth(1).getByText("id").dragTo(docked.first().getByText("note"));
    await expect(docked.first()).toContainText("id");
  });
}

test("dragging a result header moves its values and exported field together", async ({ workbench: page }) => {
  await seedResult(page);
  const grid = page.getByRole("grid", { name: "Result 1", exact: true });
  const headers = grid.locator("[data-col-index]");
  await headers.nth(2).getByText("note").dragTo(headers.first().getByText("id"));
  await expect(headers.first()).toContainText("note");
  await expect(grid.getByRole("gridcell").first()).toContainText("9007199254740993");
  await page.getByRole("button", { name: "Export Data", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy as JSON", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
  const json = (await ipcCalls(page, "clipboard_write_text"))[0]!.text as string;
  expect(json.trimStart()).toMatch(/^\[\s*\{\s*"note": "9007199254740993"/);
  await headers.first().getByText("note").dragTo(headers.nth(2).getByText("amount"));
  await expect(headers.first()).toContainText("id");
  await expect(grid.getByRole("gridcell").first()).toContainText("9223372036854775807");
});

test("the toolbar extractor copies only selected cells and Copy as leaves it selected", async ({ workbench: page }) => {
  await seedResult(page);
  const extractor = page.getByRole("button", { name: "Data extractor", exact: true });
  await extractor.click();
  await page.getByRole("option", { name: "JSON", exact: true }).click();
  const amount = page.getByRole("gridcell").nth(1);
  await amount.click();
  await page.keyboard.press("Control+c");
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
  expect((await ipcCalls(page, "clipboard_write_text"))[0]!.text).toBe(
    '[\n  {\n    "amount": 1.0000000000000000002\n  }\n]',
  );
  await amount.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as", exact: true }).click();
  await page.getByRole("menuitem", { name: "CSV with header", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(2);
  expect((await ipcCalls(page, "clipboard_write_text"))[1]!.text).toBe("amount\r\n1.0000000000000000002");
  await expect(extractor).toHaveText("JSON");
});

test("the drop-down and Copy as write IDEA's Python-DataFrame and Pretty", async ({ workbench: page }) => {
  await seedResult(page);
  await page.getByRole("button", { name: "Data extractor", exact: true }).click();
  await page.getByRole("option", { name: "Python-DataFrame", exact: true }).click();
  const cells = page.getByRole("gridcell");
  await cells.nth(1).click();
  await cells.nth(3).click({ modifiers: ["Shift"] });
  await page.keyboard.press("Control+c");
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
  expect((await ipcCalls(page, "clipboard_write_text"))[0]!.text).toBe(
    "import pandas as pd\n\ndata = {'amount': [1.0000000000000000002], 'note': ['9007199254740993'], 'empty': [None]}\n" +
      "df = pd.DataFrame(data)\n",
  );
  await cells.nth(2).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy as", exact: true }).click();
  await page.getByRole("menuitem", { name: "Pretty", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(2);
  expect((await ipcCalls(page, "clipboard_write_text"))[1]!.text).toBe(
    [
      "+---------------------+----------------+-----+",
      "|amount               |note            |empty|",
      "+---------------------+----------------+-----+",
      "|1.0000000000000000002|9007199254740993|null |",
      "+---------------------+----------------+-----+",
      "",
    ].join("\n"),
  );
});

test("Copy as JSON preserves exact numeric values", async ({ workbench: page }) => {
  await seedResult(page);
  await page.getByRole("button", { name: "Export Data", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy as JSON", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
  expect((await ipcCalls(page, "clipboard_write_text"))[0]!.text).toBe(expected);
});

test("Export Data preserves exact preview and clipboard values", async ({ workbench: page }) => {
  await seedResult(page);
  const dialog = await openExport(page);
  await expect(dialog.getByLabel("Export preview", { exact: true })).toHaveText(expected);
  await dialog.getByRole("button", { name: "Copy to Clipboard", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
  expect((await ipcCalls(page, "clipboard_write_text"))[0]!.text).toBe(expected);
});

test("Export Data preserves exact preview and exported file values", async ({ workbench: page }) => {
  await seedResult(page);
  const dialog = await openExport(page);
  await expect(dialog.getByLabel("Export preview", { exact: true })).toHaveText(expected);
  await dialog.getByRole("textbox", { name: "Output file", exact: true }).fill("/tmp/exact-numbers.json");
  await dialog.getByRole("button", { name: "Export to File", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "db_export_file")).toHaveLength(1);
  expect((await ipcCalls(page, "db_export_file"))[0]).toEqual({ path: "/tmp/exact-numbers.json", text: expected });
});

test("Export Data writes an Excel workbook that keeps long numbers as text", async ({ workbench: page }) => {
  await seedResult(page);
  await page.getByRole("button", { name: "Export Data", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export Data…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export Data", exact: true });
  await dialog.getByRole("button", { name: "Extractor", exact: true }).click();
  await page.getByRole("option", { name: "Excel", exact: true }).click();

  const preview = dialog.getByRole("table", { name: "Export preview", exact: true });
  await expect(preview.getByRole("columnheader")).toHaveText(["A", "B", "C", "D"]);
  await expect(preview.getByRole("cell", { name: "9223372036854775807", exact: true })).toHaveAttribute(
    "data-kind",
    "text",
  );
  await expect(dialog.getByRole("button", { name: "Copy to Clipboard", exact: true })).toBeDisabled();

  await dialog.getByRole("textbox", { name: "Output file", exact: true }).fill("/tmp/exact-numbers.xlsx");
  await dialog.getByRole("button", { name: "Export to File", exact: true }).click();
  await expect.poll(() => ipcCalls(page, "fs_replace_file_bytes")).toHaveLength(1);
  const file = (await ipcCalls(page, "fs_replace_file_bytes"))[0]!;
  expect(file.path).toBe("/tmp/exact-numbers.xlsx");
  expect(atob(file.data as string).startsWith("PK")).toBe(true);
  await expect(dialog).toHaveCount(0);
});
