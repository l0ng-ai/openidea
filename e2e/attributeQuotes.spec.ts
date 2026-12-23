import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-web/index.html";

test.beforeEach(async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = "<div class></div>\n";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf(">") }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("adds quotes for an attribute value on =", async ({ workbench: page }) => {
  const line = page.locator(".cm-content .cm-line").first();
  await page.keyboard.type("=");
  await expect(line).toHaveText('<div class=""></div>');
  await page.keyboard.type("card");
  await page.keyboard.press("Tab");
  await page.keyboard.type(' id="main"');
  await expect(line).toHaveText('<div class="card" id="main"></div>');
});

for (const quote of ['"', "'"])
  test(`takes in a ${quote} composed with a dead key`, async ({ workbench: page }) => {
    const line = page.locator(".cm-content .cm-line").first();
    const input = await page.context().newCDPSession(page);
    await page.keyboard.type("=");
    await input.send("Input.imeSetComposition", { text: quote, selectionStart: 1, selectionEnd: 1 });
    await expect(line).toHaveText(`<div class="${quote}"></div>`);
    await input.send("Input.insertText", { text: quote });
    await expect(line).toHaveText(`<div class=${quote}${quote}></div>`);
    await page.keyboard.type(`card${quote} id`);
    await expect(line).toHaveText(`<div class=${quote}card${quote} id></div>`);
  });

test("keeps a letter composed with a dead key", async ({ workbench: page }) => {
  const line = page.locator(".cm-content .cm-line").first();
  const input = await page.context().newCDPSession(page);
  await page.keyboard.type("=");
  await input.send("Input.imeSetComposition", { text: "'", selectionStart: 1, selectionEnd: 1 });
  await input.send("Input.insertText", { text: "é" });
  await page.keyboard.type('t"');
  await expect(line).toHaveText('<div class="ét"></div>');
});
