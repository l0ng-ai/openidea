import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/.github/workflows/ci.yml";
const TEXT = `jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - id: meta
        run: echo "version=1" >> "$GITHUB_OUTPUT"
      - run: echo 
`;

test("contexts and functions complete and go to their declarations in a GitHub workflow's expressions", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, text }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.lsp_completion = () => ({ isIncomplete: false, items: [] });
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line: 6, col: 18 }, focus: true });
    },
    { path: PATH, text: TEXT },
  );
  const editor = page.locator(".cm-content");
  const options = page.getByRole("option");
  await expect(editor).toBeFocused();

  await page.keyboard.type("${{ st");
  await expect(options.filter({ hasText: "steps" })).toBeVisible();
  await expect(options.filter({ hasText: "strategy" })).toBeVisible();
  await page.keyboard.type("eps.");
  await expect(options).toHaveText(["meta"]);
  await options.click();
  await page.keyboard.type(".outputs.");
  await expect(options).toHaveText(["version"]);
  await options.click();
  await expect(editor.locator(".cm-line").nth(6)).toHaveText("      - run: echo ${{ steps.meta.outputs.version}}");
  await page.keyboard.type(" && conta");
  await expect(options).toHaveText(["contains(search, item)"]);
  await options.click();
  await page.keyboard.type("env.A");
  await expect(editor.locator(".cm-line").nth(6)).toHaveText(
    "      - run: echo ${{ steps.meta.outputs.version && contains(env.A)}}",
  );

  await page.keyboard.press("Home");
  for (let i = 0; i < "- run: echo ${{ steps.me".length; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Meta+b");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("meta");
  await expect(editor.locator(".cm-activeLine")).toHaveText("      - id: meta");
});
