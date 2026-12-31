import { expect, stubDesktop, test } from "./fixtures";

test("Generate writes a while loop below the caret's line of a shell script", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/deploy.sh";
    docBackend().files.set(source, "#!/bin/bash\nif true; then\nfi\n");
    await editorService().openFile(source, { selection: { line: 1, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_action_query = () => ({ actions: [], advertisedKinds: null });
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Meta+n");
  const options = page.getByRole("dialog", { name: "Generate", exact: true }).getByRole("option");
  await expect(options).toHaveText(["For Loop", "While Loop", "Until Loop"]);
  await options.nth(1).click();
  await page.keyboard.type("-f lock");
  await page.keyboard.press("Tab");
  await page.keyboard.type("sleep 1");
  await expect(editor.locator(".cm-line")).toHaveText([
    "#!/bin/bash",
    "if true; then",
    "  while [ -f lock ]; do",
    "    sleep 1",
    "  done",
    "fi",
    "",
  ]);
});
