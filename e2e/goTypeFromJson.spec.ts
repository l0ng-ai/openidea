import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/user.go";

test("generates a Go type from pasted JSON", async ({ workbench: page }) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const text = 'package acme\n\nfunc Load() {\n\tprintln("load")\n}\n';
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 3, col: 1 }, focus: true });
  }, PATH);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  const item = page.getByRole("option", { name: "Type from JSON…" });
  // The Go entries load with the first Go file.
  await expect(async () => {
    await page.keyboard.press("Meta+n");
    await expect(item).toBeVisible({ timeout: 1000 });
  }).toPass();
  await item.click();
  const dialog = page.getByRole("dialog", { name: "Generate Go Type from JSON" });
  await expect(dialog.getByLabel("JSON:")).toBeFocused();
  await page.keyboard.insertText('{\n  "id": 7,\n  "email": null');
  await page.keyboard.press("Meta+Enter");
  await expect(dialog.getByRole("alert")).toContainText("Invalid JSON");
  await page.keyboard.insertText(',\n  "tags": ["new"]\n}');
  await dialog.getByLabel("Type name:").fill("User");
  await page.keyboard.press("Enter");

  await expect(dialog).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor.locator(".cm-line")).toHaveText([
    "package acme",
    "",
    "func Load() {",
    '\tprintln("load")',
    "}",
    "",
    "type User struct {",
    '\tID    int      `json:"id"`',
    '\tEmail any      `json:"email"`',
    '\tTags  []string `json:"tags"`',
    "}",
    "",
  ]);
});
