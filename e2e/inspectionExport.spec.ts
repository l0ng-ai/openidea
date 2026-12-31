import { expect, stubDesktop, test } from "./fixtures";

test("the inspection results are saved from the tool window's toolbar", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const { handlers } = window.__ipc;
    const written: Array<{ path: string; text: string }> = [];
    Object.assign(window, { written });
    handlers.inspect_code = ({ onEvent }) => {
      const diagnostic = (line: number, message: string) => ({
        range: { start: { line, col: 6 }, end: { line, col: 14 } },
        severity: "warning",
        message,
        source: "lint",
        code: "no-unused",
      });
      const file = {
        path: "/dev/acme-api/src/cart.ts",
        relPath: "src/cart.ts",
        diagnostics: [diagnostic(2, "'total' is unused"), diagnostic(7, "'rate' is unused")],
      };
      window.__ipc.send(onEvent, { type: "started", total: 1 });
      window.__ipc.send(onEvent, { type: "file", done: 1, file });
      const summary = { files: 1, problems: 2, skipped: 0, failed: 0, cancelled: false, elapsedMs: 30 };
      window.__ipc.send(onEvent, { type: "done", summary });
    };
    handlers["plugin:dialog|save"] = ({ options }) => `/tmp/${(options as { defaultPath: string }).defaultPath}`;
    handlers.fs_replace_file_bytes = ({ path, data }) => {
      const bytes = Uint8Array.from(atob(data as string), (c) => c.charCodeAt(0));
      written.push({ path: path as string, text: new TextDecoder().decode(bytes) });
      return null;
    };
    const analysis = "/src/features/analysis/inspect.ts";
    await (await import(/* @vite-ignore */ analysis)).runInspection({ kind: "project", directory: "" });
  });
  const written = () =>
    page.evaluate(() => (window as unknown as { written: Array<{ path: string; text: string }> }).written);

  const tree = page.getByRole("tree", { name: "Inspection results" });
  await tree.getByRole("treeitem").filter({ hasText: "'total' is unused" }).click();
  await page.keyboard.press("Backspace");
  const button = page.getByRole("button", { name: "Export Inspection Results" });
  await button.click();
  await page.getByRole("menuitem", { name: "Export Inspection Results to XML…" }).click();
  await expect.poll(written).toHaveLength(1);
  await button.click();
  await page.getByRole("menuitem", { name: "Export Inspection Results to HTML…" }).click();
  await expect.poll(written).toHaveLength(2);

  const [xml, html] = await written();
  expect(xml!.path).toBe("/tmp/Inspection Results.xml");
  expect(xml!.text).toContain("<line>8</line>");
  expect(xml!.text).not.toContain("total");
  expect(html!.path).toBe("/tmp/Inspection Results.html");
  await page.setContent(html!.text);
  await expect(page.getByText("'rate' is unused")).toBeVisible();
  await page.getByText("lint(no-unused)").click();
  await expect(page.getByText("'rate' is unused")).toBeHidden();
});
