import { expect, test } from "./fixtures";

for (const theme of ["Light", "Dark"]) {
  test(`PHP named arguments keep their own colour after Apply in Islands ${theme}`, async ({
    workbench: page,
  }, info) => {
    // The editor and settings stores live in the browser, not the Playwright worker.
    await page.evaluate(async () => {
      const backend = "/src/editor/core/backend.ts";
      const contributions = "/src/workbench/contributions.ts";
      const path = "/dev/acme-api/Greeting.php";
      (await import(backend)).docBackend().files.set(
        path,
        `<?php
#[Route(path: '/hello')]
class Greeting {
    public function __construct(private readonly string $name) {}
    public function hello(int $id): void {
        greet(message: $this->name, id: $id);
    }
}`,
      );
      await (await import(contributions)).editorService().openFile(path);
    });
    const editor = page.locator('.cm-editor[data-language="PHP"]');
    const label = editor.locator(".cm-sem-php-named-argument").filter({ hasText: "message" });
    await expect(label).toBeVisible();
    await page.keyboard.press("Meta+,");
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog
      .locator('[role="treeitem"][aria-level="2"]')
      .filter({ hasText: /^Appearance$/ })
      .click();
    await dialog.getByRole("button", { name: "Theme", exact: true }).click();
    await page.getByRole("option", { name: `Islands ${theme}`, exact: true }).click();
    if (theme === "Dark") await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme.toLowerCase());
    const search = dialog.getByRole("textbox", { name: "Search settings" });
    await search.fill("PHP interpreter");
    await dialog.getByRole("treeitem", { name: "PHP", exact: true }).click();
    await search.clear();
    await dialog.getByRole("button", { name: "Configure PHP colors…" }).click();
    await page.setViewportSize({ width: 950, height: 730 });
    const tree = dialog.getByRole("tree", { name: "Color scheme attributes" });
    const preview = dialog.getByLabel("Color scheme preview", { exact: true });
    const example = preview.getByText("label", { exact: true });
    await example.click();
    await expect(tree.getByRole("treeitem", { name: "Named argument", selected: true })).toBeVisible();
    await dialog.getByRole("textbox", { name: "Foreground hex", exact: true }).fill("#118899");
    await expect(example).toHaveCSS("color", "rgb(17, 136, 153)");
    await page.screenshot({ path: info.outputPath("php-settings.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    await expect(label).toHaveCSS("color", "rgb(17, 136, 153)");
    await expect(editor.locator(".cm-sem-parameter").first()).not.toHaveCSS("color", "rgb(17, 136, 153)");
    await expect(editor.locator(".cm-sem-php-this")).toHaveText("$this");
    await page.screenshot({ path: info.outputPath("php-editor.png"), animations: "disabled" });
  });
}
