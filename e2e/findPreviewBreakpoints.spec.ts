import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

test("toggle a breakpoint on a context line without leaving Find in Files", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await openFromTree(page, "build.gradle.kts");
  await page.evaluate(async () => {
    const path = "/dev/acme-api/orders.py";
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend().files.set(path, "def total():\n    # Calculate the order\n    return 42\n");
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.debug_set_breakpoints = () => [];
    h.languages = () => [{ id: "python", debuggable: true }];
    h.search_start = ({ query, onEvent }) => {
      if ((query as { pattern: string }).pattern !== "total") return null;
      setTimeout(() => {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path,
            relPath: "orders.py",
            matches: [{ line: 0, text: "def total():", ranges: [[4, 9]], textOffset: 0 }],
          },
        });
        window.__ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 1 },
        });
      }, 0);
      return null;
    };
  });
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  const query = dialog.getByRole("textbox", { name: "Text to find" });
  await query.fill("total");
  const result = dialog.getByRole("option");
  await result.click();
  const numbers = dialog.locator(".cm-lineNumbers");
  const marked = dialog.locator(".cm-line.cm-openidea-lineBg");
  await numbers.getByText("2", { exact: true }).click();
  await expect(marked).toHaveCount(0);
  await dialog.screenshot({ path: info.outputPath("1-before.png"), animations: "disabled" });
  const target = numbers.getByText("3", { exact: true });
  await target.click();
  await expect(marked).toHaveText("    return 42");
  await dialog.screenshot({ path: info.outputPath("2-breakpoint.png"), animations: "disabled" });
  const sent = async () => (await ipcCalls(page, "debug_set_breakpoints")).at(-1);
  await expect.poll(sent).toMatchObject({ path: "/dev/acme-api/orders.py", breakpoints: [{ line: 2 }] });
  await expect(query).toHaveValue("total");
  await expect(result).toHaveAttribute("aria-selected", "true");
  await target.click();
  await expect(marked).toHaveCount(0);
  await expect.poll(sent).toMatchObject({ path: "/dev/acme-api/orders.py", breakpoints: [] });
});
