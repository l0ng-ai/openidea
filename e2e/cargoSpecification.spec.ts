import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter expands a Cargo dependency specification and simplifies it again", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/Cargo.toml";
    docBackend().files.set(source, '[dependencies]\nserde = "1.0"\n');
    await editorService().openFile(source, { selection: { line: 1, col: 0 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
    window.__ipc.handlers.dependency_versions = () => [];
  });
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line").nth(1);
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Expand dependency specification" }).click();
  await expect(line).toHaveText('serde = { version = "1.0" }');
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Simplify dependency specification" }).click();
  await expect(line).toHaveText('serde = "1.0"');
});
