import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter on a URL adds a request to the generated requests", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/config.json";
    docBackend().files.set(source, '{\n  "orders": "https://api.example.com/orders?page=2"\n}\n');
    docBackend().files.set("/dev/scratches/generated-requests.http", "### Ping\nGET https://api.example.com/ping\n");
    await editorService().openFile(source, { selection: { line: 1, col: 30 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
    window.__ipc.handlers.fs_scratches_dir = () => "/dev/scratches";
    window.__ipc.handlers.fs_create_file = () => {
      throw { kind: "alreadyExists", message: "exists", detail: null };
    };
  });
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Generate Request in HTTP Client" }).click();
  await expect(page.getByRole("tab", { name: /generated-requests\.http/ })).toHaveAttribute("aria-selected", "true");
  const lines = page.locator(".cm-content:visible .cm-line");
  await expect(lines).toHaveText([
    "### Ping",
    "GET https://api.example.com/ping",
    "",
    "### GET https://api.example.com/orders?page=2",
    "GET https://api.example.com/orders?page=2",
    "",
  ]);
});
