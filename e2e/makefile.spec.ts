import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/Makefile";
const TEXT = "include common.mk\nCFLAGS = -O2\n\nall: \n\nbuild-all: main.c\n\t$(CC) \n";
const COMMON = "CC = clang\n";

test("a Makefile completes and follows targets and variables", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, text, common }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.lsp_completion = () => ({ isIncomplete: false, items: [] });
      window.__ipc.handlers.fs_read_text = () => common;
      window.__ipc.handlers.fs_probe = () => ({ size: common.length, binary: false, tooLarge: false });
      const module = "/src/editor/core/backend.ts";
      const backend = (await import(/* @vite-ignore */ module)).docBackend();
      const open = backend.open.bind(backend);
      backend.open = async (file: string) => ({ ...(await open(file)), language: "makefile" });
      backend.files.set(path, text);
      backend.files.set("/dev/acme-api/common.mk", common);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line: 3, col: 5 }, focus: true });
    },
    { path: PATH, text: TEXT, common: COMMON },
  );
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line");
  await expect(editor).toBeFocused();

  await page.keyboard.type("b");
  const target = page.getByRole("option", { name: "build-all" });
  await expect(target).toBeVisible();
  await expect(page.getByRole("option", { name: "CFLAGS" })).toHaveCount(0);
  await target.click();
  await expect(line.nth(3)).toHaveText("all: build-all");

  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText("build-all: main.c");

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.type("$(CF");
  await page.getByRole("option", { name: "CFLAGS" }).click();
  await expect(line.nth(6)).toContainText("$(CC) $(CFLAGS)");

  // `CC` is assigned in the included file.
  for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText("CC = clang");
});
