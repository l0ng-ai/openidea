import type { SearchQuery } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("Find keeps the last match excluded after a multiline replacement", async ({ workbench: page }) => {
  const relPath = "exclusions.txt";
  const path = "/dev/acme-api/" + relPath;
  await stubDesktop(page);
  await page.evaluate(
    ({ path, relPath }) => {
      const ipc = window.__ipc;
      let lines = ["needle first", "", "needle second"];
      ipc.handlers.search_validate = () => null;
      ipc.handlers.search_start = ({ query, onEvent }) => {
        if ((query as SearchQuery).pattern !== "needle") return null;
        const matches = lines.flatMap((text, line) =>
          text.startsWith("needle") ? [{ line, text, ranges: [[0, 6]], textOffset: 0 }] : [],
        );
        ipc.send(onEvent, { type: "file", file: { path, relPath, matches } });
        ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: matches.length, limitHit: false, cancelled: false, elapsedMs: 0 },
        });
        return null;
      };
      ipc.handlers.replace_in_files = ({ onEvent }) => {
        lines = ["new", "text first", "", "needle second"];
        ipc.send(onEvent, {
          type: "file",
          path,
          done: 1,
          total: 1,
          replacements: 1,
          edits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } }, new_text: "new\ntext" }],
        });
        ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, replacements: 1, failed: 0, unsaved: 0, cancelled: false, elapsedMs: 0 },
        });
        return null;
      };
    },
    { path, relPath },
  );

  await page.keyboard.press("Meta+Shift+r");
  const popup = page.getByRole("dialog", { name: "Replace in Files" });
  await popup.getByRole("textbox", { name: "Text to find" }).fill("needle");
  await popup.getByRole("textbox", { name: "Replace with" }).fill("new\ntext");
  await expect(popup.getByRole("listbox", { name: "Matches" }).getByRole("option")).toHaveCount(2);
  await popup.getByRole("button", { name: "Open in Find Window", exact: true }).click();

  const find = page.getByRole("region", { name: "Find", exact: true });
  const first = find.getByRole("treeitem", { name: /first/ });
  const second = find.getByRole("treeitem", { name: /second/ });
  await second.click();
  await page.keyboard.press("Delete");
  await expect(find.getByText(/1 excluded/)).toBeVisible();
  await first.click();
  await find.getByRole("button", { name: "Replace Selected", exact: true }).click();

  await expect(first).toHaveCount(0);
  await expect(second.getByText("4", { exact: true })).toBeVisible();
  await expect(find.getByText("1 match in 1 file · 1 excluded", { exact: true })).toBeVisible();
  const calls = await ipcCalls(page, "replace_in_files");
  expect(calls).toEqual([
    expect.objectContaining({
      replacement: "new\ntext",
      targets: [
        {
          path,
          only: [{ line: 0, col: 0 }],
          found: [{ line: 0, text: "needle first", ranges: [[0, 6]], textOffset: 0 }],
        },
      ],
    }),
  ]);
  await expect(find.getByRole("button", { name: "Replace All", exact: true })).toBeDisabled();
});
