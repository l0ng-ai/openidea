import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/users.xml";

test("replaces an XML attribute with a tag from the context actions and back", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = '<users>\n  <user name="A" id="1"/>\n</users>\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 1, col: 17 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Replace attribute with tag" }).click();
  await expect(lines).toHaveText(["<users>", '  <user name="A">', "    <id>1</id>", "  </user>", "</users>", ""]);
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Replace tag with attribute" }).click();
  await expect(lines).toHaveText(["<users>", '  <user name="A" id="1"/>', "</users>", ""]);
  await expect(editor).toBeFocused();
});
