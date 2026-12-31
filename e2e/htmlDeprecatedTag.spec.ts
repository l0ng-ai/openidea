import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter replaces an obsolete tag with CSS", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/page.html";
    docBackend().files.set(source, '<p>\n  <font color="red" size="4">Sale</font>\n</p>\n');
    await editorService().openFile(source, { selection: { line: 1, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  const struck = editor.locator(".cm-lsp-deprecated");
  await expect(struck).toHaveText(["font"]);
  await expect(struck).toHaveCSS("text-decoration-line", "line-through");
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Replace with CSS" }).click();
  await expect(editor.locator(".cm-line")).toHaveText([
    "<p>",
    '  <span style="color: red; font-size: large">Sale</span>',
    "</p>",
    "",
  ]);
  await expect(struck).toHaveCount(0);
});
