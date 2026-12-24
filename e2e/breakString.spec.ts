import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/Usage.java";

test("breaks a Java string into a literal per line of its text", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = 'class Usage {\n    String text = "usage:\\n  run\\n";\n}\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 1, col: 22 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();

  const breakString = page.getByRole("option", { name: "Break string on '\\n'" });
  // The Java actions load with the first Java file.
  await expect(async () => {
    await page.keyboard.press("Alt+Enter");
    await expect(breakString).toBeVisible({ timeout: 1000 });
  }).toPass();
  await breakString.click();
  await expect(lines.nth(1)).toHaveText('    String text = "usage:\\n" +');
  await expect(lines.nth(2)).toHaveText('            "  run\\n";');
  await expect(editor).toBeFocused();
});
