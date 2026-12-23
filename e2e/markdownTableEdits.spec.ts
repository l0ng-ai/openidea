import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter inserts and removes Markdown table columns and rows", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/table.md";
    docBackend().files.set(source, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |\n");
    await editorService().openFile(source, { selection: { line: 2, col: 3 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  const lines = editor.locator(".cm-line");
  const run = async (name: string) => {
    await expect(editor).toBeFocused();
    await page.keyboard.press("Alt+Enter");
    await page.getByRole("option", { name }).click();
  };
  await run("Insert column to the right");
  await expect(lines).toHaveText([
    "| a   |     | b   |",
    "| --- | --- | --- |",
    "| 1   |     | 2   |",
    "| 3   |     | 4   |",
    "",
  ]);
  await run("Remove column");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 2   |", "|     | 4   |", ""]);
  await run("Remove row");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 4   |", ""]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 2   |", "|     | 4   |", ""]);
});
