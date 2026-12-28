import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

test("a line breakpoint is dragged to another line with its condition", async ({ workbench: page }) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/payments.ts";
  await page.evaluate(async (path) => {
    const contributionsModule = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributionsModule);
    await editorService().openFile(path);
  }, path);
  await page.locator(".cm-content").evaluate(async (editor, path) => {
    const view = (editor as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    const insert = Array.from({ length: 14 }, (_, i) => `const amount${i + 1} = ${i * 10};`).join("\n");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
    const breakpointsModule = "/src/features/debugger/breakpoints/store.ts";
    const { addBreakpoint } = await import(/* @vite-ignore */ breakpointsModule);
    window.__ipc.handlers.debug_set_breakpoints = () => [];
    addBreakpoint(path, 2, { condition: "amount3 > 5" });
  }, path);
  const row = (n: number) =>
    page.locator(".cm-lineNumbers .cm-gutterElement").filter({ hasText: new RegExp(`^${n}$`) });
  const stored = () =>
    page.evaluate(async (path) => {
      const breakpointsModule = "/src/features/debugger/breakpoints/store.ts";
      const { breakpointsOf } = await import(/* @vite-ignore */ breakpointsModule);
      return breakpointsOf(path).map((b: { line: number; condition: string }) => [b.line, b.condition]);
    }, path);
  await expect(row(3)).toHaveClass(/conditional/);

  await row(3).hover();
  await page.mouse.down();
  await row(7).hover();
  await expect(row(7)).toHaveClass(/drop/);
  await page.mouse.up();
  await expect(row(7)).toHaveClass(/conditional/);
  await expect(row(3)).not.toHaveClass(/conditional/);
  expect(await stored()).toEqual([[6, "amount3 > 5"]]);

  // A click still removes it, and a drag from another line still selects lines.
  await row(7).click();
  expect(await stored()).toEqual([]);
  await row(2).hover();
  await page.mouse.down();
  await row(4).hover();
  await page.mouse.up();
  expect(await page.evaluate(() => getSelection()?.toString())).toContain("const amount3");
});
