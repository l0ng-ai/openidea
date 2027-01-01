import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("Find and Replace open in the editor after a Find in Files preview closed with focus", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await openFromTree(page, "build.gradle.kts");
  await page.evaluate(async () => {
    const path = "/dev/acme-api/orders.py";
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend().files.set(path, "def total():\n    return 42\n");
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.search_start = ({ onEvent }) => {
      setTimeout(() => {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path,
            relPath: "orders.py",
            matches: [{ line: 0, text: "def total():", ranges: [[4, 9]], textOffset: 0 }],
          },
        });
        window.__ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 1 },
        });
      }, 0);
      return null;
    };
  });
  await page.keyboard.press("Meta+Shift+f");
  const dialog = page.getByRole("dialog", { name: "Find in Files" });
  await dialog.getByRole("textbox", { name: "Text to find" }).fill("total");
  await dialog.getByRole("option").click();
  const preview = dialog.getByRole("region", { name: "Preview", exact: true }).locator(".cm-content");
  await preview.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The preview was torn down with focus: the editor's Find and Replace must not stay disabled.
  await page.locator(".cm-editor .cm-content").first().click();
  await page.keyboard.press("Meta+f");
  const findBar = page.getByRole("search", { name: "Find in file" });
  await expect(findBar.getByRole("textbox", { name: "Find", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(findBar).toBeHidden();
  await page.keyboard.press("Meta+r");
  const replaceBar = page.getByRole("search", { name: "Replace in file" });
  await expect(replaceBar.getByRole("textbox", { name: "Replace", exact: true })).toBeVisible();
});
