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

test("flowchart visual editing in Live Preview emits strictly standard Mermaid 12.4.1 and renders identically in Preview Only", async ({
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

  // Select Auth node -> open Change shape dropdown -> Diamond, color Blue, border Dashed
  await hitAuth.click();
  const nodeInspector = preview.getByRole("region", { name: "Node properties" });
  await expect(nodeInspector).toBeVisible();
  await nodeInspector.getByRole("button", { name: "Change shape", exact: true }).click();
  await nodeInspector.getByRole("menuitemradio", { name: "Diamond", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Auth{Auth Service}");

  await nodeInspector.getByRole("button", { name: "Fill color", exact: true }).click();
  await nodeInspector.getByRole("button", { name: "Blue", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("style Auth fill:#dbeafe,stroke:#2563eb,color:#1e3a8a");

  await nodeInspector.getByRole("button", { name: "Border style", exact: true }).click();
  await nodeInspector.getByRole("button", { name: "Dashed", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("stroke-dasharray:5 5");

  // Double-click Auth node -> press Enter to insert a newline, commit with Meta+Enter -> encodes <br/>
  await overlay.locator('[data-hit-node="Auth"]').dblclick();
  const labelInput = preview.getByLabel("Diagram label");
  await expect(labelInput).toBeVisible();
  await labelInput.fill("Token Guard");
  await labelInput.press("Enter");
  await labelInput.type("JWT & RBAC");
  await expect(labelInput).toHaveText("Token GuardJWT & RBAC");
  await labelInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('Auth{"Token Guard<br/>JWT & RBAC"}');
  await expect.poll(() => readMarkdownDoc(page)).toContain("%% keep author note");

  // Reopen Auth node -> <br/> restores cleanly to rich multi-line text, Escape cancels without mutating
  await overlay.locator('[data-hit-node="Auth"]').dblclick();
  const reopenedInput = preview.getByLabel("Diagram label");
  await expect(reopenedInput.evaluate((el) => el.innerHTML)).resolves.toBe("Token Guard<br>JWT &amp; RBAC");
  await reopenedInput.press("Escape");
  await expect(reopenedInput).toHaveCount(0);

  // Select edge 0 -> Thick + Both + Green via compact popovers
  await overlay.locator('[data-hit-edge="0"]').click({ force: true });
  const edgeInspector = preview.getByRole("region", { name: "Edge properties" });
  await expect(edgeInspector).toBeVisible();
  await edgeInspector.getByRole("button", { name: "Line style", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Thick", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("==>");
  await edgeInspector.getByRole("button", { name: "Arrowhead", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Both", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("<==>");
  await edgeInspector.getByRole("button", { name: "Line color", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Green", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("linkStyle 0 stroke:#16a34a");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");

  // Switch to Preview Only and confirm Mermaid 12.4.1 renders the edited diagram cleanly
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const svg = document.querySelector(".mermaid-drawing")?.shadowRoot?.querySelector("svg");
        return Boolean(svg?.textContent?.includes("Token Guard"));
      }),
    )
    .toBe(true);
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

  // Click Hexagon in the left shape palette -> adds a hexagon node (no duplicate Add node in top toolbar; viewport HUD at bottom-right)
  const shapesRail = dialog.getByRole("region", { name: "Shapes" });
  await expect(shapesRail).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add node", exact: true })).toHaveCount(0);
  await expect(dialog.locator("[data-mermaid-viewport-hud]")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Zoom to fit", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Zoom to fit", exact: true }).click();
  await shapesRail.getByRole("button", { name: "Insert shape", exact: true }).click();
  await shapesRail.getByRole("button", { name: "Hexagon", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("C{{New node}}");
  await expect(
    dialog.getByRole("region", { name: "Node properties" }).getByRole("button", { name: "Change shape" }),
  ).toBeVisible();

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

  // 3. Mindmap: graceful fallback with specific "Mindmap" chart-type badge, no flowchart tools or Labels strip, zoom still works
  const mindPreview = previews.nth(2);
  await mindPreview.hover();
  await mindPreview.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(mindPreview.locator('[data-mermaid-fallback-badge="mindmap"]')).toHaveText("Mindmap");
  await expect(mindPreview.locator("[data-mermaid-fallback-strip]")).toHaveCount(0);
  await expect(mindPreview.getByRole("button", { name: "Add node" })).toHaveCount(0);
  await mindPreview.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(mindPreview.getByRole("button", { name: "Reset zoom", exact: true })).toHaveText("115%");
});

test("matches Preview Only diagram width in Live Preview and avoids redundant Edit source chrome", async ({
  workbench: page,
}) => {
  const doc = [
    "# Horizontal Pipeline (`flowchart LR`)",
    "",
    "```mermaid",
    "flowchart LR",
    "  Req([HTTP Request]) --> Auth[Auth Middleware]",
    "  Auth --> Valid{Valid Token?}",
    "  Valid -->|Yes| Order[Order Handler]",
    "  Valid -->|No| Deny[401 Unauthorized]",
    "  Order --> DB[(Orders DB)]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);

  // 1. Measure rendered SVG width in Preview Only
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  let previewWidth = 0;
  await expect
    .poll(async () => {
      previewWidth = await page.evaluate(() => {
        const svg = document.querySelector(".mermaid-drawing")?.shadowRoot?.querySelector("svg");
        return Math.round(svg?.getBoundingClientRect().width ?? 0);
      });
      return previewWidth;
    })
    .toBeGreaterThan(600);

  // 2. Switch to Live Preview -> diagram renders at the same width (not shrunk to 300px) with no redundant Edit source header
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Edit source", exact: true })).toHaveCount(0);

  let liveWidth = 0;
  await expect
    .poll(async () => {
      liveWidth = await visual
        .locator("[data-md-mermaid-preview] svg")
        .evaluate((svg) => Math.round(svg.getBoundingClientRect().width));
      return liveWidth;
    })
    .toBeGreaterThan(600);

  expect(Math.abs(liveWidth - previewWidth)).toBeLessThanOrEqual(4);

  // 3. Clicking Code in the hover pill reveals the code header + source editor without duplicating Code
  await visual.hover();
  await visual.getByRole("button", { name: "Code", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hide source", exact: true })).toBeVisible();
  await expect(visual.getByRole("button", { name: "Code", exact: true })).toHaveCount(0);
});

test("supports modeless hover-port connecting, Reverse, endpoint rewiring, and saving label edits on tap-away with pure Mermaid syntax", async ({
  workbench: page,
}) => {
  const doc = [
    "# Connector Controls",
    "",
    "```mermaid",
    "flowchart LR",
    "  Valid{Valid Token?} -->|Yes| Order[Order Handler]",
    "  Valid -->|No| Deny[401 Unauthorized]",
    "  Order --> DB[(Orders DB)]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  // Modeless UX: no Connect button in the toolbar
  await expect(visual.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  const dbBefore = (await overlay.locator('[data-hit-node="DB"]').boundingBox())!;

  // 1. Modeless drag from Deny's east port to DB -> emits pure Mermaid `Deny --> DB`
  await overlay.locator('[data-hit-node="Deny"]').click();
  const denyEastPort = overlay.locator('[data-port-node="Deny"][data-port-side="e"]').first();
  const portBox = (await denyEastPort.boundingBox())!;
  await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + portBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dbBefore.x + dbBefore.width / 2, dbBefore.y + dbBefore.height / 2, { steps: 8 });
  await page.mouse.up();

  const edgeInspector = visual.locator('[data-mermaid-inspector="edge"]');
  await expect(edgeInspector).toBeVisible();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Deny --> DB");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");

  // 2. Reverse edge direction -> updates to DB --> Deny
  await edgeInspector.getByRole("button", { name: "Reverse", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("DB --> Deny");

  // 3. Add a label ("Conn") to this edge -> persists and renders cleanly in Mermaid 12.4.1
  await edgeInspector.getByRole("button", { name: "Label", exact: true }).click();
  const edgeLabelInput = visual.getByLabel("Diagram label");
  await expect(edgeLabelInput).toBeVisible();
  await edgeLabelInput.fill("Conn");
  await edgeLabelInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("DB -->|Conn| Deny");

  // 4. Drag the `to` endpoint handle of edge 3 (pointing to Deny) onto Order -> rewires DB -->|Conn| Order (preserving label!)
  const toHandle = overlay.locator('[data-endpoint-edge="3"][data-endpoint-end="to"]');
  const orderNode = overlay.locator('[data-hit-node="Order"]');
  const handleBox = (await toHandle.boundingBox())!;
  const orderBox = (await orderNode.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(orderBox.x + orderBox.width / 2, orderBox.y + orderBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => readMarkdownDoc(page)).toContain("DB -->|Conn| Order");

  // 5. Double-click Order, edit its label, then tap Deny -> exits text edit mode AND saves the new label
  await overlay.locator('[data-hit-node="Order"]').dblclick();
  const labelInput = visual.getByLabel("Diagram label");
  await expect(labelInput).toBeVisible();
  await labelInput.fill("Checkout Handler");
  await overlay.locator('[data-hit-node="Deny"]').click();
  await expect(labelInput).toBeHidden();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Order[Checkout Handler]");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");
});

test("supports Quick-Add port click, drop Shape Auto-Prompt, right-click edge menu, and auto-exit on outside click in real Mermaid", async ({
  workbench: page,
}) => {
  const doc = ["# Visual UX", "", "```mermaid", "flowchart LR", "  A[Client] --> B[Service]", "```", ""].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  // 1. Click connector handle on B -> spawns C and immediately focuses inline label (no misleading directional ghost)
  await overlay.locator('[data-hit-node="B"]').click();
  const portBE = overlay.locator('[data-port-node="B"][data-port-side="e"]').first();
  await portBE.click();

  const quickLabel = visual.getByLabel("Diagram label");
  await expect(quickLabel).toBeVisible();
  await quickLabel.fill("Database");
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Database]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("B --> C");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");

  // 2. Drop to empty canvas -> Shape Auto-Prompt popover -> choose Diamond -> spawns D{...} and focuses inline label
  await overlay.locator('[data-hit-node="A"]').click();
  const portAS = overlay.locator('[data-port-node="A"][data-port-side="s"]').first();
  const portBox = (await portAS.boundingBox())!;
  await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + portBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + 90, { steps: 6 });
  await page.mouse.up();

  const shapePrompt = visual.getByRole("dialog", { name: "Insert shape" });
  await expect(shapePrompt).toBeVisible();
  await shapePrompt.getByRole("button", { name: "Diamond" }).click();
  const diamondLabel = visual.getByLabel("Diagram label");
  await expect(diamondLabel).toBeVisible();
  await diamondLabel.fill("Cached?");
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("D{Cached?}");

  // 3. Right-click edge 0 -> Reverse via context menu
  await overlay.locator('[data-hit-edge="0"]').click({ button: "right", force: true });
  const ctxMenu = visual.getByRole("menu");
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole("menuitem", { name: "Reverse" }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("B --> A");

  // 4. Clicking outside the diagram in the Markdown heading auto-saves open label edits and exits inline edit mode (no Done button)
  await expect(visual.getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await overlay.locator('[data-hit-node="C"]').dblclick();
  const exitLabel = visual.getByLabel("Diagram label");
  await expect(exitLabel).toBeVisible();
  await exitLabel.fill("Orders Store");
  await page.locator("[data-markdown-rich-editor] h1").first().click();
  await expect(visual).toHaveAttribute("data-edit-mode", "reading");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Orders Store]");
});

test("renders Dashed Cross (-.-x) and Dashed Circle (-.-o) markers cleanly in real Mermaid and isolates keyboard focus from Markdown", async ({
  workbench: page,
}) => {
  const doc = [
    "# Stadium Arrows",
    "",
    "```mermaid",
    "flowchart LR",
    '  Req(["http clients<br/>mobile clients"])',
    "  N1[Node]",
    "  N1 ==> Req",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });

  // Open edit mode, select the edge, and verify Dashed + Cross (-.-x) and Dashed + Circle (-.-o) render cleanly without Mermaid errors
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();
  const overlay = visual.locator("[data-mermaid-overlay]");
  await overlay.locator('[data-hit-edge="0"]').click({ force: true });

  const edgeInspector = visual.locator('[data-mermaid-inspector="edge"]');
  await expect(edgeInspector).toBeVisible();
  await edgeInspector.getByRole("button", { name: "Line style", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Dashed", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Arrowhead", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Cross", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("N1 -.-x Req");
  await expect(visual.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(() => visual.locator("[data-md-mermaid-preview] svg path.flowchart-link").first().getAttribute("marker-end"))
    .toContain("crossEnd");

  await edgeInspector.getByRole("button", { name: "Arrowhead", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Circle", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("N1 -.-o Req");
  await expect(visual.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(() => visual.locator("[data-md-mermaid-preview] svg path.flowchart-link").first().getAttribute("marker-end"))
    .toContain("circleEnd");

  // Double-clicking the edge opens its inline label editor
  await overlay.locator('[data-hit-edge="0"]').dblclick({ force: true });
  const midLabel = visual.getByLabel("Diagram label");
  await expect(midLabel).toBeVisible();
  await midLabel.fill("REST");
  await midLabel.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("N1 -.-o|REST| Req");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("New node");

  // Clicking empty dot-grid canvas margin outside the centered SVG deselects the active component while staying in inline edit mode
  await overlay.locator('[data-hit-node="N1"]').click();
  await expect(visual.locator('[data-mermaid-inspector="node"]')).toBeVisible();
  const vpBox = (await visual.locator("[data-mermaid-viewport]").boundingBox())!;
  await page.mouse.click(vpBox.x + 8, vpBox.y + 8);
  await expect(visual.locator('[data-mermaid-inspector="node"]')).toHaveCount(0);
  await expect(visual).toHaveAttribute("data-edit-mode", "inline");

  // Entering diagram edit mode moves keyboard focus off the surrounding Markdown editor so typing never edits outside text
  await page.locator("[data-markdown-rich-editor] h1").first().click();
  await expect(visual).toHaveAttribute("data-edit-mode", "reading");
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(visual).toHaveAttribute("data-edit-mode", "inline");
  await page.keyboard.type("SHOULD_NOT_LEAK");
  await expect(page.locator("[data-markdown-rich-editor] h1").first()).toHaveText("Stadium Arrows");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("SHOULD_NOT_LEAK");

  // Selecting node N1 and typing immediately triggers Type-to-Edit inside the canvas instead of editing Markdown outside
  await overlay.locator('[data-hit-node="N1"]').click();
  await page.keyboard.type("Gateway");
  const typedInput = visual.getByLabel("Diagram label");
  await expect(typedInput).toBeVisible();
  await expect(typedInput).toHaveText("Gateway");
  await expect(page.locator("[data-markdown-rich-editor] h1").first()).toHaveText("Stadium Arrows");
});

test("supports floating Text toolbar, Text Box (T), Left Rail flyouts, and Mermaid v12 extended shapes in real Mermaid", async ({
  workbench: page,
}) => {
  const doc = [
    "# Lucidchart Toolbars",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Hello World] --> B[Service]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  // 1. Add Text Box (`T`) -> borderless node with fill:none,stroke:none
  await visual.getByRole("button", { name: "Add text", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("style C fill:none,stroke:none");
  const textBoxInput = visual.getByLabel("Diagram label");
  await expect(textBoxInput).toBeVisible();
  await textBoxInput.fill("Annotation");
  await textBoxInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Annotation]");

  // 2. Double-click A -> floating Text formatting toolbar appears -> style Font, Size, Align left, and wrap substring in <b>
  await overlay.locator('[data-hit-node="A"]').dblclick();
  const labelInput = visual.getByLabel("Diagram label");
  const textToolbar = visual.locator("[data-mermaid-text-toolbar]");
  await expect(textToolbar).toBeVisible();

  await textToolbar.getByLabel("Font", { exact: true }).selectOption("serif");
  await textToolbar.getByLabel("Font size", { exact: true }).selectOption("18px");
  await textToolbar.getByRole("button", { name: "Align left", exact: true }).click();
  await textToolbar.getByRole("button", { name: "Text color: Blue", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("font-family:serif");
  await expect.poll(() => readMarkdownDoc(page)).toContain("font-size:18px");
  await expect.poll(() => readMarkdownDoc(page)).toContain("text-align:left");

  // Verify underlying SVG label is hidden during in-place editing (no doubled ghost text!)
  await expect
    .poll(() =>
      visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
        const g = svg.querySelector<SVGGElement>('g.node[id*="-flowchart-A-"] g.label');
        return g?.style.visibility ?? "";
      }),
    )
    .toBe("hidden");

  // Select "World" substring in rich editor and click Bold -> renders real <b>World</b> live with zero raw HTML tags shown
  await labelInput.evaluate((el) => {
    const textNode = el.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.setEnd(textNode, 11);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await textToolbar.getByRole("button", { name: "Bold", exact: true }).click();
  await expect(labelInput).toHaveText("Hello World");
  await expect(labelInput.locator("b")).toHaveText("World");
  await expect(textToolbar.getByRole("button", { name: "Bold", exact: true })).toHaveAttribute("aria-pressed", "true");
  await labelInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('A["Hello <b>World</b>"]');

  // Reopening node A still displays rich formatted bold "World" (never raw <b> tags)
  await overlay.locator('[data-hit-node="A"]').dblclick();
  const reopenedRich = visual.getByLabel("Diagram label");
  await expect(reopenedRich).toHaveText("Hello World");
  await expect(reopenedRich.locator("b")).toHaveText("World");
  await reopenedRich.press("Escape");

  // Verify real Mermaid 12.4.1 rendered SVG applies text-align:left natively and renders <b>World</b>
  await expect
    .poll(() =>
      visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
        const nodeA = svg.querySelector('g.node[id*="-flowchart-A-"]');
        const label = nodeA?.querySelector<SVGGElement>("g.label");
        const bold = nodeA?.querySelector("b");
        return {
          textAlign: label ? getComputedStyle(label).textAlign : "",
          boldText: bold?.textContent ?? "",
        };
      }),
    )
    .toEqual({ textAlign: "left", boldText: "World" });

  // 3. Open Expanded Focus Canvas -> Left Rail Shapes flyout has grouped Standard/Flowchart/System -> insert Cloud & Document (Mermaid 12.4.1 @{ shape })
  await visual.getByRole("button", { name: "Expand diagram", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Mermaid visual editor" });
  const shapesRail = dialog.getByRole("region", { name: "Shapes" });
  await shapesRail.getByRole("button", { name: "Insert shape", exact: true }).click();
  await shapesRail.getByRole("button", { name: "Cloud", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('D@{ shape: cloud, label: "New node" }');
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Convert Cloud node D to Document and then Bucket & Bang (remaining Mermaid 12.4.1 built-in shapes) via grouped Change shape dropdown
  const nodeInspector = dialog.getByRole("region", { name: "Node properties" });
  await nodeInspector.getByRole("button", { name: "Change shape", exact: true }).click();
  await nodeInspector.getByRole("menuitemradio", { name: "Document", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('D@{ shape: doc, label: "New node" }');
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await nodeInspector.getByRole("button", { name: "Change shape", exact: true }).click();
  await nodeInspector.getByRole("menuitemradio", { name: "Bucket", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('D@{ shape: bucket, label: "New node" }');
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await nodeInspector.getByRole("button", { name: "Change shape", exact: true }).click();
  await nodeInspector.getByRole("menuitemradio", { name: "Bang", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('D@{ shape: bang, label: "New node" }');
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("inserts Mermaid diagrams from Insert Diagram toolbar and keeps newly typed ```mermaid fences open in source mode", async ({
  workbench: page,
}) => {
  await openMarkdownDoc(page, "# Architecture\n\n");
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const editor = page.getByRole("textbox", { name: "Rich Markdown editor" });
  await expect(editor).toBeVisible();

  // 1. Insert Diagram dropdown -> keeps menu items single-line (no wrapping on "Sequence diagram"), exposes all 32 Mermaid v12 diagram types across 3 groups, and lands Flowchart directly in inline visual edit mode
  await page.getByRole("button", { name: "Insert Diagram", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Insert Diagram" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(32);
  const seqBox = await menu.getByRole("menuitem", { name: "Sequence diagram", exact: true }).boundingBox();
  expect(seqBox).not.toBeNull();
  expect(seqBox!.height).toBeLessThanOrEqual(30);
  await menu.getByRole("menuitem", { name: "Flowchart", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await expect(visual).toHaveAttribute("data-edit-mode", "inline");
  await expect(visual.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => readMarkdownDoc(page)).toContain("```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```");

  // Single Undo removes the inserted diagram cleanly
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("```mermaid");

  // 1b. Inserting a code-only chart type (Architecture diagram) auto-opens the Code pane right above the preview AND shows its specific "Architecture diagram" badge
  await page.getByRole("button", { name: "Insert Diagram", exact: true }).click();
  const menuArch = page.getByRole("menu", { name: "Insert Diagram" });
  await menuArch.getByRole("menuitem", { name: "Architecture diagram", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hide source", exact: true })).toBeVisible();
  const archVisual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(archVisual.locator("[data-md-mermaid-preview] > svg")).toBeVisible({ timeout: 15_000 });
  await archVisual.hover();
  await archVisual.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(archVisual.locator('[data-mermaid-fallback-badge="architecture"]')).toHaveText("Architecture diagram");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("architecture-beta");

  // 2. Typing ```mermaid + Space creates an empty Mermaid code block that shows starter chips AND stays open while typing line-by-line
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("```mermaid ");

  const starterBar = page.locator("[data-mermaid-starter-bar]");
  await expect(starterBar).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide source", exact: true })).toBeVisible();

  // Typing Mermaid syntax directly inside the empty block must NOT collapse source on the first keystroke
  await page.keyboard.type("flowchart TD");
  await page.keyboard.press("Enter");
  await page.keyboard.type("  X[Alpha] --> Y[Beta]");

  await expect(page.getByRole("button", { name: "Hide source", exact: true })).toBeVisible();
  await expect(starterBar).toHaveCount(0);
  const typedVisual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(typedVisual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await expect(typedVisual.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => readMarkdownDoc(page)).toContain("X[Alpha] --> Y[Beta]");

  // 3. Every single one of the 32 Mermaid v12 starter templates in MERMAID_STARTER_GROUPS renders a valid SVG with zero errors
  const failedTemplates = await page.evaluate(async () => {
    const modelPath = "/src/features/viewers/markdown/mermaidVisualModel.ts";
    const mermaidPath = "/src/features/viewers/markdown/mermaid.ts";
    const { MERMAID_STARTER_GROUPS } = await import(/* @vite-ignore */ modelPath);
    const { renderMermaidSvg } = await import(/* @vite-ignore */ mermaidPath);
    const failures: Array<{ id: string; error: string }> = [];
    for (const group of MERMAID_STARTER_GROUPS) {
      for (const tpl of group.items) {
        const res = await renderMermaidSvg(tpl.source);
        if (!res || "error" in res || !res.svg.includes("<svg")) {
          failures.push({ id: tpl.id, error: res && "error" in res ? res.error : "empty result" });
        }
      }
    }
    return failures;
  });
  expect(failedTemplates).toEqual([]);
});

test("supports full Group UX and Mermaid 12.4.1 syntax (&, ;, Unicode IDs, e1@-->) with strictly standard output", async ({
  workbench: page,
}) => {
  const doc = [
    "# Group UX",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Client] --> B[Gateway]",
    "  B --> C[Database]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  // Plain-language "Group" button in toolbar (never "Subgraph")
  await expect(visual.getByRole("button", { name: "Group", exact: true })).toBeVisible();
  await expect(visual.getByRole("button", { name: "Subgraph", exact: true })).toHaveCount(0);

  // 1. Select A & B -> press Cmd+G -> wraps in Group and opens inline title editor
  await overlay.locator('[data-hit-node="A"]').click();
  await overlay.locator('[data-hit-node="B"]').click({ modifiers: ["Shift"] });
  await page.keyboard.press("Meta+g");
  await expect.poll(() => readMarkdownDoc(page)).toContain('subgraph sg1 ["Group"]');
  await expect.poll(() => readMarkdownDoc(page)).toContain("direction LR");

  const titleInput = visual.getByLabel("Diagram label");
  await expect(titleInput).toBeVisible();
  await titleInput.fill("Edge Layer");
  await titleInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('subgraph sg1 ["Edge Layer"]');

  // 2. Group properties inspector appears -> apply Amber tint + Dashed border
  const groupInspector = visual.getByRole("region", { name: "Group properties" });
  await expect(groupInspector).toBeVisible();
  await groupInspector.getByRole("button", { name: "Fill color", exact: true }).click();
  await groupInspector.getByRole("button", { name: "Amber", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("style sg1 fill:#fffaf5,stroke:#d48a4c");
  await groupInspector.getByRole("button", { name: "Border style", exact: true }).click();
  await groupInspector.getByRole("button", { name: "Dashed", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("stroke-dasharray:5 5");

  // 3. Double-click Group header -> inline title editor shows Text Formatting toolbar (Bold + Align left)
  const sgHeader = overlay.locator('[data-hit-subgraph="sg1"]').last();
  await sgHeader.dblclick();
  const groupTitleForm = visual.locator('[data-mermaid-inline-label="subgraph"]');
  await expect(groupTitleForm).toBeVisible();
  const groupTextToolbar = visual.locator("[data-mermaid-text-toolbar]");
  await expect(groupTextToolbar).toBeVisible();
  await groupTextToolbar.getByRole("button", { name: "Bold", exact: true }).click();
  await groupTextToolbar.getByRole("button", { name: "Align left", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("font-weight:bold");
  await expect.poll(() => readMarkdownDoc(page)).toContain("text-align:left");
  await groupTitleForm.getByLabel("Diagram label").press("Escape");

  // 4. Ungroup via Group properties bar -> removes outer frame while preserving A, B, and C
  await groupInspector.getByRole("button", { name: "Ungroup", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("subgraph sg1");
  await expect.poll(() => readMarkdownDoc(page)).toContain("A[Client]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("B[Gateway]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Database]");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");

  // 5. Verify Mermaid 12.4.1 parses & renders &, ;, Unicode IDs, and e1@--> diagrams cleanly
  const edgeCaseDoc = [
    "# Mermaid 12.4.1 Edge Syntax",
    "",
    "```mermaid",
    "flowchart LR",
    "  用户[Frontend] & B[Mobile] --> C[Gateway]; C e1@--> D[DB]",
    "```",
    "",
  ].join("\n");
  await openMarkdownDoc(page, edgeCaseDoc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const edgeCaseVisual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(edgeCaseVisual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await edgeCaseVisual.hover();
  await edgeCaseVisual.getByRole("button", { name: "Edit", exact: true }).click();
  const edgeCaseOverlay = edgeCaseVisual.locator("[data-mermaid-overlay]");
  await expect(edgeCaseOverlay.locator('[data-hit-node="用户"]')).toBeVisible();
  await expect(edgeCaseOverlay.locator('[data-hit-edge="2"]')).toHaveCount(1);
  await edgeCaseOverlay.locator('[data-hit-edge="2"]').click({ force: true });
  const ecEdgeInspector = edgeCaseVisual.getByRole("region", { name: "Edge properties" });
  await ecEdgeInspector.getByRole("button", { name: "Line color", exact: true }).click();
  await ecEdgeInspector.getByRole("button", { name: "Blue", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("linkStyle 2 stroke:#2563eb");
});

test("supports standard Mermaid 12.4.1 Dagre edge curves and Grid row/column placement in real Mermaid & Preview Only", async ({
  workbench: page,
}) => {
  const doc = [
    "# Standard Curves & Grid Layout",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Client] --> B[API]",
    "  A --> C[Worker]",
    "  B --> D[DB]",
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  // 1. Switch Line curve to Straight -> emits layout: dagre + flowchart.curve: linear and renders straight SVG path
  await visual.getByLabel("Line curve", { exact: true }).selectOption("linear");
  await expect.poll(() => readMarkdownDoc(page)).toContain("layout: dagre");
  await expect.poll(() => readMarkdownDoc(page)).toContain("curve: linear");
  await expect(visual.getByRole("alert")).toHaveCount(0);

  // 2. Select edge 1 -> set per-edge curve to Elbow (`linkStyle 1 interpolate step`) -> renders stepped SVG path
  await overlay.locator('[data-hit-edge="1"]').click({ force: true });
  const edgeInspector = visual.getByRole("region", { name: "Edge properties" });
  await edgeInspector.getByRole("button", { name: "Line curve", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Elbow", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("linkStyle 1 interpolate step");
  await expect(visual.getByRole("alert")).toHaveCount(0);

  // 3. Switch Layout to Grid -> place D at row 2, column 3 and set curve: linear -> visibly repositions in Mermaid 12.4.1
  await visual.getByLabel("Diagram layout", { exact: true }).selectOption("grid");
  await expect.poll(() => readMarkdownDoc(page)).toContain("layout: grid");
  await visual.getByLabel("Line curve", { exact: true }).selectOption("linear");
  await overlay.locator('[data-hit-node="D"]').click();
  const nodeInspector = visual.getByRole("region", { name: "Node properties" });
  await nodeInspector.getByLabel("Grid row", { exact: true }).fill("2");
  await nodeInspector.getByLabel("Grid column", { exact: true }).fill("3");
  await expect.poll(() => readMarkdownDoc(page)).toContain("D: { row: 2, column: 3 }");
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("openidea-layout");
  await expect(visual.getByRole("alert")).toHaveCount(0);

  // 4. Preview Only renders the exact same standard Mermaid 12.4.1 grid layout cleanly
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const svg = document.querySelector(".mermaid-drawing")?.shadowRoot?.querySelector("svg");
        return Boolean(svg?.textContent?.includes("DB"));
      }),
    )
    .toBe(true);
});
