import { expect, test } from "./fixtures";

test("an unused Markdown link definition is greyed out, a repeated one is underlined", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/links.md";
    docBackend().files.set(
      source,
      "See [guide].\n\n[guide]: https://example.com/a\n[Guide]: https://example.com/b\n[old]: https://example.com/c\n",
    );
    await editorService().openFile(source, { focus: true });
  });
  const editor = page.locator(".cm-content").first();
  await expect(editor.locator(".cm-lintRange-warning.cm-lsp-unnecessary")).toHaveText("old");
  await expect(editor.locator(".cm-lintRange-warning:not(.cm-lsp-unnecessary)")).toHaveText("Guide");
});

test("a Markdown link label without a definition is underlined and named", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/links.md";
    docBackend().files.set(source, "See [the guide][guide] and [Unreleased].\n");
    await editorService().openFile(source, { focus: true });
  });
  const warning = page.locator(".cm-content").first().locator(".cm-lintRange-warning");
  await expect(warning).toHaveText("guide");
  await warning.hover();
  await expect(page.getByText("Cannot resolve link label 'guide'")).toBeVisible();
});
