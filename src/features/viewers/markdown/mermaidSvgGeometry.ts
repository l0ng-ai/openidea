/**
 * Read-only SVG geometry extractor for Mermaid 12.4.1 flowchart diagrams.
 *
 * Extracts node, edge, and subgraph bounding boxes directly from Mermaid's
 * natively rendered SVG (without mutating DOM geometry or emitting custom
 * layout syntax) for interactive hit-testing, connector handles, and marquee selection.
 */
import { parseFlowchart, type EdgePortSide } from "./mermaidVisualModel";

export interface SvgRect {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export interface SvgPoint {
  x: number;
  y: number;
}

export interface SvgNodeGeometry {
  id: string;
  box: SvgRect;
  baseTranslate: [number, number];
  element: SVGGElement;
}

export interface SvgEdgeGeometry {
  index: number;
  from: string;
  to: string;
  start: SvgPoint;
  end: SvgPoint;
  mid: SvgPoint;
  pathD: string;
  pathTransform?: string;
  element: SVGPathElement;
}

export interface SvgSubgraphGeometry {
  id: string;
  box: SvgRect;
  element: SVGGElement;
}

export interface SvgDiagramGeometry {
  viewBox: { x: number; y: number; width: number; height: number };
  nodes: SvgNodeGeometry[];
  edges: SvgEdgeGeometry[];
  subgraphs: SvgSubgraphGeometry[];
}

export function parseTransformTranslate(transform: string | null): [number, number] {
  if (!transform) return [0, 0];
  const m = transform.match(/translate\(\s*([+-]?[\d.]+)(?:[\s,]+([+-]?[\d.]+))?\s*\)/);
  if (!m) return [0, 0];
  const x = Number.parseFloat(m[1]!);
  const y = m[2] !== undefined ? Number.parseFloat(m[2]) : 0;
  return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
}

export function parseViewBox(svg: SVGSVGElement): { x: number; y: number; width: number; height: number } {
  const raw = svg.getAttribute("viewBox");
  if (raw) {
    const nums = raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2]! > 0 && nums[3]! > 0) {
      return { x: nums[0]!, y: nums[1]!, width: nums[2]!, height: nums[3]! };
    }
  }
  const w = Number.parseFloat(svg.getAttribute("width") ?? "") || 400;
  const h = Number.parseFloat(svg.getAttribute("height") ?? "") || 300;
  return { x: 0, y: 0, width: w, height: h };
}

export function extractSvgNodeId(el: Element, knownIds?: ReadonlySet<string>): string | null {
  const dataId = el.getAttribute("data-id")?.trim();
  if (dataId && (!knownIds || knownIds.has(dataId))) return dataId;

  const rawId = (el.getAttribute("id") ?? "").replace(/^c\d+-/, "").replace(/^openidea-mermaid-\d+-/, "");
  if (rawId) {
    const flowMatch = rawId.match(/(?:^|-)flowchart-(.+)-\d+$/);
    if (flowMatch) {
      const candidate = flowMatch[1]!;
      if (!knownIds || knownIds.has(candidate)) return candidate;
    }
    if (knownIds?.has(rawId)) return rawId;
    if (knownIds) {
      for (const known of knownIds) {
        if (rawId === known || rawId.startsWith(`${known}-`) || rawId.endsWith(`-${known}`)) return known;
      }
    }
    if (flowMatch) return flowMatch[1]!;
  }
  return dataId || null;
}

function getCumulativeTranslate(el: Element, stopAt: Element): [number, number] {
  let tx = 0;
  let ty = 0;
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    const [dx, dy] = parseTransformTranslate(cur.getAttribute("transform"));
    tx += dx;
    ty += dy;
    cur = cur.parentElement;
  }
  return [tx, ty];
}

function measureLocalBBox(el: SVGGElement): { x: number; y: number; width: number; height: number } {
  try {
    if (typeof el.getBBox === "function") {
      const b = el.getBBox();
      if (b && b.width > 0 && b.height > 0) {
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    }
  } catch {
    // Detached or hidden SVG in jsdom: fall back to shape attributes.
  }

  // Prefer Mermaid's outer shape element (including v12 Stadium `<g class="outer-path"><path .../></g>`).
  const shapeChild =
    el.querySelector<SVGElement>(":scope > rect, :scope > polygon, :scope > circle, :scope > path") ??
    el.querySelector<SVGElement>(
      ":scope > g.outer-path path, g.label-container path, path.outer-path, rect.label-container, polygon.label-container, circle, path.label-container, rect, polygon",
    );

  if (shapeChild) {
    const [sx, sy] = getCumulativeTranslate(shapeChild, el);
    const tag = shapeChild.localName.toLowerCase();

    if (tag === "rect") {
      const x = (Number.parseFloat(shapeChild.getAttribute("x") ?? "0") || 0) + sx;
      const y = (Number.parseFloat(shapeChild.getAttribute("y") ?? "0") || 0) + sy;
      const width = Number.parseFloat(shapeChild.getAttribute("width") ?? "0") || 0;
      const height = Number.parseFloat(shapeChild.getAttribute("height") ?? "0") || 0;
      if (width > 0 && height > 0) return { x, y, width, height };
    }

    if (tag === "circle") {
      const r = Number.parseFloat(shapeChild.getAttribute("r") ?? "0") || 0;
      const cx = (Number.parseFloat(shapeChild.getAttribute("cx") ?? "0") || 0) + sx;
      const cy = (Number.parseFloat(shapeChild.getAttribute("cy") ?? "0") || 0) + sy;
      if (r > 0) return { x: cx - r, y: cy - r, width: r * 2, height: r * 2 };
    }

    if (tag === "polygon") {
      const coords = (shapeChild.getAttribute("points") ?? "")
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter(Number.isFinite);
      if (coords.length >= 4) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = 0; i + 1 < coords.length; i += 2) {
          minX = Math.min(minX, coords[i]! + sx);
          maxX = Math.max(maxX, coords[i]! + sx);
          minY = Math.min(minY, coords[i + 1]! + sy);
          maxY = Math.max(maxY, coords[i + 1]! + sy);
        }
        if (maxX > minX && maxY > minY) return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      }
    }

    if (tag === "path") {
      const d = shapeChild.getAttribute("d") ?? "";
      const mStart = d.match(/M\s*([+-]?[\d.]+)[\s,]+([+-]?[\d.]+)/);
      if (mStart && (sx !== 0 || sy !== 0) && /[aA]/.test(d)) {
        const w = Math.abs(sx) * 2;
        const h = Math.abs(sy) * 2;
        if (w >= 20 && h >= 16) return { x: sx, y: sy, width: w, height: h };
      }
      if (d && !/[aAhHvVmlcqst]/.test(d)) {
        const nums = d.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g)?.map(Number);
        if (nums && nums.length >= 4) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (let i = 0; i + 1 < nums.length; i += 2) {
            minX = Math.min(minX, nums[i]! + sx);
            maxX = Math.max(maxX, nums[i]! + sx);
            minY = Math.min(minY, nums[i + 1]! + sy);
            maxY = Math.max(maxY, nums[i + 1]! + sy);
          }
          if (maxX > minX && maxY > minY) return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        }
      }
      if (mStart && (sx !== 0 || sy !== 0)) {
        const w = Math.abs(sx) * 2;
        const h = Math.abs(sy) * 2;
        if (w >= 20 && h >= 16) return { x: sx, y: sy, width: w, height: h };
      }
    }
  }

  return { x: -45, y: -20, width: 90, height: 40 };
}

export function getElementSvgBox(el: SVGGElement, svg: SVGSVGElement): SvgRect {
  const local = measureLocalBBox(el);
  const [tx, ty] = getCumulativeTranslate(el, svg);
  const x = local.x + tx;
  const y = local.y + ty;
  return {
    x,
    y,
    width: local.width,
    height: local.height,
    cx: x + local.width / 2,
    cy: y + local.height / 2,
  };
}

export function portPointOfBox(box: SvgRect, side: EdgePortSide): SvgPoint {
  switch (side) {
    case "n":
      return { x: box.cx, y: box.y };
    case "e":
      return { x: box.x + box.width, y: box.cy };
    case "s":
      return { x: box.cx, y: box.y + box.height };
    case "w":
      return { x: box.x, y: box.cy };
  }
}

export function nearestPortSide(box: SvgRect, point: SvgPoint): EdgePortSide {
  const sides: readonly EdgePortSide[] = ["n", "e", "s", "w"];
  let best: EdgePortSide = "e";
  let bestDist = Infinity;
  for (const side of sides) {
    const pt = portPointOfBox(box, side);
    const dist = Math.hypot(point.x - pt.x, point.y - pt.y);
    if (dist < bestDist) {
      bestDist = dist;
      best = side;
    }
  }
  return best;
}

function parsePathEndpoints(d: string): { start: SvgPoint; end: SvgPoint } | null {
  const nums = d.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g)?.map(Number);
  if (!nums || nums.length < 4) return null;
  const start = { x: nums[0]!, y: nums[1]! };
  const end = { x: nums[nums.length - 2]!, y: nums[nums.length - 1]! };
  if (![start.x, start.y, end.x, end.y].every(Number.isFinite)) return null;
  return { start, end };
}

function collectEdgePaths(svg: SVGSVGElement): SVGPathElement[] {
  const direct = [...svg.querySelectorAll<SVGPathElement>("g.edgePaths > path, path.flowchart-link")];
  const seen = new Set<SVGPathElement>();
  const out: SVGPathElement[] = [];
  for (const path of direct) {
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/**
 * Extracts node, edge, and subgraph geometry in SVG root coordinates directly from
 * Mermaid's natively rendered SVG for interactive hit-testing, port handles, and marquee selection.
 */
export function extractSvgGeometry(svg: SVGSVGElement, source: string): SvgDiagramGeometry {
  const viewBox = parseViewBox(svg);
  const model = parseFlowchart(source);
  const knownNodes = new Set(model?.nodes.map((n) => n.id) ?? []);
  const knownSubgraphs = new Set(model?.subgraphs.map((s) => s.id) ?? []);

  const nodes: SvgNodeGeometry[] = [];
  const nodeBoxMap = new Map<string, SvgRect>();

  for (const g of svg.querySelectorAll<SVGGElement>("g.node")) {
    const id = extractSvgNodeId(g, knownNodes.size > 0 ? knownNodes : undefined);
    if (!id || nodeBoxMap.has(id)) continue;
    const box = getElementSvgBox(g, svg);
    nodeBoxMap.set(id, box);
    nodes.push({
      id,
      box,
      baseTranslate: parseTransformTranslate(g.getAttribute("transform")),
      element: g,
    });
  }

  const subgraphs: SvgSubgraphGeometry[] = [];
  for (const g of svg.querySelectorAll<SVGGElement>("g.cluster")) {
    const id = extractSvgNodeId(g, knownSubgraphs.size > 0 ? knownSubgraphs : undefined);
    if (!id) continue;
    subgraphs.push({
      id,
      box: getElementSvgBox(g, svg),
      element: g,
    });
  }

  const edgePaths = collectEdgePaths(svg);
  const edges: SvgEdgeGeometry[] = [];

  for (let i = 0; i < edgePaths.length; i++) {
    const path = edgePaths[i]!;
    const modelEdge = model?.edges[i];
    const from = modelEdge?.from ?? "";
    const to = modelEdge?.to ?? "";
    const fromBox = from ? nodeBoxMap.get(from) : undefined;
    const toBox = to ? nodeBoxMap.get(to) : undefined;
    const rawD = path.getAttribute("d") ?? "";

    const [pathTx, pathTy] = getCumulativeTranslate(path, svg);
    const pathTransform =
      Math.abs(pathTx) > 0.05 || Math.abs(pathTy) > 0.05
        ? `translate(${Number(pathTx.toFixed(1))}, ${Number(pathTy.toFixed(1))})`
        : undefined;
    const endpoints = parsePathEndpoints(rawD);
    let start: SvgPoint;
    let end: SvgPoint;
    if (endpoints) {
      start = { x: endpoints.start.x + pathTx, y: endpoints.start.y + pathTy };
      end = { x: endpoints.end.x + pathTx, y: endpoints.end.y + pathTy };
    } else if (fromBox && toBox) {
      start = { x: fromBox.cx, y: fromBox.cy };
      end = { x: toBox.cx, y: toBox.cy };
    } else {
      continue;
    }

    let sampled: SvgPoint | null = null;
    try {
      if (typeof path.getTotalLength === "function" && typeof path.getPointAtLength === "function") {
        const total = path.getTotalLength();
        if (total > 0) {
          const pt = path.getPointAtLength(total / 2);
          if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            sampled = { x: pt.x + pathTx, y: pt.y + pathTy };
          }
        }
      }
    } catch {
      // Fallback to geometric midpoint.
    }
    const mid = sampled ?? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    const pathD = rawD || `M ${start.x} ${start.y} L ${end.x} ${end.y}`;

    edges.push({
      index: i,
      from,
      to,
      start,
      end,
      mid,
      pathD,
      ...(pathTransform ? { pathTransform } : {}),
      element: path,
    });
  }

  return { viewBox, nodes, edges, subgraphs };
}
