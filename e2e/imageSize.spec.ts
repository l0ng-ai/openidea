import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/site/index.html";

test("writes the size of an image file to its tag and updates it", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, '<img src="img/team.jpg" alt="Team">\n');
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: 12 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    const w = window as unknown as { size: [number, number] };
    w.size = [600, 400];
    window.__ipc.handlers.lsp_code_actions = () => [];
    window.__ipc.handlers.fs_image_size = (args) =>
      (args as { path: string }).path === "/dev/acme-api/site/img/team.jpg" ? w.size : null;
  });
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line").first();
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Insert image size" }).click();
  await expect(line).toHaveText('<img src="img/team.jpg" alt="Team" width="600" height="400">');
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await expect(page.getByRole("option", { name: "Put attributes on separate lines" })).toBeVisible();
  await expect(page.getByRole("option", { name: /image size/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.evaluate(() => ((window as unknown as { size: [number, number] }).size = [300, 200]));
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Update image size" }).click();
  await expect(line).toHaveText('<img src="img/team.jpg" alt="Team" width="300" height="200">');
});
