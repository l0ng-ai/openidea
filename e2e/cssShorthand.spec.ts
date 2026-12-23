import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter replaces a full set of CSS properties with their shorthand", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/layout.css";
    docBackend().files.set(
      source,
      "a {\n  margin-top: 0;\n  margin-right: auto;\n  margin-bottom: 0;\n  margin-left: auto;\n}\n",
    );
    await editorService().openFile(source, { selection: { line: 1, col: 12 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Replace with shorthand 'margin'" }).click();
  await expect(lines).toHaveText(["a {", "  margin: 0 auto;", "}", ""]);
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(lines).toHaveCount(7);
  await expect(lines.nth(4)).toHaveText("  margin-left: auto;");
});
