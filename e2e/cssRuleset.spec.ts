import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter moves the selected CSS declarations to a new rule", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/layout.css";
    docBackend().files.set(source, ".card {\n  color: red;\n  top: 0;\n  left: 0;\n}\n");
    await editorService().openFile(source, { selection: { line: 2, col: 0 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Introduce ruleset" }).click();
  await expect(lines).toHaveText([".card {", "  color: red;", "}", "", ".card {", "  top: 0;", "  left: 0;", "}", ""]);
  // The caret is after the new selector.
  await expect(editor).toBeFocused();
  await page.keyboard.type(":hover");
  await expect(lines.nth(4)).toHaveText(".card:hover {");
});
