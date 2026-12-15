import { expect, test } from "./fixtures";

test("built-in Select All skips inactive Markdown previews", async ({ workbench: page }) => {
  const preview = page.getByRole("document", { name: "Markdown preview" });
  for (const [name, label] of [
    ["first.md", "First preview"],
    ["second.md", "Second preview"],
  ] as const) {
    await page.evaluate(
      async ({ name, label }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const servicePath = "/src/workbench/contributions.ts";
        const { docBackend } = await import(backendPath);
        const { editorService } = await import(servicePath);
        const path = `/dev/acme-api/${name}`;
        docBackend().files.set(path, `# ${label}\n\n${label} tail.`);
        await editorService().openFile(path);
      },
      { name, label },
    );
    await page.getByRole("button", { name: "Preview Only", exact: true }).click();
    await expect(preview.getByRole("heading", { name: label, exact: true })).toBeVisible();
  }

  const selectAll = async (label: string) => {
    await preview.getByRole("heading", { name: label, exact: true }).click();
    await expect(preview).toBeFocused();
    const selected = await page.evaluate(async () => {
      document.execCommand("selectAll");
      // Let the preview's selectionchange handler settle the native range.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return document.getSelection()?.toString().replace(/\s+/g, " ").trim();
    });
    expect(selected).toBe(`${label} ${label} tail.`);
  };
  await selectAll("Second preview");
  await page.getByRole("tab", { name: /first\.md/ }).click();
  await selectAll("First preview");
});
