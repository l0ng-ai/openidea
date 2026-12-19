import { expect, test } from "./fixtures";

test("flags invalid JSON bodies in .http editors and clears them once fixed", async ({ workbench: page }) => {
  const path = "/dev/acme-api/api.http";
  await page.evaluate(async (filePath) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const tauriCorePath = "/src/platform/tauriCore.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    const { setInvokeRoute } = await import(/* @vite-ignore */ tauriCorePath);
    const blocks = [
      {
        index: 0,
        name: null,
        method: "POST",
        url: "https://api.example.com/users",
        line: 0,
        startLine: 0,
        endLine: 6,
        kind: "request",
        bodyStartLine: 3,
        bodyEndLine: 6,
        contentType: "application/json",
      },
      {
        index: 1,
        name: "Headerless JSON with trailing comma",
        method: "POST",
        url: "https://api.example.com/orders",
        line: 9,
        startLine: 8,
        endLine: 14,
        kind: "request",
        bodyStartLine: 11,
        bodyEndLine: 14,
        contentType: null,
      },
      {
        index: 2,
        name: "Plain text is untouched",
        method: "POST",
        url: "https://api.example.com/notes",
        line: 17,
        startLine: 16,
        endLine: 20,
        kind: "request",
        bodyStartLine: 20,
        bodyEndLine: 20,
        contentType: "text/plain",
      },
    ];
    setInvokeRoute((cmd: string) => (cmd === "http_requests" ? Promise.resolve(blocks) : null));
    docBackend().files.set(
      filePath,
      [
        "POST https://api.example.com/users",
        "Content-Type: application/json",
        "",
        "{",
        '  "name": "Alice",',
        '  "role": admin',
        "}",
        "",
        "### Headerless JSON with trailing comma",
        "POST https://api.example.com/orders",
        "",
        "{",
        '  "item": "{{sku}}",',
        '  "qty": 2,',
        "}",
        "",
        "### Plain text is untouched",
        "POST https://api.example.com/notes",
        "Content-Type: text/plain",
        "",
        '{"not_json": }',
      ].join("\n"),
    );
    await editorService().openFile(filePath, { focus: true });
  }, path);

  const editor = page.getByRole("tabpanel", { name: "api.http" }).locator(".cm-editor");
  await expect(editor).toBeVisible();
  // One error on `admin` (unquoted value) and one on `,` (trailing comma); text/plain is untouched.
  await expect(editor.locator(".cm-lintRange-error")).toHaveCount(2);
  await expect(
    page.getByRole("toolbar", { name: "Tool windows" }).getByRole("button", { name: "Problems" }),
  ).toContainText("2");

  // Fix both errors in the live editor and confirm diagnostics clear after debounce.
  await page.evaluate(async (filePath) => {
    const controllerPath = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerPath);
    const view = editorController().manager.get(filePath)?.primarySlot()?.view;
    if (!view) throw new Error("missing HTTP editor view");
    const fixed = view.state.doc
      .toString()
      .replace('"role": admin', '"role": "admin"')
      .replace('"qty": 2,', '"qty": 2');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: fixed } });
  }, path);

  await expect(editor.locator(".cm-lintRange-error")).toHaveCount(0);
  await expect(
    page.getByRole("toolbar", { name: "Tool windows" }).getByRole("button", { name: "Problems" }),
  ).not.toContainText("2");
});
