import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/Card.tsx";

test("puts a tag's attributes on separate lines and back on one line", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = 'export const card = <Card id="a" title="b" open />;\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf("title") }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Put attributes on separate lines" }).click();
  await expect(lines.nth(0)).toHaveText('export const card = <Card id="a"');
  await expect(lines.nth(1)).toHaveText('title="b"');
  await expect(lines.nth(2)).toHaveText("open />;");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Put attributes on one line" }).click();
  await expect(lines.nth(0)).toHaveText('export const card = <Card id="a" title="b" open />;');
});
