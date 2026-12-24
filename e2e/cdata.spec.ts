import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/main/resources/OrderMapper.xml";

test("converts the text of an XML element to CDATA and back", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = "<select>total &lt; 5 &amp;&amp; open</select>\n";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf("total") + 2 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line").first();
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Convert text to CDATA" }).click();
  await expect(line).toHaveText("<select><![CDATA[total < 5 && open]]></select>");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Convert CDATA to text" }).click();
  await expect(line).toHaveText("<select>total &lt; 5 &amp;&amp; open</select>");
});
