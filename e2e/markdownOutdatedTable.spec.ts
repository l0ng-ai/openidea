import { expect, stubDesktop, test } from "./fixtures";

test("an outdated Markdown table of contents is underlined, and Alt+Enter updates it", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/guide.md";
    docBackend().files.set(source, "<!-- TOC -->\n* [Guide](#guide)\n<!-- TOC -->\n\n# Guide\n\n## Notes\n");
    await editorService().openFile(source, { selection: { line: 1, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  const warning = editor.locator(".cm-lintRange-warning");
  await expect(warning).toHaveText("<!-- TOC -->");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Update Table of Contents" }).click();
  await expect(editor.locator(".cm-line").nth(2)).toHaveText("  * [Notes](#notes)");
  await expect(warning).toHaveCount(0);
});
