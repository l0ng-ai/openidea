import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/.github/workflows/ci.yml";
const TEXT = "jobs:\n  build:\n    runs-on: ubuntu-latest\n  test:\n    needs: \n    runs-on: ubuntu-latest\n";

test("needs: in a GitHub workflow completes, reports and goes to jobs", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, text }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.lsp_completion = () => ({ isIncomplete: false, items: [] });
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line: 4, col: 11 }, focus: true });
    },
    { path: PATH, text: TEXT },
  );
  const editor = page.locator(".cm-content");
  const needs = editor.locator(".cm-line").nth(4);
  const problem = editor.locator(".cm-lintRange-error");
  await expect(editor).toBeFocused();

  await page.keyboard.type("b");
  const option = page.getByRole("option", { name: "build" });
  await expect(option).toBeVisible();
  await expect(page.getByRole("option", { name: "test" })).toHaveCount(0);
  await expect(problem).toHaveText("b");
  await page.keyboard.press("Enter");
  await expect(needs).toHaveText("    needs: build");
  await expect(problem).toHaveCount(0);

  await page.keyboard.press("Meta+b");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("build");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  build:");

  // `build` waiting for `test` closes the circle.
  await page.keyboard.press("End");
  await page.keyboard.type("\nneeds: test");
  await expect(problem).toHaveText(["test", "build"]);
});
