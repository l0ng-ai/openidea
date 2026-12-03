import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/main.ts";

test("Find results expose Export to Text File", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate((path) => {
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.search_start = ({ query, onEvent }) => {
      if ((query as { pattern: string }).pattern !== "total") return null;
      setTimeout(() => {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path,
            relPath: "main.ts",
            matches: [{ line: 0, text: "const total = 1;", ranges: [[6, 11]], textOffset: 0 }],
          },
        });
        window.__ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 1 },
        });
      }, 20);
      return null;
    };
  }, FILE);
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  await dialog.getByRole("textbox", { name: "Text to find" }).fill("total");
  await expect(dialog.getByRole("listbox", { name: "Matches" }).getByRole("option")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Open in Find Window", exact: true }).click();
  const find = page.getByRole("region", { name: "Find", exact: true });
  await expect(find).toBeVisible();
  const result = find.getByText("const total = 1;");
  await expect(result).toBeVisible();
  await expect(find.getByRole("button", { name: /Export to Text File/ })).toBeVisible();
  await result.click({ button: "right" });
  const menu = page.getByRole("menu").last();
  const item = menu.getByRole("menuitem", { name: /Export to Text File/ });
  await expect(item).toBeVisible();
  await expect(item).toHaveText(/Alt\+O/);
});
