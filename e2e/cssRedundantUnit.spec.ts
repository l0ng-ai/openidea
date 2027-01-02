import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter removes the unit of a zero length", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/layout.css";
    docBackend().files.set(source, "a {\n  margin: 0px auto;\n  flex: 1 1 0px;\n}\n");
    await editorService().openFile(source, { selection: { line: 1, col: 11 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  await expect(editor.locator(".cm-lintRange-warning")).toHaveText(["0px"]);
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Remove unit" }).click();
  await expect(editor.locator(".cm-line")).toHaveText(["a {", "  margin: 0 auto;", "  flex: 1 1 0px;", "}", ""]);
  await expect(editor.locator(".cm-lintRange-warning")).toHaveCount(0);
});
