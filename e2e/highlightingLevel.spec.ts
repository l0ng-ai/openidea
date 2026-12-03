import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/build.gradle.kts";

test("highlighting level: the widget shows the level and the levels gate the editor", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await editor.locator(".cm-line", { hasText: "val order: Order" }).click();
  await editor.locator(".cm-content").focus();
  await page.evaluate((file) => {
    window.__ipc.emit({
      type: "diagnostics",
      path: file,
      source: "kotlin",
      items: [
        {
          range: { start: { line: 20, col: 19 }, end: { line: 20, col: 24 } },
          severity: "error",
          message: "Unresolved reference: Order",
          source: "kotlin",
          code: null,
        },
      ],
    });
  }, FILE);
  const squiggle = editor.locator(".cm-lintRange-error");
  await expect(squiggle).toHaveText("Order", { timeout: 15000 });

  // The default widget label is IDEA's All Problems.
  const widget = page.locator('[data-status-item="editor.highlightingLevel"]').getByRole("button");
  await expect(widget).toHaveText("All Problems");

  // Syntax keeps the colouring and takes the diagnostics out of the editor.
  const menu = page.getByRole("menu", { name: /^Highlighting Level$/ });
  await widget.click();
  await menu.getByRole("menuitem", { name: "Syntax", exact: true }).click();
  await expect(widget).toHaveText("Syntax");
  await expect(squiggle).toHaveCount(0);

  // None also reconfigures the lezer highlighter out: a line without the caret keeps no spans.
  await widget.click();
  await menu.getByRole("menuitem", { name: "None", exact: true }).click();
  await expect(widget).toHaveText("None");
  await page.keyboard.press("ArrowUp");
  const plainLine = editor.locator(".cm-content .cm-line").filter({ hasText: "// Paged order lookup" }).first();
  await expect(plainLine).toBeVisible();
  expect(await plainLine.locator("span").count()).toBe(0);

  // Back to All Problems: the squiggle returns without a new diagnostics event.
  await widget.click();
  await menu.getByRole("menuitem", { name: "All Problems", exact: true }).click();
  await expect(widget).toHaveText("All Problems");
  await expect(squiggle).toHaveText("Order");
});
