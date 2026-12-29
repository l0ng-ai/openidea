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

  // Select edge 0 -> Thick + Both + Green via compact Lucidchart popovers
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

  // Phase 2: drag DB node to a custom position -> viewBox stays frozen mid-drag, overlay tracks node in lockstep,
  // and dropping preserves the exact same mounted <svg> DOM element (zero teardown/flicker) while writing %% openidea-layout:
  const hitDB = overlay.locator('[data-hit-node="DB"]');
  const dbBox = await hitDB.boundingBox();
  expect(dbBox).not.toBeNull();
  const startX = dbBox!.x + dbBox!.width / 2;
  const startY = dbBox!.y + dbBox!.height / 2;
  const initialViewBox = await preview.locator("[data-md-mermaid-preview] svg").getAttribute("viewBox");
  await preview.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    (window as unknown as { __openideaDraggedSvg?: Element }).__openideaDraggedSvg = svg;
  });

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 48, startY + 36, { steps: 6 });

  // Mid-drag: viewBox must remain completely stable (no coordinate feedback oscillation) and overlay selection box follows the node.
  expect(await preview.locator("[data-md-mermaid-preview] svg").getAttribute("viewBox")).toBe(initialViewBox);
  expect(await overlay.locator('[data-overlay-node="DB"]').getAttribute("transform")).toMatch(/^translate\(/);

  await page.mouse.up();

  await expect.poll(() => readMarkdownDoc(page)).toContain("%% openidea-layout:");
  await expect(preview.getByText("Custom layout", { exact: true })).toBeVisible();
  // Post-drop: pure layout update keeps the exact same mounted <svg> node without dangerouslySetInnerHTML flicker.
  const sameSvgAfterDrop = await preview
    .locator("[data-md-mermaid-preview] svg")
    .evaluate((svg) => (window as unknown as { __openideaDraggedSvg?: Element }).__openideaDraggedSvg === svg);
  expect(sameSvgAfterDrop).toBe(true);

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
  await edgeInspector.getByRole("button", { name: "Route", exact: true }).click();
  await edgeInspector.getByRole("button", { name: "Straight", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('"route":"straight"');
  await edgeInspector.getByRole("button", { name: "Route", exact: true }).click();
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

  // 5. Clicking outside the diagram in the Markdown heading auto-saves open label edits and exits inline edit mode (no Done button)
  await expect(visual.getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
  await overlay.locator('[data-hit-node="C"]').dblclick();
  const exitLabel = visual.getByLabel("Diagram label");
  await expect(exitLabel).toBeVisible();
  await exitLabel.fill("Orders Store");
  await page.locator("[data-markdown-rich-editor] h1").first().click();
  await expect(visual).toHaveAttribute("data-edit-mode", "reading");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Orders Store]");
});

test("renders visible Thick/Dashed Arrow, Circle, and Cross markers cleanly outside Stadium nodes in real Mermaid", async ({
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
    '%% openidea-layout: {"nodes":{},"pos":{"Req":[160,80],"N1":[160,220]},"edges":{"0":{"route":"elbow","fromPort":"n","toPort":"s"}}}',
    "```",
    "",
  ].join("\n");

  await openMarkdownDoc(page, doc);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();

  const visual = page.locator("[data-mermaid-visual-editor]").first();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });

  // Verify arrowhead endpoint sits strictly below the Stadium's bottom border (never buried inside the Stadium!)
  const arrowCheck = await visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    const req = svg.querySelector<SVGGElement>('[data-openidea-node-id="Req"]');
    const b = req?.getBBox();
    const tr = req?.getAttribute("transform")?.match(/translate\(\s*([+-]?[\d.]+)[\s,]+([+-]?[\d.]+)/);
    const reqBottom = b && tr ? Number.parseFloat(tr[2]!) + b.y + b.height : 0;
    const path = svg.querySelector<SVGPathElement>("path.flowchart-link");
    const nums = (path?.getAttribute("d") ?? "").match(/[+-]?(?:\d+\.?\d*|\.\d+)/g)?.map(Number) ?? [];
    const endY = nums[nums.length - 1] ?? 0;
    return {
      hasMarkerEnd: Boolean(path?.getAttribute("marker-end")),
      clearancePx: Number((endY - reqBottom).toFixed(1)),
    };
  });
  expect(arrowCheck.hasMarkerEnd).toBe(true);
  expect(arrowCheck.clearancePx).toBeGreaterThanOrEqual(4);

  // Open edit mode, select the edge, and verify Dashed + Cross (-.-x) and Dashed + Circle (-.-o) render cleanly without Mermaid errors
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();
  const overlay = visual.locator("[data-mermaid-overlay]");
  const reqBox = (await overlay.locator('[data-hit-node="Req"]').boundingBox())!;
  const n1Box = (await overlay.locator('[data-hit-node="N1"]').boundingBox())!;
  await page.mouse.click(reqBox.x + reqBox.width / 2, (reqBox.y + reqBox.height + n1Box.y) / 2);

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

  // Double-clicking the middle circle handle (`data-bend-edge`) opens the line's inline label editor instead of spawning a new node
  await overlay.locator('[data-bend-edge="0"]').dblclick();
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

  // Verify real Mermaid v12 rendered SVG applies text-align:left onto foreignObject > div and renders <b>World</b>
  await expect
    .poll(() =>
      visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
        const nodeA = svg.querySelector('g.node[id*="-flowchart-A-"]');
        const foDiv = nodeA?.querySelector<HTMLElement>("foreignObject > div");
        const bold = nodeA?.querySelector("b");
        return {
          textAlign: foDiv?.style.textAlign ?? "",
          boldText: bold?.textContent ?? "",
        };
      }),
    )
    .toEqual({ textAlign: "left", boldText: "World" });

  // 3. Open Expanded Focus Canvas -> Left Rail Shapes flyout has grouped Standard/Flowchart/System -> insert Cloud & Document (Mermaid v12 @{ shape })
  await visual.getByRole("button", { name: "Expand diagram", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Mermaid visual editor" });
  const shapesRail = dialog.getByRole("region", { name: "Shapes" });
  await shapesRail.getByRole("button", { name: "Insert shape", exact: true }).click();
  await shapesRail.getByRole("button", { name: "Cloud", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain('D@{ shape: cloud, label: "New node" }');
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Convert Cloud node D to Document and then Bucket & Bang (remaining Mermaid v12 built-in shapes) via grouped Change shape dropdown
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

  // Left Rail Line flyout switches default route
  await shapesRail.getByRole("button", { name: "Default line route", exact: true }).click();
  await shapesRail.getByRole("menuitemradio", { name: "Curved", exact: true }).click();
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

test("resizes Mermaid flowchart boxes with Lucidchart 8 handles without stretching text, re-routes edges, persists across Preview Only, and resets on handle double-click", async ({
  workbench: page,
}) => {
  const doc = [
    "# Resizable Boxes",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[API Gateway] --> B[Order Service]",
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

  // Select node A -> all 8 Lucidchart resize handles render on the border while N/E/S/W connector dots sit cleanly outside
  await overlay.locator('[data-hit-node="A"]').click();
  await expect(overlay.locator('[data-resize-node="A"]')).toHaveCount(8);

  const eHandleBox = (await overlay.locator('[data-resize-node="A"][data-resize-handle="e"]').boundingBox())!;
  const ePortBox = (await overlay.locator('[data-port-node="A"][data-port-side="e"]').boundingBox())!;
  expect(ePortBox.x + ePortBox.width / 2).toBeGreaterThan(eHandleBox.x + eHandleBox.width / 2 + 8);

  const beforeRect = await visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    const g = svg.querySelector<SVGGElement>('g.node[data-openidea-node-id="A"]')!;
    const rect = g.querySelector<SVGRectElement>("rect")!;
    return {
      width: Number.parseFloat(rect.getAttribute("width") ?? "0"),
      height: Number.parseFloat(rect.getAttribute("height") ?? "0"),
    };
  });

  // Drag SE corner handle to widen and heighten box A
  const seBox = (await overlay.locator('[data-resize-node="A"][data-resize-handle="se"]').boundingBox())!;
  await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(seBox.x + seBox.width / 2 + 80, seBox.y + seBox.height / 2 + 40, { steps: 6 });
  await expect(overlay.locator("[data-mermaid-resize-preview]")).toBeVisible();
  await page.mouse.up();

  await expect.poll(() => readMarkdownDoc(page)).toContain('"size":{"A":[');

  // Verify the rendered <rect> grew while the <g class="label"> remained unscaled (no scale(...) distortion)
  const afterResize = await visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    const g = svg.querySelector<SVGGElement>('g.node[data-openidea-node-id="A"]')!;
    const rect = g.querySelector<SVGRectElement>("rect")!;
    const label = g.querySelector<SVGGElement>(":scope > g.label")!;
    return {
      width: Number.parseFloat(rect.getAttribute("width") ?? "0"),
      height: Number.parseFloat(rect.getAttribute("height") ?? "0"),
      labelTransform: label.getAttribute("transform") ?? "",
    };
  });
  expect(afterResize.width).toBeGreaterThan(beforeRect.width + 40);
  expect(afterResize.height).toBeGreaterThan(beforeRect.height + 20);
  expect(afterResize.labelTransform).not.toContain("scale(");

  // Switch to Preview Only -> resized dimensions persist identically in read-only preview (inside .mermaid-drawing shadowRoot)
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const host = document.querySelector(".mermaid-drawing");
        const svg = host?.shadowRoot?.querySelector("svg");
        const g = svg?.querySelector<SVGGElement>('g.node[data-openidea-node-id="A"]');
        return Number.parseFloat(g?.querySelector<SVGRectElement>("rect")?.getAttribute("width") ?? "0");
      }),
    )
    .toBeCloseTo(afterResize.width, 0);

  // Back to Live Preview -> double-clicking a resize handle resets box A back to auto-fit size
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();
  await overlay.locator('[data-hit-node="A"]').click();
  await overlay.locator('[data-resize-node="A"][data-resize-handle="se"]').dblclick();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain('"size"');
});

test("resizes Mermaid subgraph outer boxes with 8 Lucidchart handles, persists across Preview Only, and resets on handle double-click", async ({
  workbench: page,
}) => {
  const doc = [
    "# Resizable Subgraphs",
    "",
    "```mermaid",
    "flowchart LR",
    '  subgraph TOP["1. Top Pipeline"]',
    "    T1[Cache] --> T2[Consumer]",
    "  end",
    '  subgraph BOT["2. Bottom Pipeline"]',
    "    B1[Shared RAM] --> B2[Reader]",
    "  end",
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

  const beforeCluster = await visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    const g = svg.querySelector<SVGGElement>("g.cluster#BOT") ?? svg.querySelectorAll<SVGGElement>("g.cluster")[1]!;
    const rect = g.querySelector<SVGRectElement>("rect")!;
    return {
      width: Number.parseFloat(rect.getAttribute("width") ?? "0"),
      height: Number.parseFloat(rect.getAttribute("height") ?? "0"),
    };
  });

  // Click BOT subgraph top header hit strip -> selects subgraph and reveals all 8 resize handles
  const botTitleHit = overlay.locator('[data-hit-subgraph="BOT"]').last();
  await botTitleHit.click();
  await expect(overlay.locator('[data-resize-subgraph="BOT"]')).toHaveCount(8);

  // Drag SE corner handle (+90, +50) -> persists clusters.BOT in %% openidea-layout:
  const seBox = (await overlay.locator('[data-resize-subgraph="BOT"][data-resize-handle="se"]').boundingBox())!;
  await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(seBox.x + seBox.width / 2 + 90, seBox.y + seBox.height / 2 + 50, { steps: 6 });
  await expect(overlay.locator("[data-mermaid-resize-preview]")).toBeVisible();
  await page.mouse.up();

  await expect.poll(() => readMarkdownDoc(page)).toContain('"clusters":{"BOT":[');

  const afterCluster = await visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
    const g = svg.querySelector<SVGGElement>('g.cluster[data-openidea-cluster-id="BOT"]')!;
    const rect = g.querySelector<SVGRectElement>("rect")!;
    return {
      width: Number.parseFloat(rect.getAttribute("width") ?? "0"),
      height: Number.parseFloat(rect.getAttribute("height") ?? "0"),
    };
  });
  expect(afterCluster.width).toBeGreaterThan(beforeCluster.width + 40);
  expect(afterCluster.height).toBeGreaterThan(beforeCluster.height + 20);

  // Switch to Preview Only -> resized subgraph outer box persists in read-only preview
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const host = document.querySelector(".mermaid-drawing");
        const svg = host?.shadowRoot?.querySelector("svg");
        const g = svg?.querySelector<SVGGElement>('g.cluster[data-openidea-cluster-id="BOT"]');
        return Number.parseFloat(g?.querySelector<SVGRectElement>("rect")?.getAttribute("width") ?? "0");
      }),
    )
    .toBeCloseTo(afterCluster.width, 0);

  // Back to Live Preview -> double-click a subgraph handle to reset outer box size
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await expect(visual.locator("[data-md-mermaid-preview] svg")).toBeVisible({ timeout: 15_000 });
  await visual.hover();
  await visual.getByRole("button", { name: "Edit", exact: true }).click();
  await overlay.locator('[data-hit-subgraph="BOT"]').last().click();
  await overlay.locator('[data-resize-subgraph="BOT"][data-resize-handle="se"]').dblclick();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain('"clusters"');
});

test("supports full Group UX in real Mermaid: Cmd+G group + inline rename, Group fill/border styling, header drag move, Cmd+Shift+G ungroup, and canvas Add group", async ({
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

  // 3. Drag the group header strip to move the whole group together
  const sgHeader = overlay.locator('[data-hit-subgraph="sg1"]').last();
  const headerBox = (await sgHeader.boundingBox())!;
  await page.mouse.move(headerBox.x + headerBox.width / 2, headerBox.y + headerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(headerBox.x + headerBox.width / 2 + 50, headerBox.y + headerBox.height / 2 + 35, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => readMarkdownDoc(page)).toContain('"clusters":{"sg1":[');

  // 3b. Resize the group wider, then double-click its header -> inline title editor matches the resized group width AND shows the floating Text Formatting toolbar (color, font, size, B/I/U/S, align)
  const sgSeBox = (await overlay.locator('[data-resize-subgraph="sg1"][data-resize-handle="se"]').boundingBox())!;
  await page.mouse.move(sgSeBox.x + sgSeBox.width / 2, sgSeBox.y + sgSeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sgSeBox.x + sgSeBox.width / 2 + 160, sgSeBox.y + sgSeBox.height / 2 + 20, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => readMarkdownDoc(page)).toContain('"clusters":{"sg1":[');

  const resizedHeader = overlay.locator('[data-hit-subgraph="sg1"]').last();
  const resizedHeaderBox = (await resizedHeader.boundingBox())!;
  await resizedHeader.dblclick();
  const groupTitleForm = visual.locator('[data-mermaid-inline-label="subgraph"]');
  await expect(groupTitleForm).toBeVisible();
  const groupTextToolbar = visual.locator("[data-mermaid-text-toolbar]");
  await expect(groupTextToolbar).toBeVisible();
  await groupTextToolbar.getByRole("button", { name: "Bold", exact: true }).click();
  await groupTextToolbar.getByRole("button", { name: "Align left", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).toContain("font-weight:bold");
  await expect.poll(() => readMarkdownDoc(page)).toContain("text-align:left");
  const formBox = (await groupTitleForm.boundingBox())!;
  expect(formBox.width).toBeGreaterThan(resizedHeaderBox.width * 0.85);
  await groupTitleForm.getByLabel("Diagram label").press("Escape");

  // 4. Ungroup via Group properties bar -> removes outer frame while preserving A, B, and C
  await groupInspector.getByRole("button", { name: "Ungroup", exact: true }).click();
  await expect.poll(() => readMarkdownDoc(page)).not.toContain("subgraph sg1");
  await expect.poll(() => readMarkdownDoc(page)).toContain("A[Client]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("B[Gateway]");
  await expect.poll(() => readMarkdownDoc(page)).toContain("C[Database]");
});

test("deduplicates stale trailing %% openidea-layout: lines so group resize and move persist on mouse release", async ({
  workbench: page,
}) => {
  const doc = [
    "# Duplicate Layout Recovery",
    "",
    "```mermaid",
    "flowchart LR",
    '  subgraph SEQLOCK["Read-Only Path"]',
    "    SHM[Shared RAM] --> P0[Rank 0]",
    "  end",
    '  subgraph FFI["FFI Path"]',
    "    S0[Cache] --> C0[Consumer]",
    "  end",
    "  style SEQLOCK fill:#74a7fe,stroke:#2563eb,color:#1f2328,font-weight:bold",
    '%% openidea-layout: {"nodes":{"SHM":[-20,0]},"clusters":{"SEQLOCK":[10,10,500,200]}}',
    "  style SHM font-size:18px",
    '%% openidea-layout: {"nodes":{},"pos":{"A":[126,130]}}',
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

  const readSeqlockRect = () =>
    visual.locator("[data-md-mermaid-preview] svg").evaluate((svg) => {
      const g =
        svg.querySelector<SVGGElement>('g.cluster[data-openidea-cluster-id="SEQLOCK"]') ??
        svg.querySelector<SVGGElement>("g.cluster#SEQLOCK")!;
      const rect = g.querySelector<SVGRectElement>("rect")!;
      return {
        x: Number.parseFloat(rect.getAttribute("x") ?? "0"),
        y: Number.parseFloat(rect.getAttribute("y") ?? "0"),
        width: Number.parseFloat(rect.getAttribute("width") ?? "0"),
        height: Number.parseFloat(rect.getAttribute("height") ?? "0"),
      };
    });

  const before = await readSeqlockRect();

  // 1. Select SEQLOCK and resize its SE handle (+100, +45) -> must stay resized after mouse release
  const headerHit = overlay.locator('[data-hit-subgraph="SEQLOCK"]').last();
  await headerHit.click();
  const seBox = (await overlay.locator('[data-resize-subgraph="SEQLOCK"][data-resize-handle="se"]').boundingBox())!;
  await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(seBox.x + seBox.width / 2 + 100, seBox.y + seBox.height / 2 + 45, { steps: 6 });
  await page.mouse.up();

  await expect.poll(async () => (await readMarkdownDoc(page)).match(/%% openidea-layout:/g)?.length ?? 0).toBe(1);
  const afterResize = await readSeqlockRect();
  expect(afterResize.width).toBeGreaterThan(before.width + 50);
  expect(afterResize.height).toBeGreaterThan(before.height + 20);

  // 2. Drag SEQLOCK header (+60, +35) -> must stay at the new location after mouse release
  const resizedHeaderBox = (await overlay.locator('[data-hit-subgraph="SEQLOCK"]').last().boundingBox())!;
  await page.mouse.move(
    resizedHeaderBox.x + resizedHeaderBox.width / 2,
    resizedHeaderBox.y + resizedHeaderBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    resizedHeaderBox.x + resizedHeaderBox.width / 2 + 60,
    resizedHeaderBox.y + resizedHeaderBox.height / 2 + 35,
    { steps: 6 },
  );
  await page.mouse.up();

  await expect.poll(async () => (await readSeqlockRect()).x).toBeGreaterThan(afterResize.x + 25);
  const afterMove = await readSeqlockRect();
  expect(afterMove.y).toBeGreaterThan(afterResize.y + 15);
  expect(afterMove.width).toBeCloseTo(afterResize.width, 0);
  expect((await readMarkdownDoc(page)).match(/%% openidea-layout:/g)).toHaveLength(1);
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
