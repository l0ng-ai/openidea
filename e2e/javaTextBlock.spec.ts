import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/Usage.java";

test("replaces a Java text block with a string literal per line", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = 'class Usage {\n    String text = """\n        usage:\n          "run"\n        """;\n}\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 2, col: 10 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();

  const replace = page.getByRole("option", { name: "Replace with regular string literal" });
  // The Java actions load with the first Java file.
  await expect(async () => {
    await page.keyboard.press("Alt+Enter");
    await expect(replace).toBeVisible({ timeout: 1000 });
  }).toPass();
  await replace.click();
  await expect(lines.nth(1)).toHaveText('    String text = "usage:\\n" +');
  await expect(lines.nth(2)).toHaveText('            "  \\"run\\"\\n";');
  await expect(editor).toBeFocused();
});
