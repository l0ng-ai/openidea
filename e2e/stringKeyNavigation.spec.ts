import { expect, stubDesktop, test } from "./fixtures";

const USE = "/dev/acme-api/src/use.ts";
const KEYS = "/dev/acme-api/src/keys.ts";

test("Go to Declaration on a string goes to the properties of that name", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ use, keys }) => {
      const target = (container: string, line: number) => ({
        kind: "property",
        container,
        location: { path: keys, range: { start: { line, col: 2 }, end: { line, col: 6 } }, uri: null },
      });
      window.__ipc.handlers.lsp_goto = () => [];
      // The caret is on `key1` (one property) or `key2` (two).
      window.__ipc.handlers.nav_string_keys = (args) =>
        (args.pos as { line: number }).line === 0
          ? { name: "key1", targets: [target("limits", 1)], limitHit: false }
          : { name: "key2", targets: [target("limits", 2), target("Labels", 5)], limitHit: false };
      const backend = "/src/editor/core/backend.ts";
      const { files } = (await import(/* @vite-ignore */ backend)).docBackend();
      files.set(use, 'load("key1");\nload("key2");\n');
      files.set(
        keys,
        "export const limits = {\n  key1: 1,\n  key2: 2,\n};\nexport interface Labels {\n  key2: string;\n}\n",
      );
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(use, { selection: { line: 1, col: 8 }, focus: true });
    },
    { use: USE, keys: KEYS },
  );
  const line = page.locator(".cm-content:visible .cm-activeLine");
  await expect(line).toHaveText('load("key2");');

  await page.keyboard.press("Meta+b");
  await expect(page.getByText("Choose Declaration of key2 (2 found, based on syntax)")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(line).toHaveText("  key2: string;");

  await page.keyboard.press("Meta+BracketLeft");
  await expect(line).toHaveText('load("key2");');
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Meta+b");
  await expect(line).toHaveText("  key1: 1,");
  await expect(page.getByText("Matched by name only")).toBeVisible();
});
