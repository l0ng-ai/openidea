import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter edits the columns and rows of a Markdown table", async ({ workbench: page }) => {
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
  await page.keyboard.press("Meta+z");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 2   |", "|     | 4   |", ""]);
  // The caret is in the row of 2.
  await run("Move row down");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 4   |", "|     | 2   |", ""]);
  await run("Insert row above");
  const empty = "|     |     |";
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 4   |", empty, "|     | 2   |", ""]);
  await run("Move row up");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 4   |", "|     | 2   |", empty, ""]);
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Meta+z");
  await page.keyboard.press("Meta+z");
  await expect(lines).toHaveText(["|     | b   |", "| --- | --- |", "|     | 2   |", "|     | 4   |", ""]);
  await run("Move column right");
  await expect(lines).toHaveText(["| b   |     |", "| --- | --- |", "| 2   |     |", "| 4   |     |", ""]);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Alt+Enter");
  await expect(page.getByRole("option", { name: "Set column alignment" })).toBeVisible();
  await page.keyboard.type("set column", { delay: 50 });
  await page.keyboard.press("Enter");
  await page.getByRole("option", { name: "Align right" }).click();
  await expect(lines).toHaveText(["|   b |     |", "| --: | --- |", "|   2 |     |", "|   4 |     |", ""]);
  await expect(editor).toBeFocused();
});

test("Tab and Shift+Tab move between the cells of a Markdown table", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/table.md";
    docBackend().files.set(source, "| a   | b   |\n| --- | --- |\n| 1   |     |\n");
    await editorService().openFile(source, { selection: { line: 0, col: 3 }, focus: true });
  });
  const editor = page.locator(".cm-content").first();
  const lines = editor.locator(".cm-line");
  await expect(editor).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  await page.keyboard.type("2");
  await expect(lines).toHaveText(["| a   | b   |", "| --- | --- |", "| 1   | 2    |", ""]);
  for (let i = 0; i < 2; i++) await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("c");
  await expect(lines).toHaveText(["| a   | bc   |", "| --- | --- |", "| 1   | 2    |", ""]);
});

test("Start New Line adds a row to a Markdown table", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/table.md";
    docBackend().files.set(source, "| a   | b   |\n| --- | --- |\n| 1   | 2   |\n");
    await editorService().openFile(source, { selection: { line: 2, col: 3 }, focus: true });
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("3");
  await expect(editor.locator(".cm-line")).toHaveText([
    "| a   | b   |",
    "| --- | --- |",
    "| 1   | 2   |",
    "| 3    |     |",
    "",
  ]);
});
