import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/deploy/hosts.yaml";

test("continues and ends a YAML list with Enter", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = "hosts:\n  - web";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 1, col: 7 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  const editor = page.locator(".cm-content");
  const lines = () => editor.locator(".cm-line").allTextContents();
  await expect(editor).toBeFocused();

  await page.keyboard.press("Enter");
  await page.keyboard.type("db");
  await expect.poll(lines).toEqual(["hosts:", "  - web", "  - db"]);

  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("port: 1");
  await expect.poll(lines).toEqual(["hosts:", "  - web", "  - db", "port: 1"]);

  await page.keyboard.press("Enter");
  await page.keyboard.type("tags:");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- ");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("a: 1");
  await expect.poll(lines).toEqual(["hosts:", "  - web", "  - db", "port: 1", "tags:", "  a: 1"]);
});
