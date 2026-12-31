import { describe, expect, it } from "vitest";
import {
  extractSvgGeometry,
  extractSvgNodeId,
  nearestPortSide,
  parseTransformTranslate,
  parseViewBox,
  portPointOfBox,
} from "./mermaidSvgGeometry";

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

describe("mermaidSvgGeometry read-only SVG geometry extraction", () => {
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

  it("extracts viewBox, node boxes, edge geometry, and subgraphs without mutating the SVG DOM", () => {
    const source = "flowchart LR\n  A[API] -->|ok| B[DB]\n  subgraph sg1 [Core]\n    A\n  end";
    const markup = buildFlowchartSvg();
    const svg = parseSvgEl(markup);
    const beforeHtml = svg.outerHTML;

    const geom = extractSvgGeometry(svg, source);
    expect(parseViewBox(svg)).toEqual({ x: 0, y: 0, width: 360, height: 140 });
    expect(parseTransformTranslate("translate(60, 60)")).toEqual([60, 60]);
    expect(geom.nodes.map((n) => n.id)).toEqual(["A", "B"]);
    expect(geom.nodes[0]?.box).toEqual({ x: 20, y: 40, width: 80, height: 40, cx: 60, cy: 60 });
    expect(geom.edges).toHaveLength(1);
    expect(geom.edges[0]).toMatchObject({
      index: 0,
      from: "A",
      to: "B",
      start: { x: 110, y: 60 },
      end: { x: 210, y: 60 },
      mid: { x: 160, y: 60 },
    });
    expect(geom.subgraphs.map((s) => s.id)).toEqual(["sg1"]);
    expect(svg.outerHTML).toBe(beforeHtml);
  });

  it("accounts for child shape transforms on Mermaid v12 diamond polygons and cylinder paths in detached SVGs", () => {
    const source = "flowchart LR\n  Auth{Auth} --> DB[(DB)]";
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
    const geom = extractSvgGeometry(svg, source);
    const authBox = geom.nodes.find((n) => n.id === "Auth")!.box;
    expect(authBox.x).toBe(60);
    expect(authBox.x + authBox.width).toBe(180);
  });

  it("computes connector handle points and nearest sides from node bounds", () => {
    const box = { x: 20, y: 40, width: 80, height: 40, cx: 60, cy: 60 };
    expect(portPointOfBox(box, "n")).toEqual({ x: 60, y: 40 });
    expect(portPointOfBox(box, "e")).toEqual({ x: 100, y: 60 });
    expect(portPointOfBox(box, "s")).toEqual({ x: 60, y: 80 });
    expect(portPointOfBox(box, "w")).toEqual({ x: 20, y: 60 });
    expect(nearestPortSide(box, { x: 62, y: 30 })).toBe("n");
    expect(nearestPortSide(box, { x: 120, y: 62 })).toBe("e");
    expect(nearestPortSide(box, { x: 58, y: 95 })).toBe("s");
    expect(nearestPortSide(box, { x: 5, y: 58 })).toBe("w");
  });
});
