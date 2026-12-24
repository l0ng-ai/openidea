import { expect, test } from "./fixtures";

test("Create Link makes a link in a Markdown file and leaves Toggle Case to other files", async ({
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
  const copy = (text: string) =>
    page.evaluate(
      (text) => Object.defineProperty(navigator.clipboard, "readText", { value: async () => text, configurable: true }),
      text,
    );
  await copy("https://example.com/guide");
  await open("/dev/acme-api/link.md", "word\n");
  const line = page.locator('.cm-editor[data-language="Markdown"] .cm-line').first();
  await expect(line).toHaveText("word");
  await expect(page.locator(".cm-content").first()).toBeFocused();
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("ControlOrMeta+Shift+u");
  await expect(line).toHaveText("[word](https://example.com/guide)");
  await page.keyboard.type("#top");
  await expect(line).toHaveText("[word](#top)");
  await page.keyboard.press("ControlOrMeta+Shift+u");
  await expect(line).toHaveText("word");

  await open("/dev/acme-api/link.ts", "word;\n");
  const code = page.locator('.cm-editor[data-language="TypeScript"] .cm-line').first();
  await expect(code).toHaveText("word;");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("ControlOrMeta+Shift+u");
  await expect(code).toHaveText("WORD;");
});
