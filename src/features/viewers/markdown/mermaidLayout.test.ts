import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMermaidLayoutToSvg,
  computeSnapGuides,
  extractSvgGeometry,
  extractSvgNodeId,
  parseViewBox,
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
});
