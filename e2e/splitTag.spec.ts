import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/index.html";

test("splits the current tag from the context actions", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = '<li id="a" class="b">one two</li>\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf("two") }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Split current tag" }).click();
  await expect(editor.locator(".cm-line").first()).toHaveText('<li id="a" class="b">one </li><li class="b">two</li>');
  await expect(editor).toBeFocused();
});
