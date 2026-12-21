import type { EditorView } from "@codemirror/view";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("a Java breakpoint debugged by java-analyzer offers Suspend: All / Thread, kept and sent", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/src/main/java/demo/Worker.java";
  await page.evaluate(async (path) => {
    const contributionsModule = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributionsModule);
    window.__ipc.handlers.debug_set_breakpoints = () => [];
    window.__ipc.handlers.java_debug_adapter = () => "java-analyzer";
    await editorService().openFile(path);
  }, path);
  await page.locator(".cm-content").evaluate(async (editor, path) => {
    const view = (editor as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    const insert = [
      "package demo;",
      "",
      "class Worker implements Runnable {",
      "  public void run() {",
      "    int done = 0;",
      "    done++;",
      "  }",
      "}",
    ].join("\n");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
    const breakpointsModule = "/src/features/debugger/breakpoints/store.ts";
    const { addBreakpoint } = await import(/* @vite-ignore */ breakpointsModule);
    addBreakpoint(path, 4);
  }, path);
  const open = () =>
    page.locator(".cm-lineNumbers .cm-gutterElement").filter({ hasText: /^5$/ }).click({ button: "right" });
  await open();

  const popup = page.getByRole("dialog", { name: "Breakpoint properties" });
  const policy = popup.getByRole("radiogroup", { name: "Suspend policy" });
  await expect(policy.getByRole("radio", { name: "All" })).toBeChecked();
  await policy.getByRole("radio", { name: "Thread" }).check();
  await popup.getByRole("button", { name: "Done", exact: true }).click();
  await expect(popup).toBeHidden();

  await expect
    .poll(async () => (await ipcCalls(page, "debug_set_breakpoints")).at(-1)?.breakpoints)
    .toEqual([expect.objectContaining({ line: 4, suspendThread: true })]);
  await open();
  await expect(policy.getByRole("radio", { name: "Thread" })).toBeChecked();
  await popup.getByRole("checkbox", { name: "Suspend" }).uncheck();
  await expect(policy.getByRole("radio", { name: "Thread" })).toBeDisabled();
});
