import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("Jump to Source opens the frame the arrow keys selected", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const stateModule = "/src/features/debugger/state.ts";
    const workbenchModule = "/src/workbench/contributions.ts";
    const { adoptSession, handleDebugEvent } = await import(/* @vite-ignore */ stateModule);
    const { toolWindowService } = await import(/* @vite-ignore */ workbenchModule);
    const handlers = window.__ipc.handlers;
    const frame = (id: number, name: string) => ({ id, name, path: null, line: 41, column: 0, presentationHint: null });
    handlers.debug_stack_trace = () => [
      { ...frame(7, "OrderController.place"), sourceUrl: "dap-source:1/7" },
      { ...frame(8, "OrderService.save"), sourceUrl: "dap-source:1/8" },
    ];
    handlers.debug_fetch_source = () => {
      throw { kind: "protocol", message: "closed", detail: null };
    };
    handlers.debug_threads = () => [{ id: 9, name: "main" }];
    handlers.debug_scopes = () => [];
    adoptSession(98, { name: "Orders", adapter: "java-debug", status: "running" });
    toolWindowService().show("debug", true);
    handleDebugEvent(98, {
      kind: "stopped",
      threadId: 9,
      allThreadsStopped: false,
      reason: "breakpoint",
      description: null,
    });
  });

  const frames = page.getByRole("region", { name: "Debug", exact: true }).getByRole("listbox", { name: "Frames" });
  await expect(frames.getByRole("option", { name: /OrderController/ })).toHaveAttribute("aria-selected", "true");
  await frames.focus();
  await page.keyboard.press("ArrowDown");
  await expect(frames.getByRole("option", { name: /OrderService/ })).toHaveAttribute("aria-selected", "true");
  const opened = async () => (await ipcCalls(page, "debug_fetch_source")).map((c) => (c as { url: string }).url);
  await expect.poll(async () => (await opened()).at(-1)).toBe("dap-source:1/8");
  const before = (await opened()).length;
  await page.keyboard.press("F4");
  await expect.poll(async () => (await opened()).slice(before)).toEqual(["dap-source:1/8"]);
});
