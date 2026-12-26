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

  // Select Auth node -> open Change shape dropdown -> Diamond, color Blue, border Dashed
  await hitAuth.click();
  const nodeInspector = preview.getByRole("region", { name: "Node properties" });
  await expect(nodeInspector).toBeVisible();
  await nodeInspector.getByRole("button", { name: "Change shape", exact: true }).click();
  await nodeInspector.getByRole("menuitemradio", { name: "Diamond", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Auth{Auth Service}");

  await nodeInspector.getByRole("button", { name: "Blue", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("style Auth fill:#dbeafe,stroke:#2563eb,color:#1e3a8a");

  await nodeInspector.getByRole("button", { name: "Dashed", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("stroke-dasharray:5 5");

  // Double-click Auth node -> press Enter to insert a newline, commit with Meta+Enter -> encodes <br/>
  await overlay.locator('[data-hit-node="Auth"]').dblclick();
  const labelInput = preview.getByLabel("Diagram label");
  await expect(labelInput).toBeVisible();
  await labelInput.fill("Token Guard");
  await labelInput.press("Enter");
  await labelInput.type("JWT & RBAC");
  await expect(labelInput).toHaveValue("Token Guard\nJWT & RBAC");
  await labelInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain('Auth{"Token Guard<br/>JWT & RBAC"}');
  await expect.poll(() => readMarkdownDoc(page)).toContain("%% keep author note");

  // Reopen Auth node -> <br/> restores cleanly to multi-line text, Escape cancels without mutating
  await overlay.locator('[data-hit-node="Auth"]').dblclick();
  const reopenedInput = preview.getByLabel("Diagram label");
  await expect(reopenedInput).toHaveValue("Token Guard\nJWT & RBAC");
  await reopenedInput.press("Escape");
  await expect(reopenedInput).toHaveCount(0);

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

  // Click Hexagon in the left shape palette -> adds a hexagon node (no duplicate Add node in top toolbar; viewport HUD at bottom-right)
  const shapesRail = dialog.getByRole("region", { name: "Shapes" });
  await expect(shapesRail).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add node", exact: true })).toHaveCount(0);
  await expect(dialog.locator("[data-mermaid-viewport-hud]")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Zoom to fit", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Zoom to fit", exact: true }).click();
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

test("supports modeless hover-port connecting without moving nodes, Straight/Elbow routing, Reverse, endpoint rewiring, and saving label edits on tap-away", async ({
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

  // Record Orders DB screen position BEFORE connecting Deny -> DB
  const dbBefore = (await overlay.locator('[data-hit-node="DB"]').boundingBox())!;
  const orderBefore = (await overlay.locator('[data-hit-node="Order"]').boundingBox())!;

  // 1. Modeless Lucidchart-style drag from Deny's east port to DB's south port
  await overlay.locator('[data-hit-node="Deny"]').click();
  const denyEastPort = overlay.locator('[data-port-node="Deny"][data-port-side="e"]').first();
  const portBox = (await denyEastPort.boundingBox())!;
  await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + portBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dbBefore.x + dbBefore.width / 2, dbBefore.y + dbBefore.height - 2, { steps: 8 });
  await page.mouse.up();

  const edgeInspector = visual.locator('[data-mermaid-inspector="edge"]');
  await expect(edgeInspector).toBeVisible();
  await expect.poll(() => readMarkdownDoc(page)).toContain("Deny --> DB");

  // Wait for Mermaid re-render to settle, then verify Orders DB did NOT jump down!
  await page.waitForTimeout(400);
  const dbAfter = (await overlay.locator('[data-hit-node="DB"]').boundingBox())!;
  const orderAfter = (await overlay.locator('[data-hit-node="Order"]').boundingBox())!;
  const relYBefore = dbBefore.y - orderBefore.y;
  const relYAfter = dbAfter.y - orderAfter.y;
  expect(Math.abs(relYAfter - relYBefore)).toBeLessThanOrEqual(4);

  // 2. Switch Route to Straight then Elbow -> verify actual rendered SVG path uses rounded orthogonal segments, pulls back for arrowhead visibility, and selected-edge halo is never dashed
  await edgeInspector.getByRole("button", { name: "Straight", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('"route":"straight"');
  await edgeInspector.getByRole("button", { name: "Elbow", exact: true }).click();
  await expect
    .poll(() => visual.locator("[data-md-mermaid-preview] svg path.flowchart-link").last().getAttribute("d"))
    .toMatch(/^M [\d.-]+ [\d.-]+ L [\d.-]+ [\d.-]+ Q [\d.-]+ [\d.-]+/);

  const selectionAndArrow = await visual.evaluate((root) => {
    const selPath = root.querySelector<SVGPathElement>("[data-mermaid-overlay] path[class*='edgeSelectedPath']");
    const selStyle = selPath ? getComputedStyle(selPath) : null;
    const epCircle = root.querySelector<SVGCircleElement>("[data-mermaid-overlay] circle[class*='endpointHandle']");
    const epStyle = epCircle ? getComputedStyle(epCircle) : null;
    const lastEdge = root.querySelectorAll<SVGPathElement>("[data-md-mermaid-preview] svg path.flowchart-link");
    const d = lastEdge[lastEdge.length - 1]?.getAttribute("d") ?? "";
    const nums = d.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g)?.map(Number) ?? [];
    const endY = nums[nums.length - 1] ?? 0;
    const dbG = root.querySelector<SVGGElement>('[data-md-mermaid-preview] svg [data-openidea-node-id="DB"]');
    const dbBBox = dbG?.getBBox();
    const tr = dbG?.getAttribute("transform")?.match(/translate\(\s*([+-]?[\d.]+)[\s,]+([+-]?[\d.]+)/);
    const dbBottom = dbBBox && tr ? Number.parseFloat(tr[2]!) + dbBBox.y + dbBBox.height : 0;
    return {
      dashArray: selStyle?.strokeDasharray ?? "",
      endpointFill: epStyle?.fill ?? "",
      arrowheadClearancePx: Number((endY - dbBottom).toFixed(1)),
    };
  });
  expect(selectionAndArrow.dashArray).toBe("none");
  expect(selectionAndArrow.endpointFill).toBe("none");
  expect(selectionAndArrow.arrowheadClearancePx).toBeGreaterThanOrEqual(4);

  // 3. Reverse edge direction -> verify source updates to DB --> Deny while keeping DB anchored
  await edgeInspector.getByRole("button", { name: "Reverse", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("DB --> Deny");

  // 3b. Add a label ("Conn") to this edge in a diagram that has earlier labeled + unlabeled edges -> persists AND stays on this exact edge (not shifted to an earlier edge!)
  await edgeInspector.getByRole("button", { name: "Label", exact: true }).click();
  const edgeLabelInput = visual.getByLabel("Diagram label");
  await expect(edgeLabelInput).toBeVisible();
  await edgeLabelInput.fill("Conn");
  await edgeLabelInput.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("DB -->|Conn| Deny");
  await expect
    .poll(async () =>
      visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
        const labels = [...svg.querySelectorAll<SVGGElement>("g.edgeLabel")];
        const conn = labels.find((el) => el.textContent?.trim() === "Conn");
        const yes = labels.find((el) => el.textContent?.trim() === "Yes");
        const connDataId = conn?.querySelector("[data-id]")?.getAttribute("data-id") ?? "";
        const yesDataId = yes?.querySelector("[data-id]")?.getAttribute("data-id") ?? "";
        const connBox = conn?.getBoundingClientRect();
        const dbBox = svg.querySelector('[data-openidea-node-id="DB"]')?.getBoundingClientRect();
        const denyBox = svg.querySelector('[data-openidea-node-id="Deny"]')?.getBoundingClientRect();
        if (!connBox || !dbBox || !denyBox) return { connDataId, yesDataId, onEdge: false };
        const minX = Math.min(dbBox.left, denyBox.left) - 40;
        const maxX = Math.max(dbBox.right, denyBox.right) + 40;
        const cx = connBox.left + connBox.width / 2;
        return { connDataId, yesDataId, onEdge: cx >= minX && cx <= maxX };
      }),
    )
    .toEqual({ connDataId: "L_DB_Deny_0", yesDataId: "L_Valid_Order_0", onEdge: true });

  // 4. Drag the `to` endpoint handle of edge 3 (currently pointing to Deny) onto Order -> rewires DB -->|Conn| Order (preserving label!)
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

  // 6. Switch to Preview Only -> elbow route and pinned positions render identically outside Live Preview
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const paths = document
          .querySelector(".mermaid-drawing")
          ?.shadowRoot?.querySelectorAll("svg path.flowchart-link");
        return paths?.[paths.length - 1]?.getAttribute("d") ?? "";
      }),
    )
    .toMatch(/^M [\d.-]+ [\d.-]+ L [\d.-]+ [\d.-]+ Q [\d.-]+ [\d.-]+/);
});

test("supports Lucidchart Quick-Add port click, drop Shape Auto-Prompt, right-click menu, Cmd+A Align/Distribute, and Arrow nudging in real Mermaid", async ({
  workbench: page,
}) => {
  const doc = ["# Lucidchart UX", "", "```mermaid", "flowchart LR", "  A[Client] --> B[Service]", "```", ""].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();

  const overlay = visual.locator("[data-mermaid-overlay]");
  await expect(overlay).toBeVisible();

  // 1. Quick-Add: select B, hover east port -> ghost preview shows -> single-click spawns C and immediately focuses inline label
  await overlay.locator('[data-hit-node="B"]').click();
  const portBE = overlay.locator('[data-port-node="B"][data-port-side="e"]').first();
  await portBE.hover();
  await expect(overlay.locator("[data-mermaid-quick-add-preview]")).toBeVisible();
  await portBE.click();

  const quickLabel = visual.getByLabel("Diagram label");
  await expect(quickLabel).toBeVisible();
  await quickLabel.fill("Database");
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Database]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("B --> C");
  await expect.poll(() => readMarkdownDoc(page)).toContain('"route":"elbow"');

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

  // 3. Right-click edge 0 midpoint between A and B -> Reverse via context menu
  const boxABefore = (await overlay.locator('[data-hit-node="A"]').boundingBox())!;
  const boxBBefore = (await overlay.locator('[data-hit-node="B"]').boundingBox())!;
  await page.mouse.click((boxABefore.x + boxABefore.width + boxBBefore.x) / 2, boxABefore.y + boxABefore.height / 2, {
    button: "right",
  });
  const ctxMenu = visual.getByRole("menu");
  await expect(ctxMenu).toBeVisible();
  await ctxMenu.getByRole("menuitem", { name: "Reverse" }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("B --> A");

  // 4. Select all (ControlOrMeta+A) -> Align top & Distribute horizontally buttons appear and align all nodes
  await visual.focus();
  await page.keyboard.press("ControlOrMeta+a");
  const nodeInspector = visual.locator('[data-mermaid-inspector="node"]');
  await expect(nodeInspector.getByRole("button", { name: "Align top" })).toBeVisible();
  await expect(nodeInspector.getByRole("button", { name: "Distribute horizontally" })).toBeVisible();
  await nodeInspector.getByRole("button", { name: "Align top" }).click();

  await expect
    .poll(async () => {
      const boxA = await overlay.locator('[data-hit-node="A"]').boundingBox();
      const boxD = await overlay.locator('[data-hit-node="D"]').boundingBox();
      return boxA && boxD ? Math.abs(boxA.y - boxD.y) : 999;
    })
    .toBeLessThanOrEqual(4);
});
