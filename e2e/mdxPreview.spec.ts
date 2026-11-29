import { expect, test } from "./fixtures";

test("previews MDX safely on open, opts into sandboxed JSX execution, and configures MDX execution in Settings", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);

    docBackend().files.set(
      "/dev/acme-api/Counter.tsx",
      [
        'import { useState } from "react";',
        "export function Counter({ initial = 1 }: { initial?: number }) {",
        "  const [count, setCount] = useState(initial);",
        "  return (",
        '    <button type="button" onClick={() => setCount((c) => c + 1)}>',
        "      Clicks: {count}",
        "    </button>",
        "  );",
        "}",
      ].join("\n"),
    );

    docBackend().files.set("/dev/acme-api/Part.mdx", "Transcluded **MDX** snippet from `./Part.mdx`.");

    docBackend().files.set(
      "/dev/acme-api/guide.mdx",
      [
        "---",
        'title: "Interactive Guide"',
        "---",
        "",
        "{/* Stripped MDX comment */}",
        'import { Counter } from "./Counter";',
        'import Part from "./Part.mdx";',
        "",
        "# {frontmatter.title}",
        "",
        "<Steps>",
        '  <Step title="Safe static preview">',
        "    Documentation tags render immediately.",
        "  </Step>",
        "</Steps>",
        "",
        '<Note title="Sandbox">Runs inside an isolated frame.</Note>',
        "",
        "<Part />",
        "",
        "<Counter initial={3} />",
      ].join("\n"),
    );

    await editorService().openFile("/dev/acme-api/guide.mdx");
  });

  // 1. Safe static preview renders immediately without executing JSX, and shows the opt-in banner.
  await expect(page.getByRole("button", { name: "Editor Only", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Editor and Preview", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview Only", exact: true })).toBeVisible();

  await expect(page.getByText("This MDX file contains JSX components or imports.")).toBeVisible();
  const staticPreview = page.getByRole("document", { name: "Markdown preview" });
  await expect(staticPreview).toContainText("Safe static preview");
  await expect(staticPreview).toContainText("Runs inside an isolated frame.");
  await expect(staticPreview).not.toContainText("Stripped MDX comment");

  // 2. Dynamic opt-in launches the sandboxed iframe and evaluates imported TSX + transcluded MDX.
  await page.getByRole("button", { name: "Run JSX", exact: true }).click();
  await expect(page.getByText("Running JSX in sandbox")).toBeVisible();

  const sandboxFrame = page.frameLocator('iframe[title="MDX preview"]');
  await expect(sandboxFrame.getByRole("heading", { name: "Interactive Guide" })).toBeVisible();
  await expect(sandboxFrame.getByText("Transcluded MDX snippet from ./Part.mdx.")).toBeVisible();

  const counterBtn = sandboxFrame.getByRole("button", { name: "Clicks: 3" });
  await expect(counterBtn).toBeVisible();
  await counterBtn.click();
  await expect(sandboxFrame.getByRole("button", { name: "Clicks: 4" })).toBeVisible();

  // 3. Stepping back to Safe Mode restores the static sanitized preview.
  await page.getByRole("button", { name: "Safe Mode", exact: true }).click();
  await expect(page.getByText("This MDX file contains JSX components or imports.")).toBeVisible();
  await expect(page.getByRole("document", { name: "Markdown preview" })).toBeVisible();

  // 4. Settings › Languages & Frameworks › Markdown exposes MDX component execution.
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Markdown");
  await settings.getByRole("treeitem", { name: "Markdown", exact: true, level: 2 }).click();
  const mdxSelect = settings.getByRole("button", { name: "MDX component execution", exact: true });
  await expect(mdxSelect).toBeVisible();
  await expect(mdxSelect).toContainText("Ask before running");
  await mdxSelect.click();
  await page.getByRole("option", { name: "Disabled", exact: true }).click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toBeHidden();
});
