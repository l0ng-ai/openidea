import { expect, stubDesktop, test } from "./fixtures";

test("a pipe that cuts a code span in a Markdown table is underlined, and Alt+Enter escapes it", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/guide.md";
    docBackend().files.set(source, "| Type | Use |\n|---|---|\n| `on|off` | Switch |\n");
    await editorService().openFile(source, { selection: { line: 2, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  const warning = editor.locator(".cm-lintRange-warning");
  await expect(warning.first()).toBeVisible();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Escape '|'" }).click();
  await expect(editor.locator(".cm-line").nth(2)).toHaveText("| `on\\|off` | Switch |");
  await expect(warning).toHaveCount(0);
});
