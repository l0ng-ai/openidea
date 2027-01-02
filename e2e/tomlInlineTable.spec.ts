import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/pyproject.toml";

test("expands an inline table from the context actions", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = '[project]\nlicense = { text = "MIT" }\nname = "acme"\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 1, col: 0 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  // The language's actions load after the editor opens.
  const expand = page.getByRole("option", { name: "Expand into separate table" });
  await expect(async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+Enter");
    await expect(expand).toBeVisible({ timeout: 2000 });
  }).toPass();
  await expand.click();
  await expect(editor.locator(".cm-line")).toHaveText([
    "[project]",
    'name = "acme"',
    "",
    "[project.license]",
    'text = "MIT"',
    "",
  ]);
  await expect(editor).toBeFocused();
});
