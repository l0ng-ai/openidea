import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/requests.http";

test("puts query parameters on separate lines from the context actions", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async (path) => {
    window.__ipc.handlers.lsp_code_actions = () => [];
    window.__ipc.handlers.http_requests = () => [
      { index: 0, kind: "request", name: null, method: "GET", url: "", line: 0, startLine: 0, endLine: 0 },
    ];
    const backend = "/src/editor/core/backend.ts";
    const text = "GET https://example.com/users?page=1&size=20\n";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
    const service = "/src/workbench/contributions.ts";
    await (
      await import(/* @vite-ignore */ service)
    )
      .editorService()
      .openFile(path, { selection: { line: 0, col: text.indexOf("size") }, focus: true });
  }, PATH);
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Put query parameters on separate lines" }).click();
  await expect(editor.locator(".cm-line")).toHaveText([
    "GET https://example.com/users?",
    /^\s+page=1&$/,
    /^\s+size=20$/,
    "",
  ]);
  await expect(editor).toBeFocused();
});
