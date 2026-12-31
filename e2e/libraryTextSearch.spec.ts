import type { SearchQuery } from "../src/bindings";
import { doubleShift, expect, stubDesktop, test } from "./fixtures";

test("Text and Find use explicit Project and Libraries scope, never Replace", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.search_start = ({ query, onEvent }) => {
      const q = query as SearchQuery;
      const library = q.scope.kind === "projectAndLibraries";
      if (library) {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path: "/cache/dependency.jar!/config/app.xml",
            relPath: "dependency.jar!/config/app.xml",
            library: true,
            matches: [{ line: 0, text: "<value>needle</value>", ranges: [[7, 13]], textOffset: 0 }],
          },
        });
      }
      window.__ipc.send(onEvent, {
        type: "done",
        summary: { files: library ? 1 : 0, matches: library ? 1 : 0, limitHit: false, cancelled: false, elapsedMs: 5 },
      });
      return null;
    };
  });
  await doubleShift(page);
  const everywhere = page.getByRole("dialog", { name: "Search Everywhere" });
  await everywhere.getByRole("tab", { name: "Text", exact: true }).click();
  await everywhere.getByRole("combobox", { name: "Search query" }).fill("needle");
  await expect(everywhere.getByText("Nothing found in project files")).toBeVisible();
  await everywhere.getByRole("button", { name: "Search scope" }).click();
  await page.getByRole("option", { name: "Project and Libraries", exact: true }).click();
  await expect(everywhere.getByRole("option", { name: /needle/ })).toBeVisible();
  await everywhere.getByRole("button", { name: "Open in Find Tool Window" }).click();
  const find = page.getByRole("dialog", { name: "Find in Files" });
  await expect(find.getByRole("button", { name: "Named scope" })).toContainText("Project and Libraries");
  await expect(find.getByRole("listbox", { name: "Matches" }).getByRole("option")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+Shift+r");
  const replace = page.getByRole("dialog", { name: "Replace in Files" });
  await replace.getByRole("tab", { name: "Scope", exact: true }).click();
  await replace.getByRole("button", { name: "Named scope" }).click();
  await expect(page.getByRole("option", { name: "Project and Libraries", exact: true })).toHaveCount(0);
});
