import { expect, openFromTree, test } from "./fixtures";

test("selecting text keeps the glyphs on their original baseline", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "README.md");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText("first line\nThe quick brown fox jumps over the lazy dog\nlast line");

  // Chromium moves the painted glyphs even though the line and DOM range boxes stay put.
  // Hide only the selection fill so we can compare the same row before and after selection.
  await page.addStyleTag({
    content: `
      .cm-content { font-size: 13px !important; line-height: 22px !important; }
      .cm-selectionLayer { visibility: hidden; }
      .cm-openidea-selected { background-image: none !important; }
    `,
  });
  const line = editor.locator(".cm-line").nth(1);
  await expect(line).toHaveText("The quick brown fox jumps over the lazy dog");
  const before = await line.screenshot();
  await page.keyboard.press("Meta+a");
  await expect(line.locator(".cm-openidea-selected")).toBeVisible();
  expect((await line.screenshot()).equals(before)).toBe(true);
});
