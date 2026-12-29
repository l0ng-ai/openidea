import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMermaidLayoutToSvg,
  buildRoundedPolylinePath,
  buildRoutedEdgePath,
  computeAlignedPositions,
  computeDistributedPositions,
  computeNodeResize,
  computeQuickAddPreview,
  computeSnapGuides,
  computeSubgraphResize,
  extractSvgGeometry,
  extractSvgNodeId,
  nearestPortSide,
  parseViewBox,
  portPointOfBox,
  syncMermaidNodeTextAlignment,
  type SvgNodeGeometry,
} from "./mermaidLayout";
import { renderMermaidIn, renderMermaidSvg, resetMermaidForTests } from "./mermaid";
import { renderMarkdown } from "./render";

const m = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string) => ({
    svg: buildFlowchartSvg(id),
  })),
}));

vi.mock("mermaid", () => ({
  default: { initialize: m.initialize, render: m.render },
}));

vi.mock("./mermaidRealm", () => ({
  loadMermaidRealm: async () => ({ mermaid: (await import("mermaid")).default, document }),
  calibrateFrame: () => {},
}));

function buildFlowchartSvg(id = "m1"): string {
  return [
    `<svg id="${id}" viewBox="0 0 360 140" width="360" height="140">`,
    `<g class="clusters"><g class="cluster" id="sg1" data-id="sg1"><rect x="10" y="10" width="160" height="100"/></g></g>`,
    `<g class="edgePaths"><path class="flowchart-link" id="L_A_B_0" d="M 110 60 L 210 60"/></g>`,
    `<g class="edgeLabels"><g class="edgeLabel" transform="translate(160, 60)"><text>ok</text></g></g>`,
    `<g class="nodes">`,
    `  <g class="node default" id="flowchart-A-0" data-id="A" transform="translate(60, 60)"><rect x="-40" y="-20" width="80" height="40"/><text>API</text></g>`,
    `  <g class="node default" id="flowchart-B-1" data-id="B" transform="translate(260, 60)"><rect x="-40" y="-20" width="80" height="40"/><text>DB</text></g>`,
    `</g>`,
    `</svg>`,
  ].join("");
}

function parseSvgEl(markup: string): SVGSVGElement {
  const wrap = document.createElement("div");
  wrap.innerHTML = markup;
  return wrap.querySelector("svg")!;
}

describe("mermaidLayout SVG post-processing and snap engine", () => {
  it("extracts node IDs across data-id, Mermaid v12 flowchart IDs, and reid-prefixed IDs", () => {
    const g1 = document.createElementNS("http://www.w3.org/2000/svg", "g");
    g1.setAttribute("id", "c12-flowchart-api-gw-3");
    expect(extractSvgNodeId(g1, new Set(["api-gw", "db"]))).toBe("api-gw");

    const g1b = document.createElementNS("http://www.w3.org/2000/svg", "g");
    g1b.setAttribute("id", "c1-openidea-mermaid-1-flowchart-Auth-1");
    expect(extractSvgNodeId(g1b, new Set(["API", "Auth", "DB"]))).toBe("Auth");

    const g1c = document.createElementNS("http://www.w3.org/2000/svg", "g");
    g1c.setAttribute("id", "c1-openidea-mermaid-1-sg1");
    expect(extractSvgNodeId(g1c, new Set(["sg1"]))).toBe("sg1");

    const g2 = document.createElementNS("http://www.w3.org/2000/svg", "g");
    g2.setAttribute("data-id", "NodeA");
    expect(extractSvgNodeId(g2)).toBe("NodeA");
  });

  it("applies node offsets, re-routes edges & labels, expands viewBox, and stays idempotent across repeated drags", () => {
    const source = [
      "flowchart LR",
      "  A[API] -->|ok| B[DB]",
      '%% openidea-layout: {"nodes":{"B":[120,80]},"edges":{"0":[220,150]}}',
    ].join("\n");

    const svg = parseSvgEl(buildFlowchartSvg());
    expect(applyMermaidLayoutToSvg(svg, source)).toBe(true);

    const nodeB = svg.querySelector<SVGGElement>('[data-openidea-node-id="B"]')!;
    expect(nodeB.getAttribute("transform")).toBe("translate(380, 140)");

    // Idempotent: calling again with the same source does NOT double-apply offsets.
    applyMermaidLayoutToSvg(svg, source);
    expect(nodeB.getAttribute("transform")).toBe("translate(380, 140)");

    // Connected edge path re-routed through custom bend control point (220, 150)
    const edgePath = svg.querySelector<SVGPathElement>("path.flowchart-link")!;
    expect(edgePath.getAttribute("d")).toContain("Q 220.0 150.0");

    // Edge label moved to quadratic curve midpoint (not stuck at 160, 60)
    const edgeLabel = svg.querySelector<SVGGElement>("g.edgeLabel")!;
    expect(edgeLabel.getAttribute("transform")).not.toBe("translate(160, 60)");

    // ViewBox expanded to include shifted node B (center 380 + half-width 40 = 420 > 360)
    const vb = parseViewBox(svg);
    expect(vb.x + vb.width).toBeGreaterThanOrEqual(420);
    expect(vb.y + vb.height).toBeGreaterThanOrEqual(160);

    // Clearing layout restores original node transform, edge path, and viewBox
    applyMermaidLayoutToSvg(svg, "flowchart LR\n  A[API] -->|ok| B[DB]", { nodes: {} });
    expect(nodeB.getAttribute("transform")).toBe("translate(260, 60)");
    expect(edgePath.getAttribute("d")).toBe("M 110 60 L 210 60");
    expect(parseViewBox(svg)).toEqual({ x: 0, y: 0, width: 360, height: 140 });
  });

  it("extracts diagram geometry and computes magnetic snap guides within threshold", () => {
    const source = "flowchart LR\n  A[API] --> B[DB]\n  subgraph sg1 [Core]\n    A\n  end";
    const svg = parseSvgEl(buildFlowchartSvg());
    const geom = extractSvgGeometry(svg, source);
    expect(geom.nodes.map((n) => n.id)).toEqual(["A", "B"]);
    expect(geom.edges).toHaveLength(1);
    expect(geom.subgraphs.map((s) => s.id)).toEqual(["sg1"]);

    // Dragging node A by (197, 3) brings its center (257, 63) within 6px of node B's center (260, 60).
    const snapped = computeSnapGuides(new Set(["A"]), 197, 3, geom, 6);
    expect(snapped.dx).toBe(200);
    expect(snapped.dy).toBe(0);
    expect(snapped.guides).toHaveLength(2);
    expect(snapped.guides.map((g) => g.axis).sort()).toEqual(["x", "y"]);

    // Outside threshold -> no snap
    const unsnapped = computeSnapGuides(new Set(["A"]), 50, 30, geom, 6);
    expect(unsnapped).toEqual({ dx: 50, dy: 30, guides: [] });
  });

  it("accounts for child shape transforms on Mermaid v12 diamond polygons and cylinder paths in detached SVGs", () => {
    const source = 'flowchart LR\n  Auth{Auth} --> DB[(DB)]\n%% openidea-layout: {"nodes":{"DB":[60,30]}}';
    const markup = [
      `<svg viewBox="0 0 420 200" width="420" height="200">`,
      `<g class="edgePaths"><path class="flowchart-link" d="M 180 100 L 280 100"/></g>`,
      `<g class="nodes">`,
      `  <g class="node default" id="c1-openidea-mermaid-1-flowchart-Auth-0" transform="translate(120, 100)">`,
      `    <polygon points="60,0 120,-60 60,-120 0,-60" transform="translate(-60, 60)"/>`,
      `  </g>`,
      `  <g class="node default" id="c1-openidea-mermaid-1-flowchart-DB-1" transform="translate(320, 100)">`,
      `    <path d="M0,10 a45,10 0 0,0 90,0" transform="translate(-45, -35)"/>`,
      `  </g>`,
      `</g>`,
      `</svg>`,
    ].join("");
    const svg = parseSvgEl(markup);
    applyMermaidLayoutToSvg(svg, source);
    const edgeD = svg.querySelector("path.flowchart-link")!.getAttribute("d")!;
    // Diamond centered at (120, 100) with half-width 60 -> right border x = 180 (not 240!).
    expect(edgeD.startsWith("M 180.0 ")).toBe(true);
  });
});

describe("mermaid.ts integration with %% openidea-layout:", () => {
  beforeEach(() => {
    resetMermaidForTests();
    m.render.mockClear();
    m.initialize.mockClear();
    document.body.innerHTML = "";
  });

  it("applies saved %% openidea-layout: offsets in both Preview Only (renderMermaidIn) and Live Preview / Export HTML (renderMermaidSvg) while sharing the base render cache", async () => {
    const md1 = [
      "```mermaid",
      "flowchart LR",
      "  A[API] --> B[DB]",
      '%% openidea-layout: {"nodes":{"B":[90,40]}}',
      "```",
    ].join("\n");

    // 1. Preview Only (`renderMermaidIn`)
    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(md1);
    document.body.append(root);
    await renderMermaidIn(root).done;

    const previewSvg = root.querySelector(".mermaid-drawing")!.shadowRoot!.querySelector("svg")!;
    expect(previewSvg.querySelector('[data-openidea-node-id="B"]')?.getAttribute("transform")).toBe(
      "translate(350, 100)",
    );
    expect(m.render).toHaveBeenCalledTimes(1);

    // 2. Updating ONLY the layout comment in `renderMermaidSvg` hits the cache (no second `mermaid.render` call!)
    const updatedSource = ["flowchart LR", "  A[API] --> B[DB]", '%% openidea-layout: {"nodes":{"B":[150,20]}}'].join(
      "\n",
    );
    const res = await renderMermaidSvg(updatedSource);
    expect(res && "svg" in res).toBe(true);
    expect(m.render).toHaveBeenCalledTimes(1);
    const liveSvg = parseSvgEl((res as { svg: string }).svg);
    expect(liveSvg.querySelector('[data-openidea-node-id="B"]')?.getAttribute("transform")).toBe("translate(410, 80)");
  });

  it("supports port helpers and straight / curved / elbow routing with explicit fromPort & toPort", () => {
    const box = { x: 20, y: 40, width: 80, height: 40, cx: 60, cy: 60 };
    expect(portPointOfBox(box, "n")).toEqual({ x: 60, y: 40 });
    expect(portPointOfBox(box, "e")).toEqual({ x: 100, y: 60 });
    expect(portPointOfBox(box, "s")).toEqual({ x: 60, y: 80 });
    expect(portPointOfBox(box, "w")).toEqual({ x: 20, y: 60 });
    expect(nearestPortSide(box, { x: 62, y: 30 })).toBe("n");
    expect(nearestPortSide(box, { x: 120, y: 62 })).toBe("e");
    expect(nearestPortSide(box, { x: 58, y: 95 })).toBe("s");
    expect(nearestPortSide(box, { x: 5, y: 58 })).toBe("w");

    const fromBox = { x: 20, y: 40, width: 80, height: 40, cx: 60, cy: 60 };
    const toBox = { x: 220, y: 100, width: 80, height: 40, cx: 260, cy: 120 };
    expect(buildRoutedEdgePath(fromBox, toBox, { route: "straight", fromPort: "e", toPort: "w" }, false).d).toBe(
      "M 100.0 60.0 L 220.0 120.0",
    );
    expect(
      buildRoutedEdgePath(fromBox, toBox, { route: "curved", bend: [160, 30], fromPort: "e", toPort: "w" }, false).d,
    ).toBe("M 100.0 60.0 Q 160.0 30.0 220.0 120.0");
    const elbowResult = buildRoutedEdgePath(
      fromBox,
      toBox,
      { route: "elbow", bend: [175, 85], fromPort: "e", toPort: "w" },
      false,
    );
    expect(elbowResult.d).toBe(
      "M 100.0 60.0 L 167.0 60.0 Q 175.0 60.0 175.0 68.0 L 175.0 112.0 Q 175.0 120.0 183.0 120.0 L 220.0 120.0",
    );
    expect(elbowResult.elbowAxis).toBe("x");
    expect(
      buildRoundedPolylinePath(
        [
          { x: 0, y: 0 },
          { x: 40, y: 0 },
          { x: 40, y: 40 },
        ],
        8,
      ),
    ).toBe("M 0.0 0.0 L 32.0 0.0 Q 40.0 0.0 40.0 8.0 L 40.0 40.0");

    // Apply elbow + explicit ports to SVG and verify both DOM path and extracted geometry match
    const svg = parseSvgEl(buildFlowchartSvg());
    const source = [
      "flowchart LR",
      "  A[API] --> B[DB]",
      '%% openidea-layout: {"nodes":{},"edges":{"0":{"route":"elbow","fromPort":"s","toPort":"n"}}}',
    ].join("\n");
    applyMermaidLayoutToSvg(svg, source);
    const pathD = svg.querySelector("path.flowchart-link")?.getAttribute("d") ?? "";
    expect(pathD).toMatch(/^M 60\.0 80\.0 L .* Q .* L 260\.0 40\.0$/);

    const geom = extractSvgGeometry(svg, source);
    expect(geom?.edges[0]).toMatchObject({
      route: "elbow",
      elbowAxis: "y",
      fromPort: "s",
      toPort: "n",
      pathD,
    });

    // Port-aware curved and elbow routing from east -> south on same row sweeps outside instead of crossing through toBox
    const sameRowFrom = { x: 20, y: 100, width: 100, height: 40, cx: 70, cy: 120 };
    const sameRowTo = { x: 200, y: 100, width: 100, height: 40, cx: 250, cy: 120 };
    const curvedES = buildRoutedEdgePath(
      sameRowFrom,
      sameRowTo,
      { route: "curved", fromPort: "e", toPort: "s" },
      false,
    );
    expect(curvedES.control.y).toBeGreaterThan(sameRowTo.y + sameRowTo.height);
    const elbowES = buildRoutedEdgePath(sameRowFrom, sameRowTo, { route: "elbow", fromPort: "e", toPort: "s" }, false);
    expect(elbowES.points.some((p) => p.y > sameRowTo.y + sameRowTo.height)).toBe(true);
  });

  it("pins nodes to exact pos coordinates even when Dagre moves their base transform after adding an edge", () => {
    const svg = parseSvgEl(buildFlowchartSvg());
    // Simulate Dagre moving node B down by +90px in a re-rendered graph
    const nodeB = svg.querySelector<SVGGElement>("#flowchart-B-1")!;
    nodeB.setAttribute("transform", "translate(260, 150)");

    const source = [
      "flowchart LR",
      "  A[API] --> B[DB]",
      '%% openidea-layout: {"nodes":{},"pos":{"A":[60,60],"B":[260,60]}}',
    ].join("\n");
    applyMermaidLayoutToSvg(svg, source);

    // Node B must stay anchored at (260, 60) instead of jumping down to (260, 150)
    expect(nodeB.getAttribute("transform")).toBe("translate(260, 60)");
    const geom = extractSvgGeometry(svg, source);
    expect(geom.nodes.find((n) => n.id === "B")?.box).toMatchObject({ cx: 260, cy: 60 });
  });

  it("computes collision-free Lucidchart Quick-Add previews and multi-select Align / Distribute positions", () => {
    const mkNode = (id: string, x: number, y: number, w = 100, h = 40): SvgNodeGeometry => ({
      id,
      box: { x, y, width: w, height: h, cx: x + w / 2, cy: y + h / 2 },
      baseTranslate: [x + w / 2, y + h / 2],
      element: document.createElementNS("http://www.w3.org/2000/svg", "g") as SVGGElement,
    });

    const a = mkNode("A", 20, 40);
    const blocker = mkNode("B", 192, 40);
    // East of A is occupied by B -> Quick-Add branches vertically instead of overlapping B
    const branched = computeQuickAddPreview(a, "e", [a, blocker]);
    expect(branched.box.cx).toBe(242);
    expect(branched.box.cy).not.toBe(60);

    // Align 3 uneven nodes
    const n1 = mkNode("N1", 20, 40, 80, 40);
    const n2 = mkNode("N2", 140, 100, 100, 40);
    const n3 = mkNode("N3", 380, 70, 80, 40);
    expect(computeAlignedPositions([n1, n2, n3], "top")).toEqual({
      N1: [60, 60],
      N2: [190, 60],
      N3: [420, 60],
    });
    expect(computeAlignedPositions([n1, n2], "left")).toEqual({
      N1: [60, 60],
      N2: [70, 120],
    });

    // Distribute 3 nodes horizontally with equal edge-to-edge gap:
    // totalSpan = (380 + 80) - 20 = 440, totalWidths = 260 -> gap = 90 -> N2.x = 20 + 80 + 90 = 190 -> N2.cx = 240
    expect(computeDistributedPositions([n1, n2, n3], "horizontal")).toEqual({
      N1: [60, 60],
      N2: [240, 120],
      N3: [420, 90],
    });
  });

  it("matches Mermaid v12 edgeLabels by data-id even when earlier edges are unlabeled", () => {
    // 3 edgePaths (edge 0 unlabeled, edge 1 labeled "Yes", edge 2 labeled "Conn"),
    // so Mermaid v12 only emits 2 <g class="edgeLabel"> elements tagged with data-id.
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 600 300" width="600" height="300">`,
        `<g class="edgePaths">`,
        `  <path class="flowchart-link" id="c1-L_A_B_0" data-id="L_A_B_0" d="M 100 60 L 220 60"/>`,
        `  <path class="flowchart-link" id="c1-L_B_C_0" data-id="L_B_C_0" d="M 300 60 L 420 60"/>`,
        `  <path class="flowchart-link" id="c1-L_B_D_0" data-id="L_B_D_0" d="M 260 80 L 260 200"/>`,
        `</g>`,
        `<g class="edgeLabels">`,
        `  <g class="edgeLabel" transform="translate(360, 60)"><g class="label" data-id="L_B_C_0"><text>Yes</text></g></g>`,
        `  <g class="edgeLabel" transform="translate(260, 140)"><g class="label" data-id="L_B_D_0"><text>Conn</text></g></g>`,
        `</g>`,
        `<g class="nodes">`,
        `  <g class="node" id="flowchart-A-0" data-id="A" transform="translate(60, 60)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `  <g class="node" id="flowchart-B-1" data-id="B" transform="translate(260, 60)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `  <g class="node" id="flowchart-C-2" data-id="C" transform="translate(460, 60)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `  <g class="node" id="flowchart-D-3" data-id="D" transform="translate(260, 220)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `</g>`,
        `</svg>`,
      ].join(""),
    );
    const source = [
      "flowchart LR",
      "  A --> B",
      "  B -->|Yes| C",
      "  B -->|Conn| D",
      '%% openidea-layout: {"nodes":{},"pos":{"A":[60,60],"B":[260,60],"C":[460,60],"D":[260,260]},"edges":{"2":{"fromPort":"s","toPort":"n"}}}',
    ].join("\n");

    applyMermaidLayoutToSvg(svg, source);

    const labels = [...svg.querySelectorAll<SVGGElement>("g.edgeLabel")];
    // "Yes" must stay on B --> C (around x=360, y=60) — NOT shifted onto A --> B!
    expect(labels[0]!.getAttribute("transform")).toBe("translate(360, 60)");
    // "Conn" must sit right on B --> D midpoint between (260, 80) and (260, 240) -> (260, 160)!
    expect(labels[1]!.getAttribute("transform")).toBe("translate(260, 160)");
  });

  it("pulls routed edge endpoints back by Mermaid marker overhang + node border thickness so arrowheads are never buried", () => {
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 420 200" width="420" height="200">`,
        `<defs>`,
        `  <marker id="m_pointEnd" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8"><path d="M 0 0 L 10 5 L 0 10 z"/></marker>`,
        `  <marker id="m_pointStart" viewBox="0 0 10 10" refX="4.5" refY="5" markerWidth="8" markerHeight="8"><path d="M 0 5 L 10 10 L 10 0 z"/></marker>`,
        `</defs>`,
        `<g class="edgePaths">`,
        `  <path class="flowchart-link" id="L_A_B_0" data-id="L_A_B_0" marker-end="url(#m_pointEnd)" d="M 100 60 L 216 60"/>`,
        `  <path class="flowchart-link" id="L_A_C_0" data-id="L_A_C_0" marker-start="url(#m_pointStart)" marker-end="url(#m_pointEnd)" d="M 104 60 L 216 140"/>`,
        `</g>`,
        `<g class="nodes">`,
        `  <g class="node" id="flowchart-A-0" data-id="A" transform="translate(60, 60)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `  <g class="node" id="flowchart-B-1" data-id="B" transform="translate(260, 60)"><rect style="stroke-width:3px !important" x="-40" y="-20" width="80" height="40"/></g>`,
        `  <g class="node" id="flowchart-C-2" data-id="C" transform="translate(260, 140)"><rect x="-40" y="-20" width="80" height="40"/></g>`,
        `</g>`,
        `</svg>`,
      ].join(""),
    );
    const source = [
      "flowchart LR",
      "  A --> B",
      "  A <--> C",
      '%% openidea-layout: {"nodes":{},"edges":{"0":{"route":"elbow","fromPort":"e","toPort":"w"},"1":{"route":"straight","fromPort":"e","toPort":"w"}}}',
    ].join("\n");

    applyMermaidLayoutToSvg(svg, source);

    const paths = [...svg.querySelectorAll<SVGPathElement>("path.flowchart-link")];
    // Edge 0 targets B (left=220, thick 3px border -> strokeHalf=1.5) with pointEnd overhang=4 -> ends at 220 - 5.5 = 214.5
    expect(paths[0]!.getAttribute("d")).toMatch(/L 214\.5 60\.0$/);
    // Edge 1 is bidirectional between A (right=100, 1px -> strokeHalf=0.5, pointStart overhang=3.6 -> +4.1) and C (left=220, 1px -> -4.5)
    expect(paths[1]!.getAttribute("d")).toMatch(/^M 103\.\d 62\.\d L 216\.\d 137\.\d$/);
  });

  it("measures Mermaid v12 Stadium nodes (<g class='outer-path'><path .../></g>) in detached SVGs so arrowheads never bury inside Stadium shapes", () => {
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 300 280" width="300" height="280">`,
        `<defs>`,
        `  <marker id="m_pointEnd" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8"><path d="M 0 0 L 10 5 L 0 10 z"/></marker>`,
        `</defs>`,
        `<g class="edgePaths">`,
        `  <path class="flowchart-link" id="L_N1_Req_0" data-id="L_N1_Req_0" marker-end="url(#m_pointEnd)" d="M 150 200 L 150 112"/>`,
        `</g>`,
        `<g class="nodes">`,
        `  <g class="node default" id="flowchart-Req-0" data-id="Req" transform="translate(150, 80)">`,
        `    <g class="basic label-container outer-path"><path d="M-47 -31.5 C-20 -31.5, 20 -31.5, 47 -31.5 C78.6 -31.5, 78.6 31.5, 47 31.5 L-47 31.5 C-78.6 31.5, -78.6 -31.5, -47 -31.5 Z"/></g>`,
        `  </g>`,
        `  <g class="node default" id="flowchart-N1-1" data-id="N1" transform="translate(150, 220)">`,
        `    <rect x="-60" y="-20" width="120" height="40"/>`,
        `  </g>`,
        `</g>`,
        `</svg>`,
      ].join(""),
    );
    const source = [
      "flowchart LR",
      '  Req(["http clients<br/>mobile clients"])',
      "  N1[Node]",
      "  N1 ==> Req",
      '%% openidea-layout: {"nodes":{},"pos":{"Req":[150,80],"N1":[150,220]},"edges":{"0":{"route":"elbow","fromPort":"n","toPort":"s"}}}',
    ].join("\n");

    applyMermaidLayoutToSvg(svg, source);

    const d = svg.querySelector<SVGPathElement>("path.flowchart-link")!.getAttribute("d")!;
    // Stadium bottom edge is 80 + 31.5 = 111.5; with pointEnd overhang=4 + strokeHalf=0.5 -> path ends at 116.0 (strictly outside 111.5, NOT buried at 104.5!)
    expect(d).toMatch(/L 150\.0 116\.0$/);
  });

  it("forwards Mermaid text-align node styles onto foreignObject label wrappers", () => {
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 240 120" width="240" height="120">`,
        `<g class="nodes">`,
        `  <g class="node" id="flowchart-A-0" data-id="A" transform="translate(80, 60)">`,
        `    <rect x="-50" y="-20" width="100" height="40"/>`,
        `    <g class="label" style="text-align: left !important"><foreignObject width="90" height="30"><div><span class="nodeLabel"><p>Line 1</p></span></div></foreignObject></g>`,
        `  </g>`,
        `</g>`,
        `</svg>`,
      ].join(""),
    );

    syncMermaidNodeTextAlignment(svg);

    const wrapper = svg.querySelector<HTMLElement>("foreignObject > div")!;
    const p = svg.querySelector<HTMLElement>("foreignObject p")!;
    expect(wrapper.style.textAlign).toBe("left");
    expect(wrapper.style.display).toBe("block");
    expect(p.style.textAlign).toBe("left");
  });

  it("keeps viewBox frozen during live drag previews when preserveViewBox is set, then refits on drop", () => {
    const svg = parseSvgEl(buildFlowchartSvg());
    const initialViewBox = svg.getAttribute("viewBox");
    const source = "flowchart LR\n  A[API] --> B[DB]";

    // Live drag preview moves B far past the original bottom-right edge without shifting viewBox mid-drag.
    applyMermaidLayoutToSvg(svg, source, { nodes: { B: [300, 220] } }, { preserveViewBox: true });
    expect(svg.getAttribute("viewBox")).toBe(initialViewBox);
    expect(svg.querySelector<SVGGElement>("#flowchart-B-1")!.getAttribute("transform")).toBe("translate(560, 280)");

    // On drop (without preserveViewBox), viewBox expands cleanly to fit the dropped node.
    applyMermaidLayoutToSvg(svg, source, { nodes: { B: [300, 220] } });
    expect(svg.getAttribute("viewBox")).not.toBe(initialViewBox);
  });

  it("resizes rect, polygon, and path shapes without scaling text, re-routes connected edges, and reverses cleanly on reset", () => {
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 500 200" width="500" height="200">`,
        `  <g class="edgePaths">`,
        `    <path class="flowchart-link" d="M 120 80 L 220 80" />`,
        `  </g>`,
        `  <g class="nodes">`,
        `    <g class="node" id="flowchart-A-0" transform="translate(80, 80)">`,
        `      <rect x="-40" y="-20" width="80" height="40" rx="5" ry="5" />`,
        `      <g class="label" transform="translate(-25, -10)"><foreignObject width="50" height="20"><div style="white-space:nowrap">API</div></foreignObject></g>`,
        `    </g>`,
        `    <g class="node" id="flowchart-B-1" transform="translate(260, 80)">`,
        `      <polygon points="0,-30 40,0 0,30 -40,0" />`,
        `      <g class="label" transform="translate(-20, -10)"><foreignObject width="40" height="20"><div>Check</div></foreignObject></g>`,
        `    </g>`,
        `    <g class="node" id="flowchart-C-2" transform="translate(400, 80)">`,
        `      <path class="outer-path" d="M -40 -20 L 40 -20 L 40 20 L -40 20 Z" />`,
        `      <g class="label" transform="translate(-20, -10)"><foreignObject width="40" height="20"><div>Custom</div></foreignObject></g>`,
        `    </g>`,
        `  </g>`,
        `</svg>`,
      ].join(""),
    );
    const source = "flowchart LR\n  A[API] --> B{Check}\n  C[Custom]";
    const edgePath = svg.querySelector<SVGPathElement>("path.flowchart-link")!;
    const origEdgeD = edgePath.getAttribute("d");

    applyMermaidLayoutToSvg(svg, source, {
      nodes: {},
      size: { A: [160, 80], B: [120, 90], C: [140, 60] },
    });

    // Rect resized natively keeping rx/ry untouched
    const rectA = svg.querySelector<SVGRectElement>("#flowchart-A-0 rect")!;
    expect(Number(rectA.getAttribute("width"))).toBe(160);
    expect(Number(rectA.getAttribute("height"))).toBe(80);
    expect(rectA.getAttribute("rx")).toBe("5");
    // Label stayed unscaled (translate only, no scale(...))
    const labelA = svg.querySelector<SVGGElement>("#flowchart-A-0 > g.label")!;
    expect(labelA.getAttribute("transform")).not.toContain("scale(");

    // Polygon rescaled vertices around center
    const polyB = svg.querySelector<SVGPolygonElement>("#flowchart-B-1 polygon")!;
    expect(polyB.getAttribute("points")).toBe("0,-45 60,0 0,45 -60,0");

    // Path scaled with non-scaling-stroke so border stays crisp
    const pathC = svg.querySelector<SVGPathElement>("#flowchart-C-2 path.outer-path")!;
    expect(pathC.getAttribute("transform")).toContain("scale(");
    expect(pathC.getAttribute("vector-effect")).toBe("non-scaling-stroke");

    // Connected edge re-routed to the resized node borders even though neither node shifted center
    expect(edgePath.getAttribute("d")).not.toBe(origEdgeD);

    // Resetting size restores original rect, polygon, path, and label cleanly
    applyMermaidLayoutToSvg(svg, source, { nodes: {} });
    expect(Number(rectA.getAttribute("width"))).toBe(80);
    expect(Number(rectA.getAttribute("height"))).toBe(40);
    expect(polyB.getAttribute("points")).toBe("0,-30 40,0 0,30 -40,0");
    expect(pathC.getAttribute("vector-effect")).toBeNull();
  });

  it("computes opposite-edge anchoring, center-symmetric resize, Shift aspect lock, min clamp, and equal-size snap guides", () => {
    const svg = parseSvgEl(buildFlowchartSvg());
    const source = "flowchart LR\n  A[API] --> B[DB]";
    const geom = extractSvgGeometry(svg, source);
    const boxA = geom.nodes.find((n) => n.id === "A")!.box; // 40..120 x 40..80 (80x40, cx=80, cy=60)
    const boxB = geom.nodes.find((n) => n.id === "B")!.box; // 220..300 x 40..80 (80x40)

    // 1. Default SE corner drag pins NW
    const se = computeNodeResize("A", "se", boxA, 40, 20, geom, { snap: false });
    expect(se.size).toEqual([Math.round(boxA.width + 40), Math.round(boxA.height + 20)]);
    expect(se.box.x).toBe(boxA.x);
    expect(se.box.y).toBe(boxA.y);
    expect(se.center).toEqual([Math.round(boxA.cx + 20), Math.round(boxA.cy + 10)]);

    // 2. Alt/Option center-symmetric resize keeps center fixed
    const alt = computeNodeResize("A", "e", boxA, 30, 0, geom, { fromCenter: true, snap: false });
    expect(alt.size).toEqual([Math.round(boxA.width + 60), Math.round(boxA.height)]);
    expect(alt.center).toEqual([Math.round(boxA.cx), Math.round(boxA.cy)]);

    // 3. Shift corner drag locks aspect ratio
    const locked = computeNodeResize("A", "se", boxA, boxA.width, 10, geom, { lockAspect: true, snap: false });
    expect(locked.size).toEqual([Math.round(boxA.width * 2), Math.round(boxA.height * 2)]);

    // 4. Shrinking past floor clamps to MIN_NODE_WIDTH × MIN_NODE_HEIGHT
    const tiny = computeNodeResize("A", "se", boxA, -500, -500, geom, { snap: false });
    expect(tiny.size).toEqual([44, 28]);

    // 5. Snapping detects equal width when matching neighbor B's width
    const wideStart = { x: 40, y: 120, width: 130, height: 40, cx: 105, cy: 140 };
    const matched = computeNodeResize("A", "e", wideStart, boxB.width - 130 + 2, 0, geom, { snap: true });
    expect(matched.size[0]).toBe(Math.round(boxB.width));
    expect(matched.sizeMatches.some((m) => m.axis === "w")).toBe(true);
  });

  it("resizes subgraph outer boxes with centered labels, auto-frames protruding resized members, snaps to sibling subgraphs, and reverses on reset", () => {
    const svg = parseSvgEl(
      [
        `<svg viewBox="0 0 600 320" width="600" height="320">`,
        `  <g class="clusters">`,
        `    <g class="cluster" id="FFI" data-id="FFI">`,
        `      <rect x="20" y="10" width="520" height="120" rx="0" />`,
        `      <g class="cluster-label" transform="translate(180, 16)"><foreignObject width="200" height="20"><div>Top Group</div></foreignObject></g>`,
        `    </g>`,
        `    <g class="cluster" id="SEQLOCK" data-id="SEQLOCK">`,
        `      <rect x="40" y="160" width="460" height="130" rx="0" />`,
        `      <g class="cluster-label" transform="translate(170, 166)"><foreignObject width="200" height="20"><div>Bottom Group</div></foreignObject></g>`,
        `    </g>`,
        `  </g>`,
        `  <g class="nodes">`,
        `    <g class="node" id="flowchart-SHM-0" data-id="SHM" transform="translate(120, 230)">`,
        `      <rect x="-60" y="-25" width="120" height="50" />`,
        `      <g class="label" transform="translate(-50, -10)"><foreignObject width="100" height="20"><div>SHM</div></foreignObject></g>`,
        `    </g>`,
        `  </g>`,
        `</svg>`,
      ].join(""),
    );
    const source = [
      "flowchart LR",
      '  subgraph FFI["Top Group"]',
      "  end",
      '  subgraph SEQLOCK["Bottom Group"]',
      "    SHM[SHM]",
      "  end",
    ].join("\n");

    // 1. Widening SHM past SEQLOCK's left edge automatically expands unresized SEQLOCK to enclose SHM cleanly
    applyMermaidLayoutToSvg(svg, source, { nodes: {}, size: { SHM: [240, 80] } });
    const seqlockRect = svg.querySelector<SVGRectElement>("#SEQLOCK > rect")!;
    expect(Number(seqlockRect.getAttribute("x"))).toBeLessThanOrEqual(-20);

    // 2. Explicit custom cluster bounds apply directly and re-center the cluster-label at its exact top margin (+6)
    applyMermaidLayoutToSvg(svg, source, {
      nodes: {},
      clusters: { SEQLOCK: [20, 150, 520, 160] },
    });
    expect(Number(seqlockRect.getAttribute("x"))).toBe(20);
    expect(Number(seqlockRect.getAttribute("y"))).toBe(150);
    expect(Number(seqlockRect.getAttribute("width"))).toBe(520);
    expect(Number(seqlockRect.getAttribute("height"))).toBe(160);
    const seqlockLabel = svg.querySelector<SVGGElement>("#SEQLOCK > g.cluster-label")!;
    // Original center=270, origLx=170 -> offset=-100; new center=280 -> nextLx=180, nextLy=150+6=156
    expect(seqlockLabel.getAttribute("transform")).toBe("translate(180, 156)");

    // 3. Resizing SEQLOCK narrower than its 200px cluster-label clamps & wraps the foreignObject cleanly inside width - 24
    applyMermaidLayoutToSvg(svg, source, {
      nodes: {},
      clusters: { SEQLOCK: [40, 160, 160, 130] },
    });
    const seqlockFo = svg.querySelector<SVGForeignObjectElement>("#SEQLOCK > g.cluster-label foreignObject")!;
    const seqlockDiv = seqlockFo.querySelector<HTMLElement>("div")!;
    expect(Number(seqlockFo.getAttribute("width"))).toBe(136);
    expect(seqlockDiv.style.whiteSpace).toBe("normal");
    expect(seqlockLabel.getAttribute("transform")).toBe("translate(52, 166)");

    // 4. computeSubgraphResize snaps SEQLOCK's left edge flush with FFI's left edge (x=20)
    applyMermaidLayoutToSvg(svg, source, { nodes: {} });
    const geom = extractSvgGeometry(svg, source);
    const seqBox = geom.subgraphs.find((s) => s.id === "SEQLOCK")!.box;
    const snappedLeft = computeSubgraphResize("SEQLOCK", "w", seqBox, -18, 0, geom, { snap: true });
    expect(snappedLeft.rect[0]).toBe(20);
    expect(snappedLeft.guides.some((g) => g.axis === "x" && g.pos === 20)).toBe(true);

    // 5. Clearing clusters restores original rect, foreignObject width, & label transform cleanly
    expect(Number(seqlockRect.getAttribute("x"))).toBe(40);
    expect(Number(seqlockRect.getAttribute("width"))).toBe(460);
    expect(Number(seqlockFo.getAttribute("width"))).toBe(200);
    expect(seqlockLabel.getAttribute("transform")).toBe("translate(170, 166)");
  });
});
