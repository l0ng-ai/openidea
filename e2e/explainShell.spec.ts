import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter › Explain shell asks, then opens the command on explainshell.com", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/deploy.sh";
    docBackend().files.set(source, "#!/bin/sh\nif true; then\n  tar -xzf app.tgz \\\n    -C /srv | wc -l\nfi\n");
    await editorService().openFile(source, { selection: { line: 3, col: 6 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const opened = () =>
    page.evaluate(() => window.__ipc.calls.filter((c) => c.cmd === "plugin:opener|open_url").map((c) => c.args.url));
  const dialog = page.getByRole("dialog", { name: "Explain shell" });
  const editor = page.locator(".cm-content").first();
  const choose = async () => {
    await expect(editor).toBeFocused();
    const explain = page.getByRole("option", { name: "Explain shell" });
    // The shell actions load with the first shell file.
    await expect(async () => {
      await page.keyboard.press("Alt+Enter");
      await expect(explain).toBeVisible({ timeout: 1000 });
    }).toPass();
    await explain.click();
    await expect(dialog).toContainText("tar -xzf app.tgz -C /srv | wc -l");
  };

  await choose();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await opened()).toEqual([]);

  await choose();
  await page.keyboard.press("Enter");
  await expect
    .poll(opened)
    .toEqual(["https://explainshell.com/explain?cmd=tar%20-xzf%20app.tgz%20-C%20%2Fsrv%20%7C%20wc%20-l"]);
  await expect(editor).toBeFocused();
});
