import { expect, stubDesktop, test } from "./fixtures";

declare global {
  interface Window {
    __searchStarts: number;
  }
}

test("ArrowDown selects the next match after clicking the file mask checkbox and a result", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    h.index_file_extensions = () => [{ extension: "kts", files: 1 }];
    h.languages = () => [{ id: "kts", name: "kts", extensions: ["kts"] }];
    h.search_validate = () => null;
    window.__searchStarts = 0;
    h.search_start = ({ onEvent }) => {
      window.__searchStarts++;
      const matches = [0, 1, 2].map((line) => ({ line, text: `order${line}`, ranges: [[0, 5]], textOffset: 0 }));
      window.__ipc.send(onEvent, {
        type: "file",
        file: { path: "/dev/acme-api/build.gradle.kts", relPath: "build.gradle.kts", matches },
      });
      window.__ipc.send(onEvent, {
        type: "done",
        summary: { files: 1, matches: 3, limitHit: false, cancelled: false, elapsedMs: 4 },
      });
      return null;
    };
  });
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  const field = dialog.getByRole("textbox", { name: "Text to find" });
  const searchStarts = () => page.evaluate(() => window.__searchStarts);
  await expect(field).toBeFocused();
  await expect(dialog.getByRole("textbox", { name: "File mask" })).toHaveAttribute("placeholder", "*.kts");
  // WebKit can drop the initial fill while the dialog opens. Retry only the query setup.
  await expect(async () => {
    await field.fill("order");
    await expect.poll(searchStarts, { timeout: 1500 }).toBeGreaterThan(0);
  }).toPass({ timeout: 10000 });
  await expect(field).toHaveValue("order");
  const matches = dialog.getByRole("listbox", { name: "Matches" });
  const rows = matches.getByRole("option");
  await expect(rows).toHaveCount(3);

  const initialStarts = await searchStarts();
  const checkbox = dialog.getByRole("checkbox", { name: "File mask:" });
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect.poll(searchStarts).toBeGreaterThan(initialStarts);
  await expect(matches.locator("..")).toHaveAttribute("aria-busy", "false");
  await expect(rows).toHaveCount(3);
  await rows.nth(1).click();
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(2)).toHaveAttribute("aria-selected", "true");
  await expect(field).toBeFocused();
});
