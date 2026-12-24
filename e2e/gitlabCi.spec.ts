import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/.gitlab-ci.yml";
const TEXT = "stages: [compile, check]\n.base:\n  image: node\nbuild:\n  stage: \ntest:\n  needs: []\n";

test("jobs and stages in .gitlab-ci.yml complete and are followed", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, text }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.lsp_completion = () => ({ isIncomplete: false, items: [] });
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line: 4, col: 9 }, focus: true });
    },
    { path: PATH, text: TEXT },
  );
  const editor = page.locator(".cm-content");
  const line = (index: number) => editor.locator(".cm-line").nth(index);
  const selected = () => page.evaluate(() => getSelection()?.toString());
  await expect(editor).toBeFocused();

  await page.keyboard.type("co");
  await expect(page.getByRole("option", { name: "compile" })).toBeVisible();
  // The lookup ignores Enter for the first 75 ms after it opens.
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
  await expect(line(4)).toHaveText("  stage: compile");
  await page.keyboard.press("Meta+b");
  await expect.poll(selected).toBe("compile");
  await expect(editor.locator(".cm-activeLine")).toHaveText("stages: [compile, check]");

  await line(6).click();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("b");
  await expect(page.getByRole("option", { name: "build" })).toBeVisible();
  await expect(page.getByRole("option", { name: ".base" })).toHaveCount(0);
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
  await expect(line(6)).toHaveText("  needs: [build]");
  await page.keyboard.press("Meta+b");
  await expect.poll(selected).toBe("build");
  await expect(editor.locator(".cm-activeLine")).toHaveText("build:");
});
