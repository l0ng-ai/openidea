import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

test("⌥↵ on a line with a breakpoint disables, edits and removes it", async ({ workbench: page }) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/payments.ts";
  await page.evaluate(async (path) => {
    const contributionsModule = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributionsModule);
    await editorService().openFile(path);
  }, path);
  const content = page.locator(".cm-content");
  await content.evaluate(async (editor, path) => {
    const view = (editor as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    const insert = Array.from({ length: 6 }, (_, i) => `const amount${i + 1} = ${i * 10};`).join("\n");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
    view.dispatch({ selection: { anchor: view.state.doc.line(3).to } });
    view.focus();
    const breakpointsModule = "/src/features/debugger/breakpoints/store.ts";
    const { addBreakpoint } = await import(/* @vite-ignore */ breakpointsModule);
    window.__ipc.handlers.debug_set_breakpoints = () => [];
    addBreakpoint(path, 2);
  }, path);
  const gutter = page.locator(".cm-lineNumbers .cm-gutterElement").filter({ hasText: /^3$/ });
  const choose = async (label: string) => {
    await expect(content).toBeFocused();
    await page.keyboard.press("Alt+Enter");
    const row = page.getByRole("option", { name: label });
    await expect(row).toBeVisible();
    // Reached with the keyboard: the breakpoint rows come last.
    for (let i = 0; i < 12 && (await row.getAttribute("aria-selected")) !== "true"; i++)
      await page.keyboard.press("ArrowDown");
    await expect(row).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(row).toBeHidden();
  };
  await expect(gutter).toHaveClass(/normal/);

  await choose("Disable Breakpoint");
  await expect(gutter).toHaveClass(/disabled/);
  await choose("Enable Breakpoint");
  await expect(gutter).toHaveClass(/normal/);

  const properties = page.getByRole("dialog", { name: "Breakpoint properties" });
  // The second time the debugger's dialogs are already loaded.
  for (let i = 0; i < 2; i++) {
    await choose("Edit Breakpoint");
    await expect(properties).toBeVisible();
    expect(await properties.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(properties).toBeHidden();
  }

  await choose("Remove Breakpoint");
  await expect(gutter).not.toHaveClass(/normal|disabled/);
});
