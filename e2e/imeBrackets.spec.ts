import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-web/main.cpp";

test("pairs brackets an input method composes", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, "\n");
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: 0 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await expect(page.locator(".cm-content")).toBeFocused();
  const line = page.locator(".cm-content .cm-line").first();
  const input = await page.context().newCDPSession(page);
  const compose = async (text: string) => {
    await input.send("Input.imeSetComposition", { text, selectionStart: 1, selectionEnd: 1 });
    await input.send("Input.insertText", { text });
  };

  await page.keyboard.type("f");
  await compose("(");
  await expect(line).toHaveText("f()");
  await page.keyboard.type("x");
  await expect(line).toHaveText("f(x)");
  await compose(")");
  await page.keyboard.type(";");
  await expect(line).toHaveText("f(x);");
  await compose("[");
  await expect(line).toHaveText("f(x);[]");
  await page.keyboard.press("Backspace");
  await expect(line).toHaveText("f(x);");
});
