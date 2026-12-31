import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter adds a missing closing tag that isn't highlighted", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/page.html";
    docBackend().files.set(source, "<ul>\n  <li>One\n  <li>Two\n</ul>\n");
    await editorService().openFile(source, { selection: { line: 1, col: 4 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  const action = page.getByRole("option", { name: "Add </li>" });
  // Nothing on the page shows that the inspection has loaded.
  await expect(async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+Enter");
    await expect(action).toBeVisible({ timeout: 1000 });
  }).toPass();
  await action.click();
  await expect(editor.locator(".cm-line")).toHaveText(["<ul>", "  <li>One</li>", "  <li>Two", "</ul>", ""]);
  await expect(editor.locator(".cm-lintRange-warning, .cm-lintRange-error")).toHaveCount(0);
});
