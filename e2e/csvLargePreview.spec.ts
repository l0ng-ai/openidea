import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.CSV_PREVIEW_EVIDENCE;

const PADDING_ROWS = 1700;
const CHUNK_1 = [
  "id,customer,city,amount,status",
  "1001,Alice Chen,San Francisco,149.50,paid",
  "1002,Bob Martin,Seattle,89.00,pending",
  "1003,Carla Gomez,Austin,320.25,paid",
  "1004,David Kim,New York,45.99,refunded",
  "1005,Elena Rossi,Chicago,512.00,paid",
  ...Array.from({ length: PADDING_ROWS }, (_, i) => `${1006 + i},Customer ${1006 + i},Portland,125.00,paid`),
  `${1006 + PADDING_ROWS},"Frank `,
].join("\n");

const CHUNK_2 = [
  'Wright",Denver,210.00,paid',
  `${1007 + PADDING_ROWS},Grace Lee,Boston,98.40,pending`,
  `${1008 + PADDING_ROWS},Hiro Tanaka,Portland,175.00,paid`,
  "",
].join("\n");

const INITIAL_ROWS = 5 + PADDING_ROWS;
const LOADED_ROWS = INITIAL_ROWS + 3;
const SIZE_600_MIB = 600 * 1024 * 1024;

for (const theme of ["light", "dark"] as const) {
  test(`oversized CSV (>512 MiB) opens as a partial read-only table preview with Load More and Hex View (${theme})`, async ({
    workbench: page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await stubDesktop(page);
    await page.evaluate(
      async ({ mode, chunk1, chunk2, total }) => {
        const themePath = "/src/workbench/theme.ts";
        const contribPath = "/src/workbench/contributions.ts";
        const { setTheme } = await import(/* @vite-ignore */ themePath);
        const { editorService } = await import(/* @vite-ignore */ contribPath);
        await setTheme(mode);

        const toB64 = (s: string) => {
          const bytes = new TextEncoder().encode(s);
          let bin = "";
          for (const b of bytes) bin += String.fromCharCode(b);
          return { b64: btoa(bin), len: bytes.length };
        };
        const c1 = toB64(chunk1);
        const c2 = toB64(chunk2);

        window.__ipc.handlers.fs_probe = (args) => {
          if (args.path === "/dev/acme-api/orders-export.csv") return { size: total, binary: false, tooLarge: true };
          return { size: 100, binary: false, tooLarge: false };
        };
        window.__ipc.handlers.fs_read_range = (args) => {
          if (args.path !== "/dev/acme-api/orders-export.csv") return { offset: 0, data: "", total: 0 };
          const off = Number(args.offset ?? 0);
          if (off === 0) return { offset: 0, data: c1.b64, total };
          if (off === c1.len) return { offset: off, data: c2.b64, total };
          return { offset: off, data: "", total };
        };

        await editorService().openFile("/dev/acme-api/orders-export.csv");
      },
      { mode: theme, chunk1: CHUNK_1, chunk2: CHUNK_2, total: SIZE_600_MIB },
    );

    const grid = page.getByRole("grid", { name: "Table view of the file" });
    await expect(grid).toBeVisible();
    await expect(page.getByText(/Showing .* of 600 MB \(<1%\) — read-only preview\./)).toBeVisible();
    await expect(page.getByText(`Delimiter: Comma · ${INITIAL_ROWS.toLocaleString("en")} rows`)).toBeVisible();
    await expect(grid.getByRole("gridcell", { name: "Alice Chen", exact: true })).toBeVisible();
    await expect(grid.getByRole("gridcell", { name: "Elena Rossi", exact: true })).toBeVisible();
    // > 512 MiB files cannot open as text, so Open as Text is omitted.
    await expect(page.getByRole("button", { name: "Open as Text" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Load More" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open in Hex View" })).toBeVisible();

    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/after-csv-large-${theme}.png`, animations: "disabled" });

    // Load More appends the next chunk and completes the row that was split mid-quote across chunk 1/2.
    await page.getByRole("button", { name: "Load More" }).click();
    await expect(page.getByText(`Delimiter: Comma · ${LOADED_ROWS.toLocaleString("en")} rows`)).toBeVisible();

    // First row is header toggle updates row count cleanly.
    await page.getByRole("checkbox", { name: "First row is header" }).uncheck();
    await expect(page.getByText(`Delimiter: Comma · ${(LOADED_ROWS + 1).toLocaleString("en")} rows`)).toBeVisible();
    await page.getByRole("checkbox", { name: "First row is header" }).check();
    await expect(page.getByText(`Delimiter: Comma · ${LOADED_ROWS.toLocaleString("en")} rows`)).toBeVisible();

    // ⌘F / Ctrl+F finds the completed split-quote row while active, and does not hijack Find in another tab of the same pane.
    await grid.getByRole("gridcell", { name: "Seattle", exact: true }).click();
    await page.keyboard.press("Meta+f");
    const tableSearch = page.getByRole("search", { name: "Search in results" });
    const searchField = tableSearch.getByRole("textbox", { name: "Search in results" });
    await expect(searchField).toBeFocused();
    await searchField.fill("Frank Wright");
    await expect(tableSearch.locator("[aria-live]")).toHaveText("1/1");
    await expect(grid.getByRole("gridcell", { name: "Frank Wright", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    // Open a text file in the same pane (leaving the keepAlive CSV preview mounted) and verify Find opens in the text editor.
    await page.evaluate(async () => {
      const contribPath = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ contribPath);
      await editorService().openFile("/dev/acme-api/src/App.tsx");
    });
    await page.locator(".cm-content").click();
    await page.keyboard.press("Meta+f");
    await expect(page.getByRole("search", { name: "Find in file" })).toBeVisible();

    // Switch back to the CSV preview tab and verify Open in Hex View switches to Hex View.
    await page.getByRole("tab", { name: "orders-export.csv" }).click();
    await page.getByRole("button", { name: "Open in Hex View" }).click();
    await expect(page.getByRole("toolbar", { name: "Hex view" })).toBeVisible();
  });
}
