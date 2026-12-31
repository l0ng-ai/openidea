import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter leaves the Markdown heading at the caret out of the table of contents", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/guide.md";
    docBackend().files.set(source, "# Guide\n\n## Notes\n");
    await editorService().openFile(source, { selection: { line: 2, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Omit heading from table of contents" }).click();
  await expect(editor.locator(".cm-line")).toHaveText(["# Guide", "", "<!-- omit from toc -->", "## Notes", ""]);
  await expect(editor).toBeFocused();
});
