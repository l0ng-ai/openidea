import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter reformats the Markdown table at the caret", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/table.md";
    docBackend().files.set(source, "|Name|Count|\n|-|-:|\n|apples|3|\n");
    await editorService().openFile(source, { selection: { line: 2, col: 3 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Reformat table" }).click();
  await expect(editor.locator(".cm-line")).toHaveText([
    "| Name   | Count |",
    "| ------ | ----: |",
    "| apples |     3 |",
    "",
  ]);
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor.locator(".cm-line")).toHaveText(["|Name|Count|", "|-|-:|", "|apples|3|", ""]);
});
