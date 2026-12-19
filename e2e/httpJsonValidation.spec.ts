import { expect, test } from "./fixtures";

test("flags invalid JSON bodies in .http editors and clears them once fixed", async ({ workbench: page }) => {
  const path = "/dev/acme-api/api.http";
  await page.evaluate(async (filePath) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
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
