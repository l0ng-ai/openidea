import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter removes a declaration that a shorthand overwrites", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/layout.css";
    const text = "a {\n  margin-top: 1px;\n  margin: 0 auto;\n  height: 100vh;\n  height: 100dvh;\n}\n";
    docBackend().files.set(source, text);
    await editorService().openFile(source, { selection: { line: 1, col: 5 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  await expect(editor.locator(".cm-lintRange-warning")).toHaveText(["margin-top: 1px"]);
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Remove overwritten declaration" }).click();
  await expect(editor.locator(".cm-line")).toHaveText([
    "a {",
    "  margin: 0 auto;",
    "  height: 100vh;",
    "  height: 100dvh;",
    "}",
    "",
  ]);
  await expect(editor.locator(".cm-lintRange-warning")).toHaveCount(0);
});
