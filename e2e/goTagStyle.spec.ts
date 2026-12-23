import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter changes the naming style of a Go struct's tags from the keyboard", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/user.go";
    docBackend().files.set(
      source,
      'package acme\n\ntype User struct {\n\tID   int    `json:"user_id"`\n\tName string `json:"first_name,omitempty"`\n}\n',
    );
    await editorService().openFile(source, { selection: { line: 3, col: 22 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor).toBeFocused();
  const intention = page.getByRole("option", { name: "Change field name style in tags" });
  // The Go actions load with the first Go file.
  await expect(async () => {
    await page.keyboard.press("Alt+Enter");
    await expect(intention).toBeVisible({ timeout: 1000 });
  }).toPass();
  await intention.click();
  await expect(page.getByRole("option")).toHaveText([
    /camelCase\s*userId/,
    /PascalCase\s*UserId/,
    /kebab-case\s*user-id/,
  ]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(editor).toContainText('json:"UserId"');
  await expect(editor).toContainText('json:"FirstName,omitempty"');
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText('json:"user_id"');
  await expect(editor).toContainText('json:"first_name,omitempty"');
});
