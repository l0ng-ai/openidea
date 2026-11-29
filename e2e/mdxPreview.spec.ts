import { readFileSync } from "node:fs";
import path from "node:path";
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

test("renders OpenIDEA docs/en/introduction.mdx with Run JSX and docs/plugins.mdx with ambient React hooks", async ({
  workbench: page,
}) => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const docsFiles: Record<string, string> = {
    "/dev/acme-api/docs/docs.json": readFileSync(path.join(repoRoot, "docs/docs.json"), "utf8"),
    "/dev/acme-api/docs/home.css": readFileSync(path.join(repoRoot, "docs/home.css"), "utf8"),
    "/dev/acme-api/docs/plugins.mdx": readFileSync(path.join(repoRoot, "docs/plugins.mdx"), "utf8"),
    "/dev/acme-api/docs/snippets/marketplace.jsx": readFileSync(
      path.join(repoRoot, "docs/snippets/marketplace.jsx"),
      "utf8",
    ),
    "/dev/acme-api/docs/snippets/plugin-catalog.jsx": readFileSync(
      path.join(repoRoot, "docs/snippets/plugin-catalog.jsx"),
      "utf8",
    ),
    "/dev/acme-api/docs/en/introduction.mdx": readFileSync(path.join(repoRoot, "docs/en/introduction.mdx"), "utf8"),
  };

  await page.evaluate(async (seed) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    for (const [k, v] of Object.entries(seed)) {
      docBackend().files.set(k, v);
    }
    await editorService().openFile("/dev/acme-api/docs/en/introduction.mdx");
  }, docsFiles);

  // 1. en/introduction.mdx shows the Run JSX button and runs <CardGroup> + <Note> in sandbox.
  await expect(page.getByRole("button", { name: "Run JSX", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Run JSX", exact: true }).click();
  const introFrame = page.frameLocator('iframe[title="MDX preview"]');
  await expect(introFrame.getByRole("heading", { name: "Where to go next" })).toBeVisible();
  await expect(introFrame.getByRole("link", { name: "Install" })).toBeVisible();

  // 2. docs/plugins.mdx imports /snippets/marketplace.jsx (which uses ambient useState/useEffect without imports)
  //    and auto-loads docs/home.css.
  await page.evaluate(async () => {
    const servicePath = "/src/workbench/contributions.ts";
    const { editorService } = await import(servicePath);
    await editorService().openFile("/dev/acme-api/docs/plugins.mdx");
  });

  await expect(page.getByRole("button", { name: "Run JSX", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Run JSX", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);

  const marketFrame = page.frameLocator('iframe[data-mdx-path="/dev/acme-api/docs/plugins.mdx"]');
  await expect(marketFrame.getByRole("heading", { name: "Make OpenIDEA yours." })).toBeVisible();
  const searchInput = marketFrame.getByRole("searchbox", { name: "Search plugins" });
  await expect(searchInput).toBeVisible();
  await searchInput.fill("Graphviz");
  await expect(marketFrame.getByRole("heading", { name: "Graphviz" })).toBeVisible();
});

test("renders Mermaid diagrams and docs-root <video> elements in both Safe Mode and sandboxed Run JSX mode", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);

    docBackend().files.set("/dev/acme-api/docs/docs.json", "{}");
    // Minimal ftyp box bytes encoded as a data URL in the in-memory workspace
    docBackend().files.set(
      "/dev/acme-api/docs/videos/agent-resources-lifecycle.mp4",
      "data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAGlzb21tcDQy",
    );
    docBackend().files.set(
      "/dev/acme-api/docs/en/guide/agent-resources.mdx",
      [
        "---",
        'title: "Agent resources and lifecycle"',
        "---",
        "",
        '<video controls className="w-full aspect-video rounded-xl" src="/videos/agent-resources-lifecycle.mp4" />',
        "",
        "## Architecture and data flow",
        "",
        "```mermaid",
        "flowchart LR",
        '  Host["OpenIDEA Host"] --> MCP["Built-in MCP Server"]',
        "```",
        "",
        "<Steps>",
        '  <Step title="Phase 1">',
        "    Host startup.",
        "  </Step>",
        "</Steps>",
      ].join("\n"),
    );

    await editorService().openFile("/dev/acme-api/docs/en/guide/agent-resources.mdx");
  });

  // 1. Safe Static Mode renders the Mermaid diagram as SVG and resolves the docs-root <video> to a blob: URL.
  const staticPreview = page.getByRole("document", { name: "Markdown preview" });
  await expect(staticPreview.locator('[data-mermaid-state="ok"] .mermaid-output svg')).toBeVisible();
  await expect(staticPreview.locator("video")).toHaveAttribute("src", /^blob:/);

  // 2. Clicking Run JSX renders both the Mermaid SVG and the <video> blob: URL inside the sandboxed frame.
  await page.getByRole("button", { name: "Run JSX", exact: true }).click();
  await expect(page.getByText("Running JSX in sandbox")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  const liveFrame = page.frameLocator('iframe[data-mdx-path="/dev/acme-api/docs/en/guide/agent-resources.mdx"]');
  await expect(liveFrame.getByRole("heading", { name: "Architecture and data flow" })).toBeVisible();
  await expect(liveFrame.locator('[data-mdx-mermaid="ok"] svg')).toBeVisible();
  await expect(liveFrame.locator("video")).toHaveAttribute("src", /^blob:/);
});
