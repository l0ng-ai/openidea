import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

const PATH = "/dev/acme-api/README.md";

async function openMarkdownDoc(page: Page, doc: string) {
  await openFromTree(page, "README.md");
  await page.evaluate(
    async ({ path, content }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const apiModule = "/src/editor/api.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      const { editorsFor } = await import(/* @vite-ignore */ apiModule);
      docBackend().files.set(path, content);
      const ed = editorsFor(path)[0];
      if (ed) {
        ed.view.dispatch({
          changes: { from: 0, to: ed.view.state.doc.length, insert: content },
          selection: { anchor: 0 },
        });
      }
    },
    { path: PATH, content: doc },
  );
}

async function readMarkdownDoc(page: Page): Promise<string> {
  return page.evaluate(async (path) => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor(path)[0]?.view.state.doc.toString() ?? "";
  }, PATH);
}

test("flowchart Phase 1 & Phase 2 visual editing in Live Preview and layout sync to Preview Only", async ({
  workbench: page,
}) => {
  const doc = [
    "# Architecture",
    "",
    "```mermaid",
    "flowchart LR",
    "  %% keep author note",
    "  API[API Gateway] --> Auth[Auth Service]",
    "  Auth --> DB[(Primary DB)]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const preview = page.locator("[data-mermaid-visual-editor]").first();
  await expect(preview.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await expect(preview).toHaveAttribute("data-edit-mode", "reading");
  await expect(preview.getByRole("toolbar", { name: "Diagram editor" })).toHaveCount(0);

  // Enter Inline Quick-Edit
  await preview.hover();
  await preview.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(preview).toHaveAttribute("data-edit-mode", "inline");

  const overlay = preview.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();
  const hitAuth = overlay.locator('[data-hit-node="Auth"]');
  await expect(hitAuth).toBeVisible();

  // Select Auth node -> change shape to Diamond, color to Blue, border to Dashed
  await hitAuth.click();
  const nodeInspector = preview.getByRole("region", { name: "Node properties" });
  await expect(nodeInspector).toBeVisible();
  await nodeInspector.getByRole("button", { name: "Diamond", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Auth{Auth Service}");

  await nodeInspector.getByRole("button", { name: "Blue", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("style Auth fill:#dbeafe,stroke:#2563eb,color:#1e3a8a");

  await nodeInspector.getByRole("button", { name: "Dashed", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("stroke-dasharray:5 5");

  // Double-click Auth node -> inline rename
  await overlay.locator('[data-hit-node="Auth"]').dblclick();
  const labelInput = preview.getByLabel("Diagram label");
  await expect(labelInput).toBeVisible();
  await labelInput.fill("Token Guard");
  await labelInput.press("Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("Auth{Token Guard}");
  await expect.poll(() => readMarkdownDoc(page)).toContain("%% keep author note");

  // Select edge 0 -> Thick + Both + Green + Label
  await overlay.locator('[data-hit-edge="0"]').click({ force: true });
  const edgeInspector = preview.getByRole("region", { name: "Edge properties" });
  await expect(edgeInspector).toBeVisible();
  await edgeInspector.getByRole("button", { name: "Thick", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("==>");
  await edgeInspector.getByRole("button", { name: "Both", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("<==>");
  await edgeInspector.getByRole("button", { name: "Green", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("linkStyle 0 stroke:#16a34a");

  // Phase 2: drag DB node to a custom position -> writes %% openidea-layout:
  const hitDB = overlay.locator('[data-hit-node="DB"]');
  const dbBox = await hitDB.boundingBox();
  expect(dbBox).not.toBeNull();
  const startX = dbBox!.x + dbBox!.width / 2;
  const startY = dbBox!.y + dbBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 48, startY + 36, { steps: 6 });
  await page.mouse.up();

  await expect.poll(() => readMarkdownDoc(page)).toContain("%% openidea-layout:");
  await expect(preview.getByText("Custom layout", { exact: true })).toBeVisible();

  // Switch to Preview Only and confirm the same custom layout offset is applied inside Preview Only SVG!
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const host = document.querySelector(".mermaid-drawing");
        const svg = host?.shadowRoot?.querySelector("svg");
        const node = svg?.querySelector('[data-openidea-node-id="DB"]');
        return Boolean(node?.getAttribute("data-openidea-offset"));
      }),
    )
    .toBe(true);

  // Return to Live Preview, Reset to Auto, and verify %% openidea-layout: is removed
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const preview2 = page.locator("[data-mermaid-visual-editor]").first();
  await expect(preview2.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await preview2.hover();
  await preview2.getByRole("button", { name: "Edit", exact: true }).click();
  await preview2.getByRole("button", { name: "Reset to Auto", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("%% openidea-layout:");
  await expect(preview2.getByText("Auto layout", { exact: true })).toBeVisible();
});

test("Expanded Focus Canvas provides shape palette, pan/zoom, and live source drawer with non-destructive errors", async ({
  workbench: page,
}) => {
  const doc = ["```mermaid", "flowchart TD", "  A[Start] --> B[End]", "```", ""].join("\n");
  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const preview = page.locator("[data-mermaid-visual-editor]").first();
  await expect(preview.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await preview.hover();
  await preview.getByRole("button", { name: "Expand diagram", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Mermaid visual editor" });
  await expect(dialog).toBeVisible();

  // Click Hexagon in the left shape palette -> adds a hexagon node
  const shapesRail = dialog.getByRole("region", { name: "Shapes" });
  await expect(shapesRail).toBeVisible();
  await shapesRail.getByRole("button", { name: "Hexagon", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("C{{New node}}");

  // Open live source drawer, introduce syntax error -> error banner shows while keeping last valid SVG
  await dialog.getByRole("button", { name: "Code", exact: true }).click();
  const sourceBox = dialog.getByLabel("Mermaid source");
  await expect(sourceBox).toBeVisible();
  const validSnapshot = await sourceBox.inputValue();
  await sourceBox.fill("flowchart TD\n  A -->");
  await expect(dialog.getByRole("alert")).toBeVisible({ timeout: 10_000 });
  await expect(dialog.locator("svg").first()).toBeVisible();

  // Restore valid syntax -> error clears
  await sourceBox.fill(validSnapshot);
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Close Expanded Focus Canvas
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("structured sequenceDiagram editing and graceful fallback for pie and mindmap diagrams", async ({
  workbench: page,
}) => {
  const doc = [
    "```mermaid",
    "sequenceDiagram",
    "  participant C as Client",
    "  participant S as Server",
    "  C->>S: Request",
    "  S-->>C: Response",
    "```",
    "",
    "```mermaid",
    "pie title Runtime",
    '  "Rust" : 65',
    '  "TS" : 35',
    "```",
    "",
    "```mermaid",
    "mindmap",
    "  root((Workspace))",
    "    Docs",
    "    Tests",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const previews = page.locator("[data-mermaid-visual-editor]");
  await expect(previews).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await expect(previews.nth(i).locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  }

  // 1. Sequence diagram: structured Elements strip, NO flowchart tools, reorder message & add item
  const seqPreview = previews.nth(0);
  await seqPreview.hover();
  await seqPreview.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(seqPreview.getByRole("button", { name: "Add node" })).toHaveCount(0);
  await seqPreview.getByRole("button", { name: "C → S: Request" }).click();
  await seqPreview.getByRole("button", { name: "Move down", exact: true }).click();
  await expect
    .poll(async () => {
      const text = await readMarkdownDoc(page);
      return text.indexOf("S-->>C: Response") < text.indexOf("C->>S: Request");
    })
    .toBe(true);
  await seqPreview.getByRole("button", { name: "Add item", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("C->>S: New message");

  // 2. Pie chart: graceful fallback with Labels strip, NO flowchart tools
  const piePreview = previews.nth(1);
  await piePreview.hover();
  await piePreview.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(piePreview.locator('[data-mermaid-fallback-badge="pie"]')).toBeVisible();
  await expect(piePreview.getByRole("button", { name: "Add node" })).toHaveCount(0);
  await piePreview.getByRole("button", { name: "Rust", exact: true }).click();
  const pieInput = piePreview.getByLabel("Edit label");
  await pieInput.fill("Rust Backend");
  await pieInput.press("Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('"Rust Backend" : 65');

  // 3. Mindmap: graceful fallback without flowchart tools or Labels strip, zoom still works
  const mindPreview = previews.nth(2);
  await mindPreview.hover();
  await mindPreview.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(mindPreview.locator('[data-mermaid-fallback-badge="other"]')).toBeVisible();
  await expect(mindPreview.locator("[data-mermaid-fallback-strip]")).toHaveCount(0);
  await expect(mindPreview.getByRole("button", { name: "Add node" })).toHaveCount(0);
  await mindPreview.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(mindPreview.getByRole("button", { name: "Reset zoom", exact: true })).toHaveText("115%");
});

test("starter templates work from toolbar Insert Diagram, empty mermaid block, Expanded Canvas, and all 14 render cleanly on Mermaid v12", async ({
  workbench: page,
}) => {
  await openMarkdownDoc(page, "# Templates\n\n```mermaid\n```\n");
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  // 1) Empty mermaid fence shows zero-state starter bar -> pick Sequence Diagram chip
  const emptyStarter = page.locator("[data-mermaid-empty-starter]");
  await expect(emptyStarter).toBeVisible();
  await emptyStarter.getByRole("button", { name: "Sequence Diagram", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("sequenceDiagram");
  const firstVisual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(firstVisual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await expect(firstVisual).toHaveAttribute("data-edit-mode", "inline");

  // 2) Expanded Focus Canvas Templates picker -> replace with Gantt Roadmap, then Undo restores sequenceDiagram
  await firstVisual.getByRole("button", { name: "Expand diagram", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Mermaid visual editor" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Templates", exact: true }).click();
  const expSearch = dialog.getByLabel("Filter diagram templates");
  await expSearch.fill("gantt");
  await expSearch.press("Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("title Release Plan");
  await expect(dialog.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });

  await dialog.focus();
  await page.keyboard.press("Meta+z");
  await expect.poll(() => readMarkdownDoc(page)).toContain("sequenceDiagram");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();

  // 3) Toolbar Insert Diagram searchable popover -> insert Subgraph Architecture
  await page.getByRole("heading", { name: "Templates" }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Insert Diagram", exact: true }).click();
  const tbSearch = page.getByLabel("Filter diagram templates");
  await tbSearch.fill("subgraph");
  await tbSearch.press("Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('subgraph edge ["Edge Tier"]');

  // 4) Every single one of the 14 curated templates renders cleanly via real Mermaid 12.1.0 with zero errors!
  const failures = await page.evaluate(async () => {
    const templatesModule = "/src/features/viewers/markdown/mermaidTemplates.ts";
    const mermaidModule = "/src/features/viewers/markdown/mermaid.ts";
    const { MERMAID_TEMPLATES } = await import(/* @vite-ignore */ templatesModule);
    const { renderMermaidSvg } = await import(/* @vite-ignore */ mermaidModule);
    const failed: string[] = [];
    for (const tpl of MERMAID_TEMPLATES) {
      const res = await renderMermaidSvg(tpl.source);
      if (!res || "error" in res || !res.svg.includes("<svg")) {
        failed.push(`${tpl.id}: ${res && "error" in res ? res.error : "empty"}`);
      }
    }
    return failed;
  });
  expect(failures).toEqual([]);
});
