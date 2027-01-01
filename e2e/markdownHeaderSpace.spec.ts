import { expect, stubDesktop, test } from "./fixtures";

test("a Markdown heading without a space after its marker is underlined, and Alt+Enter adds it", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/guide.md";
    docBackend().files.set(source, "# Guide\n\n##Notes on it\n");
    await editorService().openFile(source, { selection: { line: 2, col: 3 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  const warning = editor.locator(".cm-lintRange-warning");
  await expect(warning).toHaveText("##Notes");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Insert space after header marker" }).click();
  await expect(editor.locator(".cm-line").nth(2)).toHaveText("## Notes on it");
  await expect(warning).toHaveCount(0);
});
