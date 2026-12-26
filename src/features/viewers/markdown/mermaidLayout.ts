/**
 * Shared SVG geometry extractor, alignment snap-guide calculator, and
 * `%% openidea-layout:` post-processor for Mermaid diagrams.
 *
 * Used both by `mermaid.ts` (Preview Only, Split, Live Preview, Export HTML)
 * and by `MermaidVisualEditor.tsx` (60fps live drag previews, port anchors,
 * edge bend handles, and marquee hit-testing).
 */
import {
  hasMermaidLayout,
  normalizeEdgeLayout,
  parseFlowchart,
  parseMermaidLayout,
  type EdgePortSide,
  type EdgeRouteStyle,
  type FlowchartModel,
  type MermaidEdgeLayout,
  type MermaidLayoutData,
} from "./mermaidVisualModel";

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
  control: SvgPoint;
  end: SvgPoint;
  mid: SvgPoint;
  pathD: string;
  route: EdgeRouteStyle;
  fromPort?: EdgePortSide;
  toPort?: EdgePortSide;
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

export interface SnapGuide {
  axis: "x" | "y";
  pos: number;
  from: number;
  to: number;
}

const ORIG_TRANSFORM_ATTR = "data-openidea-orig-transform";
const ORIG_PATH_ATTR = "data-openidea-orig-d";
const ORIG_VIEWBOX_ATTR = "data-openidea-orig-viewbox";
const ORIG_MAX_WIDTH_ATTR = "data-openidea-orig-max-width";

export function parseTransformTranslate(transform: string | null): [number, number] {
  if (!transform) return [0, 0];
  const m = transform.match(/translate\(\s*([+-]?[\d.]+)(?:[\s,]+([+-]?[\d.]+))?\s*\)/);
  if (!m) return [0, 0];
  const x = Number.parseFloat(m[1]!);
  const y = m[2] !== undefined ? Number.parseFloat(m[2]) : 0;
  return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
}

function replaceTransformTranslate(transform: string | null, tx: number, ty: number): string {
  const rounded = `translate(${Number(tx.toFixed(1))}, ${Number(ty.toFixed(1))})`;
  if (!transform || !transform.trim()) return rounded;
  if (/translate\([^)]*\)/.test(transform)) {
    return transform.replace(/translate\([^)]*\)/, rounded);
  }
  return `${rounded} ${transform}`;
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

  // Prefer Mermaid's outer shape element (not nested label placeholder rects).
  const shapeChild =
    el.querySelector<SVGElement>(":scope > rect, :scope > polygon, :scope > circle, :scope > path") ??
    el.querySelector<SVGElement>(
      "rect.label-container, polygon.label-container, circle, path.label-container, rect, polygon",
    );

  if (shapeChild) {
    const [sx, sy] = parseTransformTranslate(shapeChild.getAttribute("transform"));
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
      // Mermaid draws cylinders (`[(DB)]`) and stadiums as `<path transform="translate(-w/2, -h/2)" d="M0,...">`.
      const d = shapeChild.getAttribute("d") ?? "";
      const mStart = d.match(/M\s*([+-]?[\d.]+)[\s,]+([+-]?[\d.]+)/);
      if (mStart && (sx !== 0 || sy !== 0)) {
        const w = Math.abs(sx) * 2;
        const h = Math.abs(sy) * 2;
        if (w >= 20 && h >= 16) return { x: sx, y: sy, width: w, height: h };
      }
    }
  }

  return { x: -45, y: -20, width: 90, height: 40 };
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

export function computeRectAnchor(box: SvgRect, toward: SvgPoint): SvgPoint {
  const dx = toward.x - box.cx;
  const dy = toward.y - box.cy;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: box.cx, y: box.cy };
  const halfW = Math.max(box.width / 2, 1);
  const halfH = Math.max(box.height / 2, 1);
  const scale = 1 / Math.max(Math.abs(dx) / halfW, Math.abs(dy) / halfH);
  return {
    x: box.cx + dx * scale,
    y: box.cy + dy * scale,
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

function defaultPortPair(fromBox: SvgRect, toBox: SvgRect): [EdgePortSide, EdgePortSide] {
  const dx = toBox.cx - fromBox.cx;
  const dy = toBox.cy - fromBox.cy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ["e", "w"] : ["w", "e"];
  }
  return dy >= 0 ? ["s", "n"] : ["n", "s"];
}

export interface RoutedEdgeResult {
  d: string;
  start: SvgPoint;
  end: SvgPoint;
  control: SvgPoint;
  mid: SvgPoint;
  points: SvgPoint[];
}

export function buildRoutedEdgePath(
  fromBox: SvgRect,
  toBox: SvgRect,
  edgeLayout: MermaidEdgeLayout | null,
  selfLoop: boolean,
): RoutedEdgeResult {
  const route = edgeLayout?.route ?? "curved";
  const [defaultFromSide, defaultToSide] = defaultPortPair(fromBox, toBox);
  const customBend = edgeLayout?.bend ? { x: edgeLayout.bend[0], y: edgeLayout.bend[1] } : null;

  if (route === "straight") {
    const start = edgeLayout?.fromPort
      ? portPointOfBox(fromBox, edgeLayout.fromPort)
      : computeRectAnchor(fromBox, { x: toBox.cx, y: toBox.cy });
    const end = edgeLayout?.toPort
      ? portPointOfBox(toBox, edgeLayout.toPort)
      : computeRectAnchor(toBox, { x: fromBox.cx, y: fromBox.cy });
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    return {
      d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
      start,
      end,
      control: mid,
      mid,
      points: [start, end],
    };
  }

  if (route === "elbow") {
    const fromSide = edgeLayout?.fromPort ?? defaultFromSide;
    const toSide = edgeLayout?.toPort ?? defaultToSide;
    const start = portPointOfBox(fromBox, fromSide);
    const end = portPointOfBox(toBox, toSide);
    const fromHoriz = fromSide === "e" || fromSide === "w";
    const toHoriz = toSide === "e" || toSide === "w";
    let pts: SvgPoint[];
    let control: SvgPoint;
    if (fromHoriz && toHoriz) {
      const midX = customBend ? customBend.x : (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      pts = [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end];
      control = { x: midX, y: midY };
    } else if (!fromHoriz && !toHoriz) {
      const midY = customBend ? customBend.y : (start.y + end.y) / 2;
      const midX = (start.x + end.x) / 2;
      pts = [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
      control = { x: midX, y: midY };
    } else if (fromHoriz) {
      const corner = customBend ?? { x: end.x, y: start.y };
      pts = customBend
        ? [start, { x: corner.x, y: start.y }, { x: corner.x, y: corner.y }, { x: end.x, y: corner.y }, end]
        : [start, { x: end.x, y: start.y }, end];
      control = corner;
    } else {
      const corner = customBend ?? { x: start.x, y: end.y };
      pts = customBend
        ? [start, { x: start.x, y: corner.y }, { x: corner.x, y: corner.y }, { x: corner.x, y: end.y }, end]
        : [start, { x: start.x, y: end.y }, end];
      control = corner;
    }
    const d = pts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    return { d, start, end, control, mid: control, points: pts };
  }

  // Curved (quadratic Bézier)
  const ctrl: SvgPoint = customBend
    ? customBend
    : selfLoop
      ? { x: fromBox.cx + fromBox.width * 0.85, y: fromBox.cy - fromBox.height * 0.85 }
      : { x: (fromBox.cx + toBox.cx) / 2, y: (fromBox.cy + toBox.cy) / 2 };
  const start = edgeLayout?.fromPort ? portPointOfBox(fromBox, edgeLayout.fromPort) : computeRectAnchor(fromBox, ctrl);
  const end = edgeLayout?.toPort ? portPointOfBox(toBox, edgeLayout.toPort) : computeRectAnchor(toBox, ctrl);
  const mid = quadPointAtHalf(start, ctrl, end);
  return {
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    start,
    end,
    control: ctrl,
    mid,
    points: [start, ctrl, end],
  };
}

function parsePathEndpoints(d: string): { start: SvgPoint; end: SvgPoint } | null {
  const nums = d.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g)?.map(Number);
  if (!nums || nums.length < 4) return null;
  const start = { x: nums[0]!, y: nums[1]! };
  const end = { x: nums[nums.length - 2]!, y: nums[nums.length - 1]! };
  if (![start.x, start.y, end.x, end.y].every(Number.isFinite)) return null;
  return { start, end };
}

function quadPointAtHalf(p0: SvgPoint, ctrl: SvgPoint, p1: SvgPoint): SvgPoint {
  return {
    x: 0.25 * p0.x + 0.5 * ctrl.x + 0.25 * p1.x,
    y: 0.25 * p0.y + 0.5 * ctrl.y + 0.25 * p1.y,
  };
}

function collectEdgePaths(svg: SVGSVGElement): SVGPathElement[] {
  const direct = [...svg.querySelectorAll<SVGPathElement>("g.edgePaths > path, path.flowchart-link")];
  // Deduplicate while preserving DOM order.
  const seen = new Set<SVGPathElement>();
  const out: SVGPathElement[] = [];
  for (const path of direct) {
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

function collectEdgeLabels(svg: SVGSVGElement): SVGGElement[] {
  return [...svg.querySelectorAll<SVGGElement>("g.edgeLabels > g.edgeLabel, g.edgeLabel")].filter(
    (el, idx, arr) => arr.indexOf(el) === idx,
  );
}

/**
 * Applies `%% openidea-layout:` offsets (node positions & edge bend control points)
 * to a rendered Mermaid flowchart SVG in place. Idempotent across repeated calls.
 */
export function applyMermaidLayoutToSvg(
  svg: SVGSVGElement,
  source: string,
  layoutOverride?: MermaidLayoutData,
): boolean {
  const layout = layoutOverride ?? parseMermaidLayout(source);
  const hasOverrides =
    Object.keys(layout.nodes).length > 0 || (layout.edges ? Object.keys(layout.edges).length > 0 : false);
  const model: FlowchartModel | null = parseFlowchart(source);
  if (!model) return false;

  const knownNodeIds = new Set(model.nodes.map((n) => n.id));
  const nodeGroups = [...svg.querySelectorAll<SVGGElement>("g.node")];
  const nodeById = new Map<string, SVGGElement>();

  for (const g of nodeGroups) {
    const id = extractSvgNodeId(g, knownNodeIds);
    if (!id) continue;
    nodeById.set(id, g);
    g.setAttribute("data-openidea-node-id", id);
    if (!g.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      g.setAttribute(ORIG_TRANSFORM_ATTR, g.getAttribute("transform") ?? "");
    }
    const origTransform = g.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";
    const [baseX, baseY] = parseTransformTranslate(origTransform);
    const delta = layout.nodes[id];
    if (delta && (delta[0] !== 0 || delta[1] !== 0)) {
      g.setAttribute("transform", replaceTransformTranslate(origTransform, baseX + delta[0], baseY + delta[1]));
      g.setAttribute("data-openidea-offset", `${delta[0]},${delta[1]}`);
    } else {
      g.setAttribute("transform", origTransform);
      g.removeAttribute("data-openidea-offset");
    }
  }

  // Record original viewBox and max-width before any expansion.
  if (!svg.hasAttribute(ORIG_VIEWBOX_ATTR)) {
    const vb = parseViewBox(svg);
    svg.setAttribute(ORIG_VIEWBOX_ATTR, `${vb.x} ${vb.y} ${vb.width} ${vb.height}`);
  }
  if (!svg.hasAttribute(ORIG_MAX_WIDTH_ATTR)) {
    svg.setAttribute(ORIG_MAX_WIDTH_ATTR, svg.style.maxWidth);
  }

  const edgePaths = collectEdgePaths(svg);
  const edgeLabels = collectEdgeLabels(svg);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const includeRect = (r: SvgRect) => {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  };
  const includePoint = (p: SvgPoint) => {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };

  for (const [, g] of nodeById) {
    includeRect(getElementSvgBox(g, svg));
  }

  for (let i = 0; i < edgePaths.length; i++) {
    const path = edgePaths[i]!;
    path.setAttribute("data-openidea-edge-index", String(i));
    if (!path.hasAttribute(ORIG_PATH_ATTR)) {
      path.setAttribute(ORIG_PATH_ATTR, path.getAttribute("d") ?? "");
    }
    const edge = model.edges[i];
    if (!edge) continue;
    const fromEl = nodeById.get(edge.from);
    const toEl = nodeById.get(edge.to);
    const fromMoved = Boolean(layout.nodes[edge.from]);
    const toMoved = Boolean(layout.nodes[edge.to]);
    const customEdgeLayout = normalizeEdgeLayout(layout.edges?.[String(i)]);

    const labelEl = edgeLabels[i];
    if (labelEl && !labelEl.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      labelEl.setAttribute(ORIG_TRANSFORM_ATTR, labelEl.getAttribute("transform") ?? "");
    }

    if ((fromMoved || toMoved || customEdgeLayout) && fromEl && toEl) {
      const fromBox = getElementSvgBox(fromEl, svg);
      const toBox = getElementSvgBox(toEl, svg);
      const routed = buildRoutedEdgePath(fromBox, toBox, customEdgeLayout, edge.from === edge.to);
      path.setAttribute("d", routed.d);
      for (const p of routed.points) includePoint(p);

      if (labelEl) {
        const origLabelTransform = labelEl.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";
        labelEl.setAttribute("transform", replaceTransformTranslate(origLabelTransform, routed.mid.x, routed.mid.y));
      }
    } else {
      path.setAttribute("d", path.getAttribute(ORIG_PATH_ATTR) ?? "");
      if (labelEl) {
        labelEl.setAttribute("transform", labelEl.getAttribute(ORIG_TRANSFORM_ATTR) ?? "");
      }
    }
  }

  // Restore or expand viewBox so moved nodes and bends never clip.
  const origVbNums = (svg.getAttribute(ORIG_VIEWBOX_ATTR) ?? "").trim().split(/\s+/).map(Number);
  if (origVbNums.length === 4 && origVbNums.every(Number.isFinite)) {
    const origX = origVbNums[0]!;
    const origY = origVbNums[1]!;
    const origW = origVbNums[2]!;
    const origH = origVbNums[3]!;
    if (!hasOverrides || !Number.isFinite(minX)) {
      svg.setAttribute("viewBox", `${origX} ${origY} ${origW} ${origH}`);
      svg.style.maxWidth = svg.getAttribute(ORIG_MAX_WIDTH_ATTR) ?? "";
    } else {
      const pad = 28;
      const nextX = Math.min(origX, Math.floor(minX - pad));
      const nextY = Math.min(origY, Math.floor(minY - pad));
      const nextRight = Math.max(origX + origW, Math.ceil(maxX + pad));
      const nextBottom = Math.max(origY + origH, Math.ceil(maxY + pad));
      const nextW = Math.max(origW, nextRight - nextX);
      const nextH = Math.max(origH, nextBottom - nextY);
      svg.setAttribute("viewBox", `${nextX} ${nextY} ${nextW} ${nextH}`);
      if (nextW > origW) {
        svg.style.maxWidth = `${nextW}px`;
      }
    }
  }

  return hasOverrides;
}

export function shouldApplyMermaidLayout(source: string): boolean {
  return hasMermaidLayout(source);
}

/**
 * Extracts node, edge, and subgraph geometry in SVG root coordinates for
 * interactive hit-testing, port handles, edge bends, snap guides, and marquee selection.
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
    const orig = g.getAttribute(ORIG_TRANSFORM_ATTR) ?? g.getAttribute("transform");
    const box = getElementSvgBox(g, svg);
    nodeBoxMap.set(id, box);
    nodes.push({
      id,
      box,
      baseTranslate: parseTransformTranslate(orig),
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

  const layout = parseMermaidLayout(source);
  const edgePaths = collectEdgePaths(svg);
  const edges: SvgEdgeGeometry[] = [];

  for (let i = 0; i < edgePaths.length; i++) {
    const path = edgePaths[i]!;
    const modelEdge = model?.edges[i];
    const from = modelEdge?.from ?? "";
    const to = modelEdge?.to ?? "";
    const fromBox = from ? nodeBoxMap.get(from) : undefined;
    const toBox = to ? nodeBoxMap.get(to) : undefined;
    const customEdgeLayout = normalizeEdgeLayout(layout.edges?.[String(i)]);
    const route: EdgeRouteStyle = customEdgeLayout?.route ?? "auto";
    const rawD = path.getAttribute("d") ?? "";

    let start: SvgPoint;
    let end: SvgPoint;
    let control: SvgPoint;
    let mid: SvgPoint;
    let pathD = rawD;

    if (customEdgeLayout && fromBox && toBox) {
      const routed = buildRoutedEdgePath(fromBox, toBox, customEdgeLayout, from === to);
      start = routed.start;
      end = routed.end;
      control = routed.control;
      mid = routed.mid;
      pathD = routed.d;
    } else {
      const endpoints = parsePathEndpoints(rawD);
      if (endpoints) {
        start = endpoints.start;
        end = endpoints.end;
      } else if (fromBox && toBox) {
        start = { x: fromBox.cx, y: fromBox.cy };
        end = { x: toBox.cx, y: toBox.cy };
      } else {
        continue;
      }
      // Sample true midpoint on real SVG paths when available.
      let sampled: SvgPoint | null = null;
      try {
        if (typeof path.getTotalLength === "function" && typeof path.getPointAtLength === "function") {
          const total = path.getTotalLength();
          if (total > 0) {
            const pt = path.getPointAtLength(total / 2);
            if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) sampled = { x: pt.x, y: pt.y };
          }
        }
      } catch {
        // Fallback to geometric midpoint.
      }
      mid = sampled ?? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
      control = mid;
      if (!pathD) pathD = `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`;
    }

    edges.push({
      index: i,
      from,
      to,
      start,
      control,
      end,
      mid,
      pathD,
      route,
      fromPort: customEdgeLayout?.fromPort,
      toPort: customEdgeLayout?.toPort,
      element: path,
    });
  }

  return { viewBox, nodes, edges, subgraphs };
}

/**
 * Computes Excalidraw-style magnetic snap guides when dragging node(s) by `(deltaX, deltaY)`
 * relative to their drag-start bounding box.
 */
export function computeSnapGuides(
  movingIds: ReadonlySet<string>,
  deltaX: number,
  deltaY: number,
  geometry: SvgDiagramGeometry,
  threshold = 6,
): { dx: number; dy: number; guides: SnapGuide[] } {
  const moving = geometry.nodes.filter((n) => movingIds.has(n.id));
  const others = geometry.nodes.filter((n) => !movingIds.has(n.id));
  if (moving.length === 0 || others.length === 0) return { dx: deltaX, dy: deltaY, guides: [] };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of moving) {
    minX = Math.min(minX, n.box.x + deltaX);
    minY = Math.min(minY, n.box.y + deltaY);
    maxX = Math.max(maxX, n.box.x + n.box.width + deltaX);
    maxY = Math.max(maxY, n.box.y + n.box.height + deltaY);
  }
  const candCx = (minX + maxX) / 2;
  const candCy = (minY + maxY) / 2;

  let bestDx = 0;
  let bestDistX = threshold + 1;
  let bestGuideX: SnapGuide | null = null;

  let bestDy = 0;
  let bestDistY = threshold + 1;
  let bestGuideY: SnapGuide | null = null;

  const candXs = [candCx, minX, maxX];
  const candYs = [candCy, minY, maxY];

  for (const other of others) {
    const oXs = [other.box.cx, other.box.x, other.box.x + other.box.width];
    for (const cx of candXs) {
      for (const ox of oXs) {
        const dist = Math.abs(ox - cx);
        if (dist <= threshold && dist < bestDistX) {
          bestDistX = dist;
          bestDx = ox - cx;
          bestGuideX = {
            axis: "x",
            pos: ox,
            from: Math.min(minY, other.box.y) - 16,
            to: Math.max(maxY, other.box.y + other.box.height) + 16,
          };
        }
      }
    }

    const oYs = [other.box.cy, other.box.y, other.box.y + other.box.height];
    for (const cy of candYs) {
      for (const oy of oYs) {
        const dist = Math.abs(oy - cy);
        if (dist <= threshold && dist < bestDistY) {
          bestDistY = dist;
          bestDy = oy - cy;
          bestGuideY = {
            axis: "y",
            pos: oy,
            from: Math.min(minX, other.box.x) - 16,
            to: Math.max(maxX, other.box.x + other.box.width) + 16,
          };
        }
      }
    }
  }

  const guides: SnapGuide[] = [];
  if (bestGuideX) guides.push(bestGuideX);
  if (bestGuideY) guides.push(bestGuideY);
  return { dx: deltaX + bestDx, dy: deltaY + bestDy, guides };
}
