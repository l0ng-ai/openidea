import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("a breakpoint stays off until the one it depends on is hit", async ({ workbench: page }) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/src/main/java/demo/Checkout.java";
  await page.evaluate(async (path) => {
    window.__ipc.handlers.debug_set_breakpoints = () => [];
    const contributionsModule = "/src/workbench/contributions.ts";
    const storeModule = "/src/features/debugger/breakpoints/store.ts";
    const actionsModule = "/src/platform/actions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributionsModule);
    const { addBreakpoint } = await import(/* @vite-ignore */ storeModule);
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await editorService().openFile(path);
    addBreakpoint("/dev/acme-api/src/main/java/demo/authentication/LoginRequestHandlerImplementation.java", 41);
    addBreakpoint(path, 0);
    await executeAction("debug.viewBreakpoints");
  }, path);
  const dialog = page.getByRole("dialog", { name: "Breakpoints" });
  await dialog.getByRole("option", { name: /Checkout\.java:1(?!\d)/ }).click();
  const choice = dialog.getByRole("button", { name: /^Disable until hitting/ });
  await choice.click();
  await page.getByRole("option", { name: /^LoginRequestHandlerImplementation\.java:42/ }).click();
  await expect(choice).toContainText("LoginRequestHandlerImplementation.java:42");
  await dialog.getByRole("radio", { name: "Leave enabled" }).check();
  // The long name doesn't push the choice out of the details pane.
  const pane = (await dialog.locator("#breakpoint-detail").boundingBox())!;
  const field = (await choice.boundingBox())!;
  expect(field.x + field.width).toBeLessThanOrEqual(pane.x + pane.width);

  const sent = async () =>
    (await ipcCalls(page, "debug_set_breakpoints")).filter((call) => call.path === path).at(-1)?.breakpoints;
  await expect.poll(sent).toEqual([expect.objectContaining({ line: 0, enabled: false })]);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const number = page.locator(".cm-lineNumbers .cm-gutterElement").filter({ hasText: /^1$/ });
  const border = () => number.evaluate((el) => getComputedStyle(el, "::before").borderTopStyle);
  await expect.poll(border).toBe("dashed");
  await number.hover();
  await expect(number).toHaveAttribute("title", "Disabled until LoginRequestHandlerImplementation.java:42 is hit");

  await page.evaluate(async () => {
    const storeModule = "/src/features/debugger/breakpoints/store.ts";
    const { reachBreakpoint } = await import(/* @vite-ignore */ storeModule);
    reachBreakpoint("/dev/acme-api/src/main/java/demo/authentication/LoginRequestHandlerImplementation.java", 41);
  });
  await expect.poll(border).toBe("none");
  await expect.poll(sent).toEqual([expect.objectContaining({ line: 0, enabled: true })]);
});
