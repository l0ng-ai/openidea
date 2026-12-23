import { expect, test } from "./fixtures";

test("Bold, Italic, Strikethrough and Code shortcuts style the text of a Markdown file only", async ({
  workbench: page,
}) => {
  const open = (file: string, text: string) =>
    page.evaluate(
      async ({ file, text }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const contributionsPath = "/src/workbench/contributions.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendPath);
        const { editorService } = await import(/* @vite-ignore */ contributionsPath);
        docBackend().files.set(file, text);
        await editorService().openFile(file, { selection: { line: 0, col: 0 }, focus: true });
      },
      { file, text },
    );
  await open("/dev/acme-api/style.md", "word\n");
  const line = page.locator('.cm-editor[data-language="Markdown"] .cm-line').first();
  await expect(line).toHaveText("word");
  await expect(page.locator(".cm-content").first()).toBeFocused();
  await page.keyboard.press("Shift+End");
  for (const [key, styled] of [
    ["ControlOrMeta+b", "**word**"],
    ["ControlOrMeta+i", "*word*"],
    ["ControlOrMeta+Shift+s", "~~word~~"],
    ["ControlOrMeta+Shift+c", "`word`"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(line).toHaveText(styled);
    await page.keyboard.press(key);
    await expect(line).toHaveText("word");
  }
  await page.keyboard.press("End");
  await page.keyboard.type(" ");
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("new");
  await expect(line).toHaveText("word **new**");

  await open("/dev/acme-api/style.ts", "word;\n");
  const code = page.locator('.cm-editor[data-language="TypeScript"] .cm-line').first();
  await expect(code).toHaveText("word;");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.press("ControlOrMeta+i");
  await expect(code).toHaveText("word;");
});
