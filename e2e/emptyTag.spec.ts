import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/Card.tsx";

test("collapses an empty tag from the context actions and expands it again", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = 'export const card = <Card id="a"></Card>;\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf("Card") }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Collapse empty tag" }).click();
  await expect(editor.locator(".cm-line").first()).toHaveText('export const card = <Card id="a" />;');
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Expand tag" }).click();
  await expect(editor.locator(".cm-line").first()).toHaveText('export const card = <Card id="a"></Card>;');
  await expect(editor).toBeFocused();
});
