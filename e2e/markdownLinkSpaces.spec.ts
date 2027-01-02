import { expect, stubDesktop, test } from "./fixtures";

test("a Markdown link to a file with spaces is underlined, and Alt+Enter escapes them", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/guide.md";
    docBackend().files.set(source, "# Guide\n\nSee [notes](my notes.md).\n");
    await editorService().openFile(source, { selection: { line: 2, col: 14 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  const warning = editor.locator(".cm-lintRange-warning");
  await expect(warning).toHaveText("my notes.md");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Replace spaces with %20" }).click();
  await expect(editor.locator(".cm-line").nth(2)).toHaveText("See [notes](my%20notes.md).");
  await expect(warning).toHaveCount(0);
});
