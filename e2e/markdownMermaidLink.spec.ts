import { expect, test } from "./fixtures";

const source = [
  "# Mermaid link reproduction",
  "",
  "[Ordinary link](docs/detail.md)",
  "",
  "```mermaid",
  "flowchart TD",
  "    A[Details]",
  '    click A href "docs/detail.md"',
  "```",
  "",
].join("\n");

for (const theme of ["light", "dark"] as const) {
  for (const kind of ["ordinary", "inline", "full screen"] as const) {
    test(`${theme}: opens a relative ${kind} link from Preview Only without navigating the workbench`, async ({
      workbench: page,
    }) => {
      await page.evaluate(
        async ({ source, theme }) => {
          const themePath = "/src/workbench/theme.ts";
          await (await import(/* @vite-ignore */ themePath)).setTheme(theme);
          const backend = "/src/editor/core/backend.ts";
          const contributions = "/src/workbench/contributions.ts";
          const { docBackend } = await import(/* @vite-ignore */ backend);
          docBackend().files.set("/dev/acme-api/README.md", source);
          docBackend().files.set(
            "/dev/acme-api/docs/detail.md",
            "# Destination\n\nThe relative link opened this document.\n",
          );
          await (await import(/* @vite-ignore */ contributions)).editorService().openFile("/dev/acme-api/README.md");
        },
        { source, theme },
      );
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.getByRole("button", { name: "Preview Only", exact: true }).click();
      const preview = page.getByRole("document", { name: "Markdown preview" });
      const diagram = preview.locator('[data-mermaid-state="ok"]');
      await expect(diagram.locator(".mermaid-drawing svg")).toBeVisible();
      const url = page.url();
      await page.screenshot({ path: test.info().outputPath("1-before.png"), animations: "disabled" });
      if (kind === "ordinary") await preview.getByRole("link", { name: "Ordinary link" }).click();
      else {
        if (kind === "full screen") {
          await diagram.getByRole("button", { name: "Full screen" }).click();
          await page.screenshot({ path: test.info().outputPath("2-fullscreen.png"), animations: "disabled" });
        }
        const host = kind === "full screen" ? page.getByRole("dialog", { name: "Diagram preview" }) : diagram;
        const node = host.locator("svg a .node");
        await expect(node).toBeVisible();
        await node.click();
      }
      await expect(page.getByRole("tab", { name: "detail.md", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("heading", { name: "Destination", exact: true })).toBeVisible();
      await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
      expect(page.url()).toBe(url);
      await expect(page.getByRole("dialog", { name: "Diagram preview" })).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("3-after.png"), animations: "disabled" });
    });
  }
}
