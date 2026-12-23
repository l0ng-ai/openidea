import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/docs/setup.md";
const TEXT = [
  "See [flags](#build_flags) and [the second one](#usage-1).",
  "",
  "# Usage",
  "",
  "```sh",
  "# build_flags",
  "```",
  "",
  "## build_flags",
  "",
  "# Usage",
  "",
].join("\n");

for (const [link, line] of [
  ["build_flags", 9],
  ["usage-1", 11],
] as const) {
  test(`Go to Declaration on a link to #${link} opens its heading`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ path, text, col }) => {
        window.__ipc.handlers.lsp_document_links = () => [];
        window.__ipc.handlers.lsp_goto = () => [];
        const backend = "/src/editor/core/backend.ts";
        (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
        const service = "/src/workbench/contributions.ts";
        await (
          await import(/* @vite-ignore */ service)
        )
          .editorService()
          .openFile(path, { selection: { line: 0, col }, focus: true });
      },
      { path: PATH, text: TEXT, col: TEXT.indexOf(`#${link}`) + 3 },
    );
    const active = page.locator(".cm-lineNumbers .cm-activeLineGutter");
    await expect(page.locator(".cm-content")).toBeFocused();
    await expect(active).toHaveText("1");

    await page.keyboard.press("ControlOrMeta+b");
    await expect(active).toHaveText(String(line));
    await expect(page.locator(".cm-content")).toBeFocused();
  });
}
