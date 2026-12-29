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
  pathTransform?: string;
  route: EdgeRouteStyle;
  elbowAxis?: "x" | "y" | "both";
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
const ORIG_BBOX_ATTR = "data-openidea-orig-bbox";
const APPLIED_SIZE_ATTR = "data-openidea-size";
const ORIG_RECT_ATTR = "data-openidea-orig-rect";
const ORIG_POINTS_ATTR = "data-openidea-orig-points";
const ORIG_CIRCLE_ATTR = "data-openidea-orig-circle";
const ORIG_SHAPE_TRANSFORM_ATTR = "data-openidea-orig-shape-transform";
const ORIG_VECTOR_EFFECT_ATTR = "data-openidea-orig-vector-effect";
const ORIG_LABEL_TRANSFORM_ATTR = "data-openidea-orig-label-transform";
const ORIG_FO_ATTR = "data-openidea-orig-fo";
const ORIG_DIV_STYLE_ATTR = "data-openidea-orig-div-style";
const ORIG_CLUSTER_LABEL_TRANSFORM_ATTR = "data-openidea-orig-cluster-label-transform";
const APPLIED_CLUSTER_RECT_ATTR = "data-openidea-cluster-rect";

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const MIN_NODE_WIDTH = 44;
export const MIN_NODE_HEIGHT = 28;
export const MIN_CLUSTER_WIDTH = 80;
export const MIN_CLUSTER_HEIGHT = 60;

export interface SizeMatchGuide {
  axis: "w" | "h";
  value: number;
  targetBox: SvgRect;
  matchBox: SvgRect;
}

export interface ResizeNodeResult {
  box: SvgRect;
  size: [number, number];
  center: [number, number];
  guides: SnapGuide[];
  sizeMatches: SizeMatchGuide[];
}

export interface ResizeSubgraphResult {
  box: SvgRect;
  rect: [number, number, number, number];
  size: [number, number];
  guides: SnapGuide[];
  sizeMatches: SizeMatchGuide[];
}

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

function parseNumberTuple(raw: string | null, expectedLen: number): number[] | null {
  if (!raw) return null;
  const nums = raw.split(",").map(Number);
  if (nums.length !== expectedLen || !nums.every(Number.isFinite)) return null;
  return nums;
}

function measureLocalBBox(el: SVGGElement): { x: number; y: number; width: number; height: number } {
  // When an explicit custom size is applied, report the exact resized shape bounds around its original local center
  // so selection chrome, ports, and edge anchors stay locked to the border across browsers and jsdom.
  const applied = parseNumberTuple(el.getAttribute(APPLIED_SIZE_ATTR), 2);
  const origBox = parseNumberTuple(el.getAttribute(ORIG_BBOX_ATTR), 4);
  if (applied && origBox && applied[0]! > 0 && applied[1]! > 0) {
    const cx = origBox[0]! + origBox[2]! / 2;
    const cy = origBox[1]! + origBox[3]! / 2;
    return { x: cx - applied[0]! / 2, y: cy - applied[1]! / 2, width: applied[0]!, height: applied[1]! };
  }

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
      // Mermaid draws cylinders (`[(DB)]`) as `<path transform="translate(-w/2, -h/2)" d="M0,... a...">`.
      const mStart = d.match(/M\s*([+-]?[\d.]+)[\s,]+([+-]?[\d.]+)/);
      if (mStart && (sx !== 0 || sy !== 0) && /[aA]/.test(d)) {
        const w = Math.abs(sx) * 2;
        const h = Math.abs(sy) * 2;
        if (w >= 20 && h >= 16) return { x: sx, y: sy, width: w, height: h };
      }
      // Mermaid v12 Stadiums (`([...])`) and custom bezier/line paths use absolute M/L/C/Q/S/T coordinate pairs.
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
  const clusterRect = parseNumberTuple(el.getAttribute(APPLIED_CLUSTER_RECT_ATTR), 4);
  if (clusterRect && clusterRect[2]! > 0 && clusterRect[3]! > 0) {
    const [x, y, width, height] = clusterRect as [number, number, number, number];
    return { x, y, width, height, cx: x + width / 2, cy: y + height / 2 };
  }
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

function portNormal(side: EdgePortSide): SvgPoint {
  switch (side) {
    case "n":
      return { x: 0, y: -1 };
    case "e":
      return { x: 1, y: 0 };
    case "s":
      return { x: 0, y: 1 };
    case "w":
      return { x: -1, y: 0 };
  }
}

function defaultPortPair(fromBox: SvgRect, toBox: SvgRect): [EdgePortSide, EdgePortSide] {
  const dx = toBox.cx - fromBox.cx;
  const dy = toBox.cy - fromBox.cy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ["e", "w"] : ["w", "e"];
  }
  return dy >= 0 ? ["s", "n"] : ["n", "s"];
}

export interface RoutedEdgeInsets {
  start?: number;
  end?: number;
}

export interface RoutedEdgeResult {
  d: string;
  start: SvgPoint;
  end: SvgPoint;
  control: SvgPoint;
  mid: SvgPoint;
  points: SvgPoint[];
  elbowAxis?: "x" | "y" | "both";
}

function pullPointAlong(anchor: SvgPoint, toward: SvgPoint, inset: number, maxFraction = 0.45): SvgPoint {
  if (inset <= 0) return anchor;
  const dx = toward.x - anchor.x;
  const dy = toward.y - anchor.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return anchor;
  const d = Math.min(inset, Math.max(0, Math.min(len * maxFraction, len - 1)));
  return {
    x: anchor.x + (dx / len) * d,
    y: anchor.y + (dy / len) * d,
  };
}

/**
 * Measures how far a node's outer border stroke extends past its geometric bbox edge (`strokeWidth / 2`).
 * Reads inline `style` / `stroke-width` first so it works identically in detached SVG fragments.
 */
function measureNodeStrokeHalf(el: SVGGElement): number {
  const shape =
    el.querySelector<SVGElement>(":scope > rect, :scope > polygon, :scope > circle, :scope > path") ??
    el.querySelector<SVGElement>(
      ":scope > g.outer-path path, g.label-container path, path.outer-path, rect.label-container, polygon.label-container, circle, path.label-container, rect, polygon",
    );
  if (!shape) return 0.5;
  const styleAttr = shape.getAttribute("style") ?? "";
  const styleMatch = styleAttr.match(/stroke-width\s*:\s*([+-]?[\d.]+)/i);
  if (styleMatch) {
    const w = Number.parseFloat(styleMatch[1]!);
    if (Number.isFinite(w) && w > 0) return w / 2;
  }
  const attrW = Number.parseFloat(shape.getAttribute("stroke-width") ?? "");
  if (Number.isFinite(attrW) && attrW > 0) return attrW / 2;
  if (shape.isConnected && typeof getComputedStyle === "function") {
    const comp = Number.parseFloat(getComputedStyle(shape).strokeWidth);
    if (Number.isFinite(comp) && comp > 0) return comp / 2;
  }
  return 0.5;
}

/**
 * Measures how far a Mermaid SVG `<marker>` projects past the path endpoint in SVG user units.
 * E.g. Mermaid v12 `pointEnd` has `viewBox="0 0 10 10" refX="5" markerWidth="8"`, so 4px of the
 * arrowhead extends forward past the path end — without pulling the path back by this overhang,
 * `g.nodes` (painted above `g.edgePaths`) buries the front half of the arrowhead.
 */
export function measureMarkerOverhang(
  svg: SVGSVGElement,
  path: SVGPathElement,
  attr: "marker-start" | "marker-end",
): number {
  const raw = path.getAttribute(attr)?.trim();
  if (!raw) return 0;
  const idMatch = raw.match(/#([^)"'\s]+)/);
  if (idMatch) {
    const markerId = idMatch[1]!;
    const marker = [...svg.querySelectorAll("marker")].find((m) => m.getAttribute("id") === markerId);
    if (marker) {
      const vbParts = (marker.getAttribute("viewBox") ?? "")
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      const refX = Number.parseFloat(marker.getAttribute("refX") ?? "");
      const markerWidth = Number.parseFloat(marker.getAttribute("markerWidth") ?? "");
      if (
        vbParts.length === 4 &&
        vbParts.every(Number.isFinite) &&
        vbParts[2]! > 0 &&
        Number.isFinite(refX) &&
        Number.isFinite(markerWidth) &&
        markerWidth > 0
      ) {
        const minX = vbParts[0]!;
        const vbW = vbParts[2]!;
        const scale = markerWidth / vbW;
        if (attr === "marker-end") {
          return Math.max(0, (minX + vbW - refX) * scale);
        }
        return Math.max(0, (refX - minX) * scale);
      }
    }
  }
  if (attr === "marker-end" && /pointEnd(?!-margin)/i.test(raw)) return 4;
  if (attr === "marker-start" && /pointStart(?!-margin)/i.test(raw)) return 4;
  return 0;
}

/** Builds an SVG path for an orthogonal polyline with smooth quadratic corner fillets (Lucidchart/Mermaid elbow look). */
export function buildRoundedPolylinePath(pts: readonly SvgPoint[], radius = 8): string {
  if (pts.length === 0) return "";
  const first = pts[0]!;
  if (pts.length === 1) return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  const segs: string[] = [`M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const curr = pts[i]!;
    const next = pts[i + 1]!;
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const cross = Math.abs(dx1 * dy2 - dy1 * dx2);
    if (len1 < 1 || len2 < 1 || cross < 0.5 || radius <= 0) {
      segs.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`);
      continue;
    }
    const r = Math.min(radius, len1 / 2, len2 / 2);
    const inX = curr.x - (dx1 / len1) * r;
    const inY = curr.y - (dy1 / len1) * r;
    const outX = curr.x + (dx2 / len2) * r;
    const outY = curr.y + (dy2 / len2) * r;
    segs.push(`L ${inX.toFixed(1)} ${inY.toFixed(1)}`);
    segs.push(`Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${outX.toFixed(1)} ${outY.toFixed(1)}`);
  }
  const last = pts[pts.length - 1]!;
  segs.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`);
  return segs.join(" ");
}

export function buildRoutedEdgePath(
  fromBox: SvgRect,
  toBox: SvgRect,
  edgeLayout: MermaidEdgeLayout | null,
  selfLoop: boolean,
  insets?: RoutedEdgeInsets,
): RoutedEdgeResult {
  const route = edgeLayout?.route ?? "curved";
  const [defaultFromSide, defaultToSide] = defaultPortPair(fromBox, toBox);
  const customBend = edgeLayout?.bend ? { x: edgeLayout.bend[0], y: edgeLayout.bend[1] } : null;
  const startInset = Math.max(0, insets?.start ?? 0);
  const endInset = Math.max(0, insets?.end ?? 0);

  if (route === "straight") {
    const start = edgeLayout?.fromPort
      ? portPointOfBox(fromBox, edgeLayout.fromPort)
      : computeRectAnchor(fromBox, { x: toBox.cx, y: toBox.cy });
    const end = edgeLayout?.toPort
      ? portPointOfBox(toBox, edgeLayout.toPort)
      : computeRectAnchor(toBox, { x: fromBox.cx, y: fromBox.cy });
    const drawStart = pullPointAlong(start, end, startInset);
    const drawEnd = pullPointAlong(end, start, endInset);
    const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    return {
      d: `M ${drawStart.x.toFixed(1)} ${drawStart.y.toFixed(1)} L ${drawEnd.x.toFixed(1)} ${drawEnd.y.toFixed(1)}`,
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
    const nFrom = portNormal(fromSide);
    const nTo = portNormal(toSide);
    const fromHoriz = fromSide === "e" || fromSide === "w";
    const toHoriz = toSide === "e" || toSide === "w";
    const stub = 24;
    let pts: SvgPoint[];
    let control: SvgPoint;
    let elbowAxis: "x" | "y" | "both";
    if (fromHoriz && toHoriz) {
      const midX = customBend ? customBend.x : (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      pts = [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end];
      control = { x: midX, y: midY };
      elbowAxis = "x";
    } else if (!fromHoriz && !toHoriz) {
      const midY = customBend ? customBend.y : (start.y + end.y) / 2;
      const midX = (start.x + end.x) / 2;
      pts = [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
      control = { x: midX, y: midY };
      elbowAxis = "y";
    } else if (fromHoriz) {
      const directCorner = { x: end.x, y: start.y };
      const entersOutward = (directCorner.x - start.x) * nFrom.x >= 0 && (directCorner.y - end.y) * nTo.y >= 0;
      elbowAxis = "both";
      if (customBend) {
        pts = [
          start,
          { x: customBend.x, y: start.y },
          { x: customBend.x, y: customBend.y },
          { x: end.x, y: customBend.y },
          end,
        ];
        control = customBend;
      } else if (entersOutward) {
        pts = [start, directCorner, end];
        control = directCorner;
      } else {
        const p1 = { x: start.x + nFrom.x * stub, y: start.y };
        const p3 = { x: end.x, y: end.y + nTo.y * stub };
        const p2 = { x: p1.x, y: p3.y };
        pts = [start, p1, p2, p3, end];
        control = p2;
      }
    } else {
      const directCorner = { x: start.x, y: end.y };
      const entersOutward = (directCorner.y - start.y) * nFrom.y >= 0 && (directCorner.x - end.x) * nTo.x >= 0;
      elbowAxis = "both";
      if (customBend) {
        pts = [
          start,
          { x: start.x, y: customBend.y },
          { x: customBend.x, y: customBend.y },
          { x: customBend.x, y: end.y },
          end,
        ];
        control = customBend;
      } else if (entersOutward) {
        pts = [start, directCorner, end];
        control = directCorner;
      } else {
        const p1 = { x: start.x, y: start.y + nFrom.y * stub };
        const p3 = { x: end.x + nTo.x * stub, y: end.y };
        const p2 = { x: p3.x, y: p1.y };
        pts = [start, p1, p2, p3, end];
        control = p2;
      }
    }
    const drawPts = pts.map((p) => ({ ...p }));
    if (startInset > 0 && drawPts.length >= 2) {
      const nextPt = drawPts.slice(1).find((p) => Math.hypot(p.x - drawPts[0]!.x, p.y - drawPts[0]!.y) >= 1);
      if (nextPt) drawPts[0] = pullPointAlong(drawPts[0]!, nextPt, startInset, 0.9);
    }
    if (endInset > 0 && drawPts.length >= 2) {
      const lastIdx = drawPts.length - 1;
      const lastPt = drawPts[lastIdx]!;
      let prevPt: SvgPoint | undefined;
      for (let k = lastIdx - 1; k >= 0; k--) {
        if (Math.hypot(lastPt.x - drawPts[k]!.x, lastPt.y - drawPts[k]!.y) >= 1) {
          prevPt = drawPts[k]!;
          break;
        }
      }
      if (prevPt) drawPts[lastIdx] = pullPointAlong(lastPt, prevPt, endInset, 0.9);
    }
    const d = buildRoundedPolylinePath(drawPts, 8);
    return { d, start, end, control, mid: control, points: pts, elbowAxis };
  }

  // Curved (quadratic Bézier)
  const rawStart = edgeLayout?.fromPort
    ? portPointOfBox(fromBox, edgeLayout.fromPort)
    : computeRectAnchor(fromBox, customBend ?? { x: toBox.cx, y: toBox.cy });
  const rawEnd = edgeLayout?.toPort
    ? portPointOfBox(toBox, edgeLayout.toPort)
    : computeRectAnchor(toBox, customBend ?? { x: fromBox.cx, y: fromBox.cy });

  let ctrl: SvgPoint;
  if (customBend) {
    ctrl = customBend;
  } else if (selfLoop) {
    ctrl = { x: fromBox.cx + fromBox.width * 0.85, y: fromBox.cy - fromBox.height * 0.85 };
  } else if (edgeLayout?.fromPort || edgeLayout?.toPort) {
    const midPt = { x: (rawStart.x + rawEnd.x) / 2, y: (rawStart.y + rawEnd.y) / 2 };
    const nFrom = edgeLayout.fromPort ? portNormal(edgeLayout.fromPort) : { x: 0, y: 0 };
    const nTo = edgeLayout.toPort ? portNormal(edgeLayout.toPort) : { x: 0, y: 0 };
    const nx = nFrom.x + nTo.x;
    const ny = nFrom.y + nTo.y;
    if (nx !== 0 || ny !== 0) {
      const offset = Math.max(28, Math.min(56, Math.hypot(rawEnd.x - rawStart.x, rawEnd.y - rawStart.y) * 0.25));
      ctrl = { x: midPt.x + nx * offset, y: midPt.y + ny * offset };
    } else {
      ctrl = midPt;
    }
  } else {
    ctrl = { x: (fromBox.cx + toBox.cx) / 2, y: (fromBox.cy + toBox.cy) / 2 };
  }

  const start = edgeLayout?.fromPort ? rawStart : computeRectAnchor(fromBox, ctrl);
  const end = edgeLayout?.toPort ? rawEnd : computeRectAnchor(toBox, ctrl);
  const startAim = Math.hypot(ctrl.x - start.x, ctrl.y - start.y) >= 1 ? ctrl : end;
  const endAim = Math.hypot(ctrl.x - end.x, ctrl.y - end.y) >= 1 ? ctrl : start;
  const drawStart = pullPointAlong(start, startAim, startInset);
  const drawEnd = pullPointAlong(end, endAim, endInset);
  const mid = quadPointAtHalf(start, ctrl, end);
  return {
    d: `M ${drawStart.x.toFixed(1)} ${drawStart.y.toFixed(1)} Q ${ctrl.x.toFixed(1)} ${ctrl.y.toFixed(1)} ${drawEnd.x.toFixed(1)} ${drawEnd.y.toFixed(1)}`,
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

function extractEdgeDataId(el: Element): string | null {
  const direct = el.getAttribute("data-id")?.trim();
  if (direct) return direct;
  const child = el.querySelector("[data-id]")?.getAttribute("data-id")?.trim();
  if (child) return child;
  const rawId = (el.getAttribute("id") ?? "").replace(/^c\d+-/, "").replace(/^openidea-mermaid-\d+-/, "");
  return /^L_/.test(rawId) ? rawId : null;
}

/**
 * Matches Mermaid `<g class="edgeLabel">` elements to `<path>` elements in `edgePaths`.
 * Mermaid v12 omits `<g class="edgeLabel">` for unlabeled edges and links each rendered
 * label via `data-id="L_<from>_<to>_<n>"`; falls back to positional matching only for
 * legacy/synthetic SVGs without `data-id`.
 */
function matchEdgeLabelsToPaths(
  edgePaths: readonly SVGPathElement[],
  edgeLabels: readonly SVGGElement[],
  model: FlowchartModel,
): Array<SVGGElement | undefined> {
  const matched: Array<SVGGElement | undefined> = new Array(edgePaths.length);
  if (edgeLabels.length === 0) return matched;

  const byDataId = new Map<string, SVGGElement[]>();
  const unlabeledById: SVGGElement[] = [];
  for (const label of edgeLabels) {
    const id = extractEdgeDataId(label);
    if (id) {
      const bucket = byDataId.get(id) ?? [];
      bucket.push(label);
      byDataId.set(id, bucket);
    } else {
      unlabeledById.push(label);
    }
  }

  let matchedById = false;
  for (let i = 0; i < edgePaths.length; i++) {
    const id = extractEdgeDataId(edgePaths[i]!);
    if (!id) continue;
    const bucket = byDataId.get(id);
    if (bucket && bucket.length > 0) {
      matched[i] = bucket.shift();
      matchedById = true;
    }
  }

  if (!matchedById && unlabeledById.length > 0) {
    if (unlabeledById.length === edgePaths.length) {
      for (let i = 0; i < edgePaths.length; i++) matched[i] = unlabeledById[i];
    } else {
      let li = 0;
      for (let i = 0; i < edgePaths.length && li < unlabeledById.length; i++) {
        if (model.edges[i]?.label) matched[i] = unlabeledById[li++];
      }
    }
  }

  return matched;
}

function readClusterTextStyle(labelG: SVGGElement): { align: "left" | "center" | "right"; decoration: string | null } {
  const span = labelG.querySelector<HTMLElement>("span[style]");
  const style = `${labelG.getAttribute("style") ?? ""};${span?.getAttribute("style") ?? ""}`;
  const alignMatch = style.match(/text-align\s*:\s*(left|center|right)/i);
  const align = (alignMatch ? alignMatch[1]!.toLowerCase() : "center") as "left" | "center" | "right";
  const decoMatch = style.match(/text-decoration\s*:\s*([^;!]+)/i);
  const decoration = decoMatch ? decoMatch[1]!.trim() : null;
  return { align, decoration };
}

/**
 * Forwards `text-align: left|center|right` and `text-decoration` from Mermaid node `<g class="label" style="...">`
 * and subgraph `<g class="cluster-label">` onto their `<foreignObject>` inner HTML containers so alignment,
 * underline, and strikethrough render identically across Preview Only, Split, and Live Preview.
 */
export function syncMermaidNodeTextAlignment(svg: SVGSVGElement): void {
  for (const g of svg.querySelectorAll<SVGGElement>("g.node g.label")) {
    const style = g.getAttribute("style") ?? "";
    const alignMatch = style.match(/text-align\s*:\s*(left|center|right)/i);
    if (alignMatch) {
      const align = alignMatch[1]!.toLowerCase();
      const div = g.querySelector<HTMLElement>("foreignObject > div");
      if (div) {
        div.style.display = "block";
        div.style.width = "100%";
        div.style.textAlign = align;
      }
      for (const child of g.querySelectorAll<HTMLElement>("foreignObject p, foreignObject .nodeLabel")) {
        child.style.textAlign = align;
      }
    }
    const decoMatch = style.match(/text-decoration\s*:\s*([^;!]+)/i);
    if (decoMatch) {
      const deco = decoMatch[1]!.trim();
      for (const child of g.querySelectorAll<HTMLElement>("foreignObject p, foreignObject .nodeLabel")) {
        child.style.textDecoration = deco;
      }
    }
  }

  for (const cluster of svg.querySelectorAll<SVGGElement>("g.cluster")) {
    const labelG = cluster.querySelector<SVGGElement>(":scope > g.cluster-label, g.cluster-label");
    if (!labelG) continue;
    const { align, decoration } = readClusterTextStyle(labelG);
    const fo = labelG.querySelector<SVGForeignObjectElement>("foreignObject");
    const div = fo?.querySelector<HTMLElement>("div") ?? null;
    if (decoration) {
      for (const child of labelG.querySelectorAll<HTMLElement>(
        "foreignObject p, foreignObject .nodeLabel, foreignObject span",
      )) {
        child.style.textDecoration = decoration;
      }
    }
    if (align !== "center") {
      if (div) {
        div.style.display = "block";
        div.style.width = "100%";
        div.style.textAlign = align;
      }
      for (const child of labelG.querySelectorAll<HTMLElement>("foreignObject p, foreignObject .nodeLabel")) {
        child.style.textAlign = align;
      }
      const rect = cluster.querySelector<SVGRectElement>(":scope > rect, rect");
      if (rect && !cluster.hasAttribute(APPLIED_CLUSTER_RECT_ATTR)) {
        if (!labelG.hasAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR)) {
          labelG.setAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR, labelG.getAttribute("transform") ?? "");
        }
        const origTr = labelG.getAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR) ?? "";
        const [, origLy] = parseTransformTranslate(origTr);
        const rx = Number.parseFloat(rect.getAttribute("x") ?? "0") || 0;
        const rw = Number.parseFloat(rect.getAttribute("width") ?? "0") || 0;
        const lw = Number.parseFloat(fo?.getAttribute("width") ?? "0") || 0;
        if (rw > 0 && lw > 0) {
          const pad = 12;
          const nextLx = align === "left" ? rx + pad : Math.max(rx + pad, rx + rw - lw - pad);
          labelG.setAttribute("transform", replaceTransformTranslate(origTr, nextLx, origLy));
        }
      }
    }
  }
}

const STROKED_PRIMITIVE_SELECTOR = "path, rect, polygon, circle, ellipse, line, polyline";

function setNonScalingStroke(root: SVGElement, enable: boolean): void {
  const targets: SVGElement[] = [root, ...root.querySelectorAll<SVGElement>(STROKED_PRIMITIVE_SELECTOR)];
  for (const el of targets) {
    if (enable) {
      if (!el.hasAttribute(ORIG_VECTOR_EFFECT_ATTR)) {
        el.setAttribute(ORIG_VECTOR_EFFECT_ATTR, el.getAttribute("vector-effect") ?? "");
      }
      el.setAttribute("vector-effect", "non-scaling-stroke");
    } else if (el.hasAttribute(ORIG_VECTOR_EFFECT_ATTR)) {
      const orig = el.getAttribute(ORIG_VECTOR_EFFECT_ATTR) ?? "";
      if (orig) el.setAttribute("vector-effect", orig);
      else el.removeAttribute("vector-effect");
    }
  }
}

function restoreShapeGeometry(shapeChildren: readonly SVGElement[]): void {
  for (const child of shapeChildren) {
    const origRect = parseNumberTuple(child.getAttribute(ORIG_RECT_ATTR), 4);
    if (origRect) {
      child.setAttribute("x", String(origRect[0]));
      child.setAttribute("y", String(origRect[1]));
      child.setAttribute("width", String(origRect[2]));
      child.setAttribute("height", String(origRect[3]));
    }
    if (child.hasAttribute(ORIG_POINTS_ATTR)) {
      child.setAttribute("points", child.getAttribute(ORIG_POINTS_ATTR) ?? "");
    }
    const origCircle = parseNumberTuple(child.getAttribute(ORIG_CIRCLE_ATTR), 3);
    if (origCircle) {
      child.setAttribute("cx", String(origCircle[0]));
      child.setAttribute("cy", String(origCircle[1]));
      child.setAttribute("r", String(origCircle[2]));
    }
    if (child.hasAttribute(ORIG_SHAPE_TRANSFORM_ATTR)) {
      const origTr = child.getAttribute(ORIG_SHAPE_TRANSFORM_ATTR) ?? "";
      if (origTr) child.setAttribute("transform", origTr);
      else child.removeAttribute("transform");
    }
    setNonScalingStroke(child, false);
  }
}

function restoreLabelGeometry(g: SVGGElement): void {
  const labelG = g.querySelector<SVGGElement>(":scope > g.label");
  if (!labelG) return;
  if (labelG.hasAttribute(ORIG_LABEL_TRANSFORM_ATTR)) {
    const origTr = labelG.getAttribute(ORIG_LABEL_TRANSFORM_ATTR) ?? "";
    if (origTr) labelG.setAttribute("transform", origTr);
    else labelG.removeAttribute("transform");
  }
  const fo = labelG.querySelector<SVGForeignObjectElement>("foreignObject");
  const origFo = fo ? parseNumberTuple(fo.getAttribute(ORIG_FO_ATTR), 2) : null;
  if (fo && origFo) {
    fo.setAttribute("width", String(origFo[0]));
    fo.setAttribute("height", String(origFo[1]));
  }
  const div = fo?.querySelector<HTMLElement>("div");
  if (div && div.hasAttribute(ORIG_DIV_STYLE_ATTR)) {
    const origStyle = div.getAttribute(ORIG_DIV_STYLE_ATTR) ?? "";
    if (origStyle) div.setAttribute("style", origStyle);
    else div.removeAttribute("style");
  }
}

/**
 * Resizes a Mermaid flowchart node's shape geometry to `[targetW, targetH]` around its original local center
 * while keeping its text label at 1:1 scale (re-wrapped and centered) and its stroke crisp.
 * Idempotent and fully reversible when `targetSize` is undefined.
 */
function applyNodeSizeToElement(g: SVGGElement, targetSize: readonly [number, number] | undefined): boolean {
  const shapeChildren = ([...g.children] as SVGElement[]).filter((c) => !c.classList.contains("label"));
  if (!targetSize) {
    if (!g.hasAttribute(APPLIED_SIZE_ATTR)) return false;
    restoreShapeGeometry(shapeChildren);
    restoreLabelGeometry(g);
    g.removeAttribute(APPLIED_SIZE_ATTR);
    return false;
  }

  // Snapshot the unresized local bbox once before mutating shape attributes.
  if (!g.hasAttribute(ORIG_BBOX_ATTR)) {
    g.removeAttribute(APPLIED_SIZE_ATTR);
    const natural = measureLocalBBox(g);
    g.setAttribute(ORIG_BBOX_ATTR, `${natural.x},${natural.y},${natural.width},${natural.height}`);
  }
  const origBox = parseNumberTuple(g.getAttribute(ORIG_BBOX_ATTR), 4);
  if (!origBox || origBox[2]! <= 0 || origBox[3]! <= 0) return false;
  const [ox, oy, ow, oh] = origBox as [number, number, number, number];
  const ocx = ox + ow / 2;
  const ocy = oy + oh / 2;
  const targetW = Math.max(24, targetSize[0]);
  const targetH = Math.max(16, targetSize[1]);
  const sx = targetW / ow;
  const sy = targetH / oh;

  // Snapshot original attributes on first touch, then reset before applying so switching between
  // proportional circle resize and elliptical transform resize never leaves stale attributes behind.
  for (const child of shapeChildren) {
    const tag = child.localName.toLowerCase();
    if (tag === "rect" && !child.hasAttribute(ORIG_RECT_ATTR)) {
      child.setAttribute(
        ORIG_RECT_ATTR,
        `${Number.parseFloat(child.getAttribute("x") ?? "0") || 0},${Number.parseFloat(child.getAttribute("y") ?? "0") || 0},${Number.parseFloat(child.getAttribute("width") ?? String(ow)) || ow},${Number.parseFloat(child.getAttribute("height") ?? String(oh)) || oh}`,
      );
    } else if (tag === "polygon" && !child.hasAttribute(ORIG_POINTS_ATTR)) {
      child.setAttribute("points", child.getAttribute("points") ?? "");
      child.setAttribute(ORIG_POINTS_ATTR, child.getAttribute("points") ?? "");
    } else if (tag === "circle" && !child.hasAttribute(ORIG_CIRCLE_ATTR)) {
      child.setAttribute(
        ORIG_CIRCLE_ATTR,
        `${Number.parseFloat(child.getAttribute("cx") ?? "0") || 0},${Number.parseFloat(child.getAttribute("cy") ?? "0") || 0},${Number.parseFloat(child.getAttribute("r") ?? String(ow / 2)) || ow / 2}`,
      );
    }
    if (!child.hasAttribute(ORIG_SHAPE_TRANSFORM_ATTR)) {
      child.setAttribute(ORIG_SHAPE_TRANSFORM_ATTR, child.getAttribute("transform") ?? "");
    }
  }
  restoreShapeGeometry(shapeChildren);

  const single = shapeChildren.length === 1 ? shapeChildren[0]! : null;
  const singleTag = single?.localName.toLowerCase();

  if (single && singleTag === "rect") {
    // Native rect resize preserves crisp `rx`/`ry` corner radii and exact stroke width.
    const [childTx, childTy] = parseTransformTranslate(single.getAttribute(ORIG_SHAPE_TRANSFORM_ATTR));
    single.setAttribute("x", String(Number((ocx - childTx - targetW / 2).toFixed(2))));
    single.setAttribute("y", String(Number((ocy - childTy - targetH / 2).toFixed(2))));
    single.setAttribute("width", String(Number(targetW.toFixed(2))));
    single.setAttribute("height", String(Number(targetH.toFixed(2))));
  } else if (single && singleTag === "polygon") {
    // Rescale polygon vertices around `(ocx, ocy)` so strokes remain uniform without non-scaling distortion.
    const [childTx, childTy] = parseTransformTranslate(single.getAttribute(ORIG_SHAPE_TRANSFORM_ATTR));
    const localCx = ocx - childTx;
    const localCy = ocy - childTy;
    const origCoords = (single.getAttribute(ORIG_POINTS_ATTR) ?? "")
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter(Number.isFinite);
    const pairs: string[] = [];
    for (let i = 0; i + 1 < origCoords.length; i += 2) {
      const nx = localCx + (origCoords[i]! - localCx) * sx;
      const ny = localCy + (origCoords[i + 1]! - localCy) * sy;
      pairs.push(`${Number(nx.toFixed(2))},${Number(ny.toFixed(2))}`);
    }
    if (pairs.length >= 3) single.setAttribute("points", pairs.join(" "));
  } else if (
    shapeChildren.length > 0 &&
    shapeChildren.every((c) => c.localName.toLowerCase() === "circle") &&
    Math.abs(targetW - targetH) <= 1
  ) {
    // Proportional circle / double-circle resize keeps concentric ring gap crisp.
    const outerOrigR = Math.max(
      1,
      ...shapeChildren.map((c) => parseNumberTuple(c.getAttribute(ORIG_CIRCLE_ATTR), 3)?.[2] ?? 1),
    );
    const nextOuterR = targetW / 2;
    for (const c of shapeChildren) {
      const origC = parseNumberTuple(c.getAttribute(ORIG_CIRCLE_ATTR), 3);
      if (!origC) continue;
      const gap = Math.max(0, outerOrigR - origC[2]!);
      c.setAttribute("r", String(Number(Math.max(4, nextOuterR - gap).toFixed(2))));
    }
  } else {
    // All other Mermaid v12 shapes (stadium, cylinder, cloud, card, document, subroutine, ellipse, 53 v12 shapes):
    // scale geometry around `(ocx, ocy)` with `non-scaling-stroke` so borders stay crisp and text stays unscaled.
    const scalePrefix = `translate(${Number(ocx.toFixed(2))}, ${Number(ocy.toFixed(2))}) scale(${Number(sx.toFixed(4))}, ${Number(sy.toFixed(4))}) translate(${Number((-ocx).toFixed(2))}, ${Number((-ocy).toFixed(2))})`;
    for (const child of shapeChildren) {
      const origTr = child.getAttribute(ORIG_SHAPE_TRANSFORM_ATTR) ?? "";
      child.setAttribute("transform", origTr ? `${scalePrefix} ${origTr}` : scalePrefix);
      setNonScalingStroke(child, true);
    }
  }

  // Keep label text at 1:1 scale, re-wrapped to fit the resized width and centered in `(ocx, ocy)`.
  const labelG = g.querySelector<SVGGElement>(":scope > g.label");
  if (labelG) {
    if (!labelG.hasAttribute(ORIG_LABEL_TRANSFORM_ATTR)) {
      labelG.setAttribute(ORIG_LABEL_TRANSFORM_ATTR, labelG.getAttribute("transform") ?? "");
    }
    const fo = labelG.querySelector<SVGForeignObjectElement>("foreignObject");
    if (fo) {
      if (!fo.hasAttribute(ORIG_FO_ATTR)) {
        const fw = Number.parseFloat(fo.getAttribute("width") ?? "0") || Math.max(24, ow - 20);
        const fh = Number.parseFloat(fo.getAttribute("height") ?? "0") || 24;
        fo.setAttribute(ORIG_FO_ATTR, `${fw},${fh}`);
      }
      const origFo = parseNumberTuple(fo.getAttribute(ORIG_FO_ATTR), 2);
      const origFoW = origFo?.[0] ?? Math.max(24, ow - 24);
      const origFoH = origFo?.[1] ?? 24;
      // Preserve Mermaid's natural horizontal padding so widening a node never shrinks its text box below origFoW.
      const origPadX = Math.max(6, Math.min(16, (ow - origFoW) / 2));
      const availW = Math.max(24, Math.round(targetW - origPadX * 2));
      fo.setAttribute("width", String(availW));
      fo.setAttribute("height", String(Math.max(origFoH, targetH)));

      const div = fo.querySelector<HTMLElement>("div");
      let nextH = origFoH;
      if (div) {
        if (!div.hasAttribute(ORIG_DIV_STYLE_ATTR)) {
          div.setAttribute(ORIG_DIV_STYLE_ATTR, div.getAttribute("style") ?? "");
        }
        const labelStyle = labelG.getAttribute("style") ?? "";
        const alignMatch = labelStyle.match(/text-align\s*:\s*(left|center|right)/i);
        const align = alignMatch ? alignMatch[1]!.toLowerCase() : "center";
        div.style.display = "block";
        div.style.width = "100%";
        div.style.maxWidth = `${availW}px`;
        div.style.whiteSpace = "normal";
        div.style.overflowWrap = "break-word";
        div.style.textAlign = align;
        // Measure wrapped height when connected in a real browser; fall back to original height in jsdom.
        if (div.isConnected && div.scrollHeight > 0) {
          nextH = Math.max(18, Math.ceil(div.scrollHeight));
        }
      }
      fo.setAttribute("height", String(nextH));
      labelG.setAttribute(
        "transform",
        `translate(${Number((ocx - availW / 2).toFixed(1))}, ${Number((ocy - nextH / 2).toFixed(1))})`,
      );
    }
  }

  g.setAttribute(APPLIED_SIZE_ATTR, `${Math.round(targetW)},${Math.round(targetH)}`);
  return true;
}

/**
 * Applies custom SVG-root bounds `[x, y, width, height]` to a Mermaid flowchart subgraph `<g class="cluster">`
 * while keeping its `<g class="cluster-label">` title unscaled, horizontally centered, and pinned to its top margin.
 * Fully reversible when `targetRect` is undefined.
 */
function applyClusterRectToElement(
  g: SVGGElement,
  svg: SVGSVGElement,
  targetRect: readonly [number, number, number, number] | undefined,
): boolean {
  const rect = g.querySelector<SVGRectElement>(":scope > rect, rect");
  if (!rect) return false;
  const labelG = g.querySelector<SVGGElement>(":scope > g.cluster-label, g.cluster-label");

  if (!rect.hasAttribute(ORIG_RECT_ATTR)) {
    const rx = Number.parseFloat(rect.getAttribute("x") ?? "0") || 0;
    const ry = Number.parseFloat(rect.getAttribute("y") ?? "0") || 0;
    const rw = Number.parseFloat(rect.getAttribute("width") ?? "0") || 0;
    const rh = Number.parseFloat(rect.getAttribute("height") ?? "0") || 0;
    rect.setAttribute(ORIG_RECT_ATTR, `${rx},${ry},${rw},${rh}`);
  }
  if (labelG && !labelG.hasAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR)) {
    labelG.setAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR, labelG.getAttribute("transform") ?? "");
  }

  const origRect = parseNumberTuple(rect.getAttribute(ORIG_RECT_ATTR), 4);
  if (!origRect) return false;
  const [ox, oy, ow, oh] = origRect as [number, number, number, number];
  const fo = labelG?.querySelector<SVGForeignObjectElement>("foreignObject") ?? null;
  const div = fo?.querySelector<HTMLElement>("div") ?? null;

  if (fo && !fo.hasAttribute(ORIG_FO_ATTR)) {
    const fw = Number.parseFloat(fo.getAttribute("width") ?? "0") || Math.max(40, ow - 24);
    const fh = Number.parseFloat(fo.getAttribute("height") ?? "0") || 24;
    fo.setAttribute(ORIG_FO_ATTR, `${fw},${fh}`);
  }
  if (div && !div.hasAttribute(ORIG_DIV_STYLE_ATTR)) {
    div.setAttribute(ORIG_DIV_STYLE_ATTR, div.getAttribute("style") ?? "");
  }

  const restoreClusterLabelBox = () => {
    const origFo = fo ? parseNumberTuple(fo.getAttribute(ORIG_FO_ATTR), 2) : null;
    if (fo && origFo) {
      fo.setAttribute("width", String(origFo[0]));
      fo.setAttribute("height", String(origFo[1]));
    }
    if (div && div.hasAttribute(ORIG_DIV_STYLE_ATTR)) {
      const origStyle = div.getAttribute(ORIG_DIV_STYLE_ATTR) ?? "";
      if (origStyle) div.setAttribute("style", origStyle);
      else div.removeAttribute("style");
    }
  };

  if (!targetRect) {
    if (!g.hasAttribute(APPLIED_CLUSTER_RECT_ATTR)) return false;
    rect.setAttribute("x", String(ox));
    rect.setAttribute("y", String(oy));
    rect.setAttribute("width", String(ow));
    rect.setAttribute("height", String(oh));
    restoreClusterLabelBox();
    if (labelG && labelG.hasAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR)) {
      const origTr = labelG.getAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR) ?? "";
      if (origTr) labelG.setAttribute("transform", origTr);
      else labelG.removeAttribute("transform");
    }
    g.removeAttribute(APPLIED_CLUSTER_RECT_ATTR);
    return false;
  }

  const [tx, ty] = getCumulativeTranslate(g, svg);
  const rootX = targetRect[0];
  const rootY = targetRect[1];
  const width = Math.max(MIN_CLUSTER_WIDTH, targetRect[2]);
  const height = Math.max(MIN_CLUSTER_HEIGHT, targetRect[3]);
  const localX = rootX - tx;
  const localY = rootY - ty;

  rect.setAttribute("x", String(Number(localX.toFixed(2))));
  rect.setAttribute("y", String(Number(localY.toFixed(2))));
  rect.setAttribute("width", String(Number(width.toFixed(2))));
  rect.setAttribute("height", String(Number(height.toFixed(2))));

  if (labelG) {
    const origTr = labelG.getAttribute(ORIG_CLUSTER_LABEL_TRANSFORM_ATTR) ?? "";
    const [origLx, origLy] = parseTransformTranslate(origTr);
    const origTopMargin = origLy - oy;
    const origFo = fo ? parseNumberTuple(fo.getAttribute(ORIG_FO_ATTR), 2) : null;
    const { align } = readClusterTextStyle(labelG);
    const availW = Math.max(48, Math.round(width - 24));

    if (fo && origFo && availW < origFo[0]!) {
      // Group box was resized narrower than its title: wrap the cluster title cleanly inside `availW`.
      fo.setAttribute("width", String(availW));
      let nextH = origFo[1]!;
      if (div) {
        div.style.display = "block";
        div.style.width = "100%";
        div.style.maxWidth = `${availW}px`;
        div.style.whiteSpace = "normal";
        div.style.overflowWrap = "break-word";
        div.style.textAlign = align;
        if (div.isConnected && div.scrollHeight > 0) {
          nextH = Math.max(18, Math.ceil(div.scrollHeight));
        }
      }
      fo.setAttribute("height", String(nextH));
      const nextLx = localX + width / 2 - availW / 2;
      const nextLy = localY + origTopMargin;
      labelG.setAttribute("transform", replaceTransformTranslate(origTr, nextLx, nextLy));
    } else {
      restoreClusterLabelBox();
      const labelW = origFo?.[0] ?? 0;
      const pad = 12;
      let nextLx: number;
      if (align === "left" && labelW > 0) {
        nextLx = localX + pad;
      } else if (align === "right" && labelW > 0) {
        nextLx = Math.max(localX + pad, localX + width - labelW - pad);
      } else {
        // Keep Mermaid's original horizontal centering offset (`origLx - origCx`).
        const origOffsetX = origLx - (ox + ow / 2);
        nextLx = localX + width / 2 + origOffsetX;
      }
      const nextLy = localY + origTopMargin;
      labelG.setAttribute("transform", replaceTransformTranslate(origTr, nextLx, nextLy));
    }
  }

  g.setAttribute(
    APPLIED_CLUSTER_RECT_ATTR,
    `${Math.round(rootX)},${Math.round(rootY)},${Math.round(width)},${Math.round(height)}`,
  );
  return true;
}

/**
 * Applies `%% openidea-layout:` offsets (relative node offsets, pinned absolute node positions,
 * custom node sizes, and custom edge routes/bends/ports) to a rendered Mermaid flowchart SVG in place.
 * Idempotent across repeated calls.
 */
export function applyMermaidLayoutToSvg(
  svg: SVGSVGElement,
  source: string,
  layoutOverride?: MermaidLayoutData,
  options?: { preserveViewBox?: boolean },
): boolean {
  syncMermaidNodeTextAlignment(svg);
  const layout = layoutOverride ?? parseMermaidLayout(source);
  const hasPos = Boolean(layout.pos && Object.keys(layout.pos).length > 0);
  const hasSize = Boolean(layout.size && Object.keys(layout.size).length > 0);
  const hasClusters = Boolean(layout.clusters && Object.keys(layout.clusters).length > 0);
  const hasOverrides =
    Object.keys(layout.nodes).length > 0 ||
    hasPos ||
    hasSize ||
    hasClusters ||
    (layout.edges ? Object.keys(layout.edges).length > 0 : false);
  const model: FlowchartModel | null = parseFlowchart(source);
  if (!model) return false;

  const knownNodeIds = new Set(model.nodes.map((n) => n.id));
  const nodeGroups = [...svg.querySelectorAll<SVGGElement>("g.node")];
  const nodeById = new Map<string, SVGGElement>();
  const nodeShift = new Map<string, { dx: number; dy: number }>();
  const nodeResized = new Set<string>();

  for (const g of nodeGroups) {
    const id = extractSvgNodeId(g, knownNodeIds);
    if (!id) continue;
    nodeById.set(id, g);
    g.setAttribute("data-openidea-node-id", id);
    if (applyNodeSizeToElement(g, layout.size?.[id])) {
      nodeResized.add(id);
    }
    if (!g.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      g.setAttribute(ORIG_TRANSFORM_ATTR, g.getAttribute("transform") ?? "");
    }
    const origTransform = g.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";
    const [baseX, baseY] = parseTransformTranslate(origTransform);
    const pinned = layout.pos?.[id];
    const delta = layout.nodes[id];

    let nextX = baseX;
    let nextY = baseY;
    if (pinned) {
      const local = measureLocalBBox(g);
      const localCx = local.x + local.width / 2;
      const localCy = local.y + local.height / 2;
      const [parentTx, parentTy] = g.parentElement ? getCumulativeTranslate(g.parentElement, svg) : [0, 0];
      const extraDx = delta ? delta[0] : 0;
      const extraDy = delta ? delta[1] : 0;
      nextX = pinned[0] + extraDx - parentTx - localCx;
      nextY = pinned[1] + extraDy - parentTy - localCy;
    } else if (delta && (delta[0] !== 0 || delta[1] !== 0)) {
      nextX = baseX + delta[0];
      nextY = baseY + delta[1];
    }

    const shiftX = nextX - baseX;
    const shiftY = nextY - baseY;
    nodeShift.set(id, { dx: shiftX, dy: shiftY });

    if (Math.abs(shiftX) > 0.05 || Math.abs(shiftY) > 0.05) {
      g.setAttribute("transform", replaceTransformTranslate(origTransform, nextX, nextY));
      g.setAttribute("data-openidea-offset", `${Math.round(shiftX)},${Math.round(shiftY)}`);
    } else {
      g.setAttribute("transform", origTransform);
      g.removeAttribute("data-openidea-offset");
    }
  }

  // Apply explicit custom subgraph bounds (`layout.clusters`) or keep unresized subgraphs framing their moved/resized members.
  const knownSubgraphs = new Set(model.subgraphs.map((s) => s.id));
  for (const g of svg.querySelectorAll<SVGGElement>("g.cluster")) {
    const sgId = extractSvgNodeId(g, knownSubgraphs.size > 0 ? knownSubgraphs : undefined);
    if (!sgId) continue;
    g.setAttribute("data-openidea-cluster-id", sgId);
    if (!g.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      g.setAttribute(ORIG_TRANSFORM_ATTR, g.getAttribute("transform") ?? "");
    }
    const origClusterTransform = g.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";
    const explicitCluster = layout.clusters?.[sgId];
    if (explicitCluster) {
      g.setAttribute("transform", origClusterTransform);
      applyClusterRectToElement(g, svg, explicitCluster);
      continue;
    }

    // Clear any previously applied manual rect before computing automatic framing.
    applyClusterRectToElement(g, svg, undefined);
    const sgModel = model.subgraphs.find((s) => s.id === sgId);
    const memberIds = sgModel?.nodeIds ?? [];
    const memberShifts = memberIds
      .map((nid) => nodeShift.get(nid))
      .filter((s): s is { dx: number; dy: number } => Boolean(s));
    if (
      memberShifts.length > 0 &&
      memberShifts.every(
        (s) => Math.abs(s.dx - memberShifts[0]!.dx) <= 0.5 && Math.abs(s.dy - memberShifts[0]!.dy) <= 0.5,
      ) &&
      (Math.abs(memberShifts[0]!.dx) > 0.5 || Math.abs(memberShifts[0]!.dy) > 0.5)
    ) {
      const [cx, cy] = parseTransformTranslate(origClusterTransform);
      g.setAttribute(
        "transform",
        replaceTransformTranslate(origClusterTransform, cx + memberShifts[0]!.dx, cy + memberShifts[0]!.dy),
      );
    } else {
      g.setAttribute("transform", origClusterTransform);
    }

    // If any member node inside this subgraph has custom layout/size and now protrudes beyond the cluster box,
    // automatically expand the cluster to enclose its members cleanly with padding.
    const hasMemberOverride = memberIds.some((nid) =>
      Boolean(layout.size?.[nid] || layout.pos?.[nid] || layout.nodes[nid]),
    );
    if (hasMemberOverride && memberIds.length > 0) {
      const baseBox = getElementSvgBox(g, svg);
      let mMinX = Infinity;
      let mMinY = Infinity;
      let mMaxX = -Infinity;
      let mMaxY = -Infinity;
      for (const nid of memberIds) {
        const el = nodeById.get(nid);
        if (!el) continue;
        const b = getElementSvgBox(el, svg);
        mMinX = Math.min(mMinX, b.x);
        mMinY = Math.min(mMinY, b.y);
        mMaxX = Math.max(mMaxX, b.x + b.width);
        mMaxY = Math.max(mMaxY, b.y + b.height);
      }
      if (Number.isFinite(mMinX)) {
        const padX = 20;
        const padTop = 36;
        const padBottom = 20;
        const nextX = Math.min(baseBox.x, Math.round(mMinX - padX));
        const nextY = Math.min(baseBox.y, Math.round(mMinY - padTop));
        const nextR = Math.max(baseBox.x + baseBox.width, Math.round(mMaxX + padX));
        const nextB = Math.max(baseBox.y + baseBox.height, Math.round(mMaxY + padBottom));
        if (
          nextX < baseBox.x - 0.5 ||
          nextY < baseBox.y - 0.5 ||
          nextR > baseBox.x + baseBox.width + 0.5 ||
          nextB > baseBox.y + baseBox.height + 0.5
        ) {
          applyClusterRectToElement(g, svg, [nextX, nextY, nextR - nextX, nextB - nextY]);
        }
      }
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
  const edgeLabels = matchEdgeLabelsToPaths(edgePaths, collectEdgeLabels(svg), model);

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
  for (const g of svg.querySelectorAll<SVGGElement>("g.cluster")) {
    includeRect(getElementSvgBox(g, svg));
  }

  for (let i = 0; i < edgePaths.length; i++) {
    const path = edgePaths[i]!;
    path.setAttribute("data-openidea-edge-index", String(i));
    if (!path.hasAttribute(ORIG_PATH_ATTR)) {
      path.setAttribute(ORIG_PATH_ATTR, path.getAttribute("d") ?? "");
    }
    if (!path.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      path.setAttribute(ORIG_TRANSFORM_ATTR, path.getAttribute("transform") ?? "");
    }
    const origPathD = path.getAttribute(ORIG_PATH_ATTR) ?? "";
    const origPathTransform = path.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";

    const edge = model.edges[i];
    if (!edge) continue;
    const fromEl = nodeById.get(edge.from);
    const toEl = nodeById.get(edge.to);
    const fromShift = nodeShift.get(edge.from) ?? { dx: 0, dy: 0 };
    const toShift = nodeShift.get(edge.to) ?? { dx: 0, dy: 0 };
    const fromShifted = Math.abs(fromShift.dx) > 0.5 || Math.abs(fromShift.dy) > 0.5;
    const toShifted = Math.abs(toShift.dx) > 0.5 || Math.abs(toShift.dy) > 0.5;
    const relativeMoved = Math.abs(fromShift.dx - toShift.dx) > 0.5 || Math.abs(fromShift.dy - toShift.dy) > 0.5;
    const endpointResized = nodeResized.has(edge.from) || nodeResized.has(edge.to);
    const customEdgeLayout = normalizeEdgeLayout(layout.edges?.[String(i)]);

    const labelEl = edgeLabels[i];
    if (labelEl && !labelEl.hasAttribute(ORIG_TRANSFORM_ATTR)) {
      labelEl.setAttribute(ORIG_TRANSFORM_ATTR, labelEl.getAttribute("transform") ?? "");
    }
    const origLabelTransform = labelEl?.getAttribute(ORIG_TRANSFORM_ATTR) ?? "";

    if ((customEdgeLayout || relativeMoved || endpointResized) && fromEl && toEl) {
      // Relative positions changed or custom route/ports set -> rebuild clean path between actual node boxes,
      // pulling the path back by marker overhang + node border thickness so arrowheads never bury under nodes.
      const fromBox = getElementSvgBox(fromEl, svg);
      const toBox = getElementSvgBox(toEl, svg);
      const startOverhang = measureMarkerOverhang(svg, path, "marker-start");
      const endOverhang = measureMarkerOverhang(svg, path, "marker-end");
      const fromStrokeHalf = measureNodeStrokeHalf(fromEl);
      const toStrokeHalf = measureNodeStrokeHalf(toEl);
      const startInset = startOverhang > 0 ? startOverhang + Math.max(0.5, fromStrokeHalf) : 0;
      const endInset = endOverhang > 0 ? endOverhang + Math.max(0.5, toStrokeHalf) : Math.max(0, toStrokeHalf - 0.5);
      const routed = buildRoutedEdgePath(fromBox, toBox, customEdgeLayout, edge.from === edge.to, {
        start: startInset,
        end: endInset,
      });
      path.setAttribute("d", routed.d);
      if (origPathTransform) path.setAttribute("transform", origPathTransform);
      else path.removeAttribute("transform");
      for (const p of routed.points) includePoint(p);

      if (labelEl) {
        const [parentTx, parentTy] = labelEl.parentElement
          ? getCumulativeTranslate(labelEl.parentElement, svg)
          : [0, 0];
        labelEl.setAttribute(
          "transform",
          replaceTransformTranslate(origLabelTransform, routed.mid.x - parentTx, routed.mid.y - parentTy),
        );
        includePoint(routed.mid);
      }
    } else if (fromShifted && toShifted) {
      // Both endpoints shifted by the exact same translation (e.g., Dagre origin shifted under pinned `pos`):
      // preserve Mermaid's original multi-segment Dagre curve by translating it cleanly.
      path.setAttribute("d", origPathD);
      const [px, py] = parseTransformTranslate(origPathTransform);
      path.setAttribute(
        "transform",
        replaceTransformTranslate(origPathTransform, px + fromShift.dx, py + fromShift.dy),
      );
      const endpoints = parsePathEndpoints(origPathD);
      if (endpoints) {
        includePoint({ x: endpoints.start.x + fromShift.dx, y: endpoints.start.y + fromShift.dy });
        includePoint({ x: endpoints.end.x + fromShift.dx, y: endpoints.end.y + fromShift.dy });
      }
      if (labelEl) {
        const [lx, ly] = parseTransformTranslate(origLabelTransform);
        labelEl.setAttribute(
          "transform",
          replaceTransformTranslate(origLabelTransform, lx + fromShift.dx, ly + fromShift.dy),
        );
        includePoint({ x: lx + fromShift.dx, y: ly + fromShift.dy });
      }
    } else {
      path.setAttribute("d", origPathD);
      if (origPathTransform) path.setAttribute("transform", origPathTransform);
      else path.removeAttribute("transform");
      const endpoints = parsePathEndpoints(origPathD);
      if (endpoints) {
        includePoint(endpoints.start);
        includePoint(endpoints.end);
      }
      if (labelEl) {
        labelEl.setAttribute("transform", origLabelTransform);
      }
    }
  }

  // Restore or update viewBox so moved/pinned nodes and bends never clip (and discarded Dagre shifts never bloat scale).
  // Skip viewBox resizing during active pointer drags (`preserveViewBox: true`) so the coordinate space never shifts under the cursor.
  const origVbNums = options?.preserveViewBox
    ? []
    : (svg.getAttribute(ORIG_VIEWBOX_ATTR) ?? "").trim().split(/\s+/).map(Number);
  if (origVbNums.length === 4 && origVbNums.every(Number.isFinite)) {
    const origX = origVbNums[0]!;
    const origY = origVbNums[1]!;
    const origW = origVbNums[2]!;
    const origH = origVbNums[3]!;
    if (!hasOverrides || !Number.isFinite(minX)) {
      svg.setAttribute("viewBox", `${origX} ${origY} ${origW} ${origH}`);
      svg.style.maxWidth = svg.getAttribute(ORIG_MAX_WIDTH_ATTR) ?? "";
    } else if (hasPos) {
      const pad = 10;
      const nextX = Math.floor(minX - pad);
      const nextY = Math.floor(minY - pad);
      const nextW = Math.max(80, Math.ceil(maxX + pad) - nextX);
      const nextH = Math.max(60, Math.ceil(maxY + pad) - nextY);
      svg.setAttribute("viewBox", `${nextX} ${nextY} ${nextW} ${nextH}`);
      svg.style.maxWidth = `${nextW}px`;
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
    let pathTransform: string | undefined;
    let elbowAxis: "x" | "y" | "both" | undefined;

    if (customEdgeLayout && fromBox && toBox) {
      const routed = buildRoutedEdgePath(fromBox, toBox, customEdgeLayout, from === to);
      start = routed.start;
      end = routed.end;
      control = routed.control;
      mid = routed.mid;
      pathD = routed.d;
      elbowAxis = routed.elbowAxis;
    } else {
      const [pathTx, pathTy] = getCumulativeTranslate(path, svg);
      if (Math.abs(pathTx) > 0.05 || Math.abs(pathTy) > 0.05) {
        pathTransform = `translate(${Number(pathTx.toFixed(1))}, ${Number(pathTy.toFixed(1))})`;
      }
      const endpoints = parsePathEndpoints(rawD);
      if (endpoints) {
        start = { x: endpoints.start.x + pathTx, y: endpoints.start.y + pathTy };
        end = { x: endpoints.end.x + pathTx, y: endpoints.end.y + pathTy };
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
            if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
              sampled = { x: pt.x + pathTx, y: pt.y + pathTy };
            }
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
      ...(pathTransform ? { pathTransform } : {}),
      route,
      ...(elbowAxis ? { elbowAxis } : {}),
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

/**
 * Computes Lucidchart-style node resize geometry for any of the 8 border handles (`nw/n/ne/e/se/s/sw/w`).
 * Supports opposite-edge anchoring (default), `Alt/Option` center-symmetric resize, `Shift` aspect-ratio lock,
 * neighbor edge-alignment snapping, and equal-width / equal-height match guides.
 */
export function computeNodeResize(
  nodeId: string,
  handle: ResizeHandle,
  startBox: SvgRect,
  dx: number,
  dy: number,
  geometry: SvgDiagramGeometry,
  options?: {
    lockAspect?: boolean;
    fromCenter?: boolean;
    snap?: boolean;
    snapThreshold?: number;
  },
): ResizeNodeResult {
  const lockAspect = Boolean(options?.lockAspect);
  const fromCenter = Boolean(options?.fromCenter);
  const snap = options?.snap !== false;
  const threshold = options?.snapThreshold ?? 6;

  const moveW = handle === "nw" || handle === "w" || handle === "sw";
  const moveE = handle === "ne" || handle === "e" || handle === "se";
  const moveN = handle === "nw" || handle === "n" || handle === "ne";
  const moveS = handle === "sw" || handle === "s" || handle === "se";

  const x1 = startBox.x;
  const y1 = startBox.y;
  const x2 = startBox.x + startBox.width;
  const y2 = startBox.y + startBox.height;

  let nx1 = x1;
  let nx2 = x2;
  let ny1 = y1;
  let ny2 = y2;

  if (fromCenter) {
    const rawW = moveW ? startBox.width - 2 * dx : moveE ? startBox.width + 2 * dx : startBox.width;
    const rawH = moveN ? startBox.height - 2 * dy : moveS ? startBox.height + 2 * dy : startBox.height;
    const clampedW = Math.max(MIN_NODE_WIDTH, rawW);
    const clampedH = Math.max(MIN_NODE_HEIGHT, rawH);
    nx1 = startBox.cx - clampedW / 2;
    nx2 = startBox.cx + clampedW / 2;
    ny1 = startBox.cy - clampedH / 2;
    ny2 = startBox.cy + clampedH / 2;
  } else {
    if (moveW) nx1 = Math.min(x2 - MIN_NODE_WIDTH, x1 + dx);
    if (moveE) nx2 = Math.max(x1 + MIN_NODE_WIDTH, x2 + dx);
    if (moveN) ny1 = Math.min(y2 - MIN_NODE_HEIGHT, y1 + dy);
    if (moveS) ny2 = Math.max(y1 + MIN_NODE_HEIGHT, y2 + dy);
  }

  if (lockAspect && startBox.width > 0 && startBox.height > 0) {
    const aspect = startBox.width / startBox.height;
    const curW = nx2 - nx1;
    const curH = ny2 - ny1;
    if ((moveW || moveE) && (moveN || moveS)) {
      const scaleW = curW / startBox.width;
      const scaleH = curH / startBox.height;
      const minScale = Math.max(MIN_NODE_WIDTH / startBox.width, MIN_NODE_HEIGHT / startBox.height);
      const scale = Math.max(minScale, Math.abs(scaleW - 1) >= Math.abs(scaleH - 1) ? scaleW : scaleH);
      const lockedW = startBox.width * scale;
      const lockedH = startBox.height * scale;
      if (fromCenter) {
        nx1 = startBox.cx - lockedW / 2;
        nx2 = startBox.cx + lockedW / 2;
        ny1 = startBox.cy - lockedH / 2;
        ny2 = startBox.cy + lockedH / 2;
      } else {
        if (moveW) {
          nx1 = x2 - lockedW;
          nx2 = x2;
        } else {
          nx1 = x1;
          nx2 = x1 + lockedW;
        }
        if (moveN) {
          ny1 = y2 - lockedH;
          ny2 = y2;
        } else {
          ny1 = y1;
          ny2 = y1 + lockedH;
        }
      }
    } else if (moveW || moveE) {
      const lockedH = Math.max(MIN_NODE_HEIGHT, curW / aspect);
      const lockedW = Math.max(MIN_NODE_WIDTH, lockedH * aspect);
      if (fromCenter) {
        nx1 = startBox.cx - lockedW / 2;
        nx2 = startBox.cx + lockedW / 2;
      } else if (moveW) {
        nx1 = x2 - lockedW;
        nx2 = x2;
      } else {
        nx1 = x1;
        nx2 = x1 + lockedW;
      }
      ny1 = startBox.cy - lockedH / 2;
      ny2 = startBox.cy + lockedH / 2;
    } else if (moveN || moveS) {
      const lockedW = Math.max(MIN_NODE_WIDTH, curH * aspect);
      const lockedH = Math.max(MIN_NODE_HEIGHT, lockedW / aspect);
      if (fromCenter) {
        ny1 = startBox.cy - lockedH / 2;
        ny2 = startBox.cy + lockedH / 2;
      } else if (moveN) {
        ny1 = y2 - lockedH;
        ny2 = y2;
      } else {
        ny1 = y1;
        ny2 = y1 + lockedH;
      }
      nx1 = startBox.cx - lockedW / 2;
      nx2 = startBox.cx + lockedW / 2;
    }
  }

  const guides: SnapGuide[] = [];
  const sizeMatches: SizeMatchGuide[] = [];
  const others = geometry.nodes.filter((n) => n.id !== nodeId);

  if (snap && !lockAspect && others.length > 0) {
    let snappedX = false;
    if ((moveW || moveE) && !fromCenter) {
      const edgeX = moveW ? nx1 : nx2;
      let bestDist = threshold + 1;
      let bestSnap = edgeX;
      let bestGuide: SnapGuide | null = null;
      for (const other of others) {
        for (const ox of [other.box.x, other.box.x + other.box.width, other.box.cx]) {
          const dist = Math.abs(ox - edgeX);
          if (dist <= threshold && dist < bestDist) {
            const candW = moveW ? nx2 - ox : ox - nx1;
            if (candW < MIN_NODE_WIDTH) continue;
            bestDist = dist;
            bestSnap = ox;
            bestGuide = {
              axis: "x",
              pos: ox,
              from: Math.min(ny1, other.box.y) - 14,
              to: Math.max(ny2, other.box.y + other.box.height) + 14,
            };
          }
        }
      }
      if (bestGuide) {
        if (moveW) nx1 = bestSnap;
        else nx2 = bestSnap;
        guides.push(bestGuide);
        snappedX = true;
      }
    }

    if (!snappedX && (moveW || moveE)) {
      const candW = nx2 - nx1;
      const sizeThresh = Math.min(5, threshold);
      let bestDist = sizeThresh + 1;
      let bestMatch: SvgRect | null = null;
      for (const other of others) {
        if (other.box.width < MIN_NODE_WIDTH) continue;
        const dist = Math.abs(other.box.width - candW);
        if (dist <= sizeThresh && dist < bestDist) {
          bestDist = dist;
          bestMatch = other.box;
        }
      }
      if (bestMatch) {
        const w = bestMatch.width;
        if (fromCenter) {
          nx1 = startBox.cx - w / 2;
          nx2 = startBox.cx + w / 2;
        } else if (moveW) {
          nx1 = nx2 - w;
        } else {
          nx2 = nx1 + w;
        }
        sizeMatches.push({
          axis: "w",
          value: Math.round(w),
          targetBox: {
            x: nx1,
            y: ny1,
            width: nx2 - nx1,
            height: ny2 - ny1,
            cx: (nx1 + nx2) / 2,
            cy: (ny1 + ny2) / 2,
          },
          matchBox: bestMatch,
        });
      }
    }

    let snappedY = false;
    if ((moveN || moveS) && !fromCenter) {
      const edgeY = moveN ? ny1 : ny2;
      let bestDist = threshold + 1;
      let bestSnap = edgeY;
      let bestGuide: SnapGuide | null = null;
      for (const other of others) {
        for (const oy of [other.box.y, other.box.y + other.box.height, other.box.cy]) {
          const dist = Math.abs(oy - edgeY);
          if (dist <= threshold && dist < bestDist) {
            const candH = moveN ? ny2 - oy : oy - ny1;
            if (candH < MIN_NODE_HEIGHT) continue;
            bestDist = dist;
            bestSnap = oy;
            bestGuide = {
              axis: "y",
              pos: oy,
              from: Math.min(nx1, other.box.x) - 14,
              to: Math.max(nx2, other.box.x + other.box.width) + 14,
            };
          }
        }
      }
      if (bestGuide) {
        if (moveN) ny1 = bestSnap;
        else ny2 = bestSnap;
        guides.push(bestGuide);
        snappedY = true;
      }
    }

    if (!snappedY && (moveN || moveS)) {
      const candH = ny2 - ny1;
      const sizeThresh = Math.min(5, threshold);
      let bestDist = sizeThresh + 1;
      let bestMatch: SvgRect | null = null;
      for (const other of others) {
        if (other.box.height < MIN_NODE_HEIGHT) continue;
        const dist = Math.abs(other.box.height - candH);
        if (dist <= sizeThresh && dist < bestDist) {
          bestDist = dist;
          bestMatch = other.box;
        }
      }
      if (bestMatch) {
        const h = bestMatch.height;
        if (fromCenter) {
          ny1 = startBox.cy - h / 2;
          ny2 = startBox.cy + h / 2;
        } else if (moveN) {
          ny1 = ny2 - h;
        } else {
          ny2 = ny1 + h;
        }
        sizeMatches.push({
          axis: "h",
          value: Math.round(h),
          targetBox: {
            x: nx1,
            y: ny1,
            width: nx2 - nx1,
            height: ny2 - ny1,
            cx: (nx1 + nx2) / 2,
            cy: (ny1 + ny2) / 2,
          },
          matchBox: bestMatch,
        });
      }
    }
  }

  const finalW = Math.max(MIN_NODE_WIDTH, Math.round(nx2 - nx1));
  const finalH = Math.max(MIN_NODE_HEIGHT, Math.round(ny2 - ny1));
  const fx1 = fromCenter || (!moveW && !moveE) ? startBox.cx - finalW / 2 : moveW && !moveE ? x2 - finalW : nx1;
  const fy1 = fromCenter || (!moveN && !moveS) ? startBox.cy - finalH / 2 : moveN && !moveS ? y2 - finalH : ny1;
  const box: SvgRect = {
    x: fx1,
    y: fy1,
    width: finalW,
    height: finalH,
    cx: fx1 + finalW / 2,
    cy: fy1 + finalH / 2,
  };
  // Update targetBox in sizeMatches to final rounded box.
  for (const m of sizeMatches) m.targetBox = box;

  return {
    box,
    size: [finalW, finalH],
    center: [Math.round(box.cx), Math.round(box.cy)],
    guides,
    sizeMatches,
  };
}

/**
 * Computes Lucidchart-style 8-handle resize geometry for a Mermaid subgraph (`g.cluster`) outer box.
 * Snaps dragged edges against sibling subgraphs and nodes, and shows equal-width/height match brackets
 * against sibling subgraphs so stacked groups align flush effortlessly.
 */
export function computeSubgraphResize(
  subgraphId: string,
  handle: ResizeHandle,
  startBox: SvgRect,
  dx: number,
  dy: number,
  geometry: SvgDiagramGeometry,
  options?: {
    lockAspect?: boolean;
    fromCenter?: boolean;
    snap?: boolean;
    snapThreshold?: number;
  },
): ResizeSubgraphResult {
  const lockAspect = Boolean(options?.lockAspect);
  const fromCenter = Boolean(options?.fromCenter);
  const snap = options?.snap !== false;
  const threshold = options?.snapThreshold ?? 6;

  const moveW = handle === "nw" || handle === "w" || handle === "sw";
  const moveE = handle === "ne" || handle === "e" || handle === "se";
  const moveN = handle === "nw" || handle === "n" || handle === "ne";
  const moveS = handle === "sw" || handle === "s" || handle === "se";

  const x1 = startBox.x;
  const y1 = startBox.y;
  const x2 = startBox.x + startBox.width;
  const y2 = startBox.y + startBox.height;

  let nx1 = x1;
  let nx2 = x2;
  let ny1 = y1;
  let ny2 = y2;

  if (fromCenter) {
    const rawW = moveW ? startBox.width - 2 * dx : moveE ? startBox.width + 2 * dx : startBox.width;
    const rawH = moveN ? startBox.height - 2 * dy : moveS ? startBox.height + 2 * dy : startBox.height;
    const clampedW = Math.max(MIN_CLUSTER_WIDTH, rawW);
    const clampedH = Math.max(MIN_CLUSTER_HEIGHT, rawH);
    nx1 = startBox.cx - clampedW / 2;
    nx2 = startBox.cx + clampedW / 2;
    ny1 = startBox.cy - clampedH / 2;
    ny2 = startBox.cy + clampedH / 2;
  } else {
    if (moveW) nx1 = Math.min(x2 - MIN_CLUSTER_WIDTH, x1 + dx);
    if (moveE) nx2 = Math.max(x1 + MIN_CLUSTER_WIDTH, x2 + dx);
    if (moveN) ny1 = Math.min(y2 - MIN_CLUSTER_HEIGHT, y1 + dy);
    if (moveS) ny2 = Math.max(y1 + MIN_CLUSTER_HEIGHT, y2 + dy);
  }

  if (lockAspect && startBox.width > 0 && startBox.height > 0) {
    const aspect = startBox.width / startBox.height;
    const curW = nx2 - nx1;
    const curH = ny2 - ny1;
    if ((moveW || moveE) && (moveN || moveS)) {
      const scaleW = curW / startBox.width;
      const scaleH = curH / startBox.height;
      const minScale = Math.max(MIN_CLUSTER_WIDTH / startBox.width, MIN_CLUSTER_HEIGHT / startBox.height);
      const scale = Math.max(minScale, Math.abs(scaleW - 1) >= Math.abs(scaleH - 1) ? scaleW : scaleH);
      const lockedW = startBox.width * scale;
      const lockedH = startBox.height * scale;
      if (fromCenter) {
        nx1 = startBox.cx - lockedW / 2;
        nx2 = startBox.cx + lockedW / 2;
        ny1 = startBox.cy - lockedH / 2;
        ny2 = startBox.cy + lockedH / 2;
      } else {
        if (moveW) {
          nx1 = x2 - lockedW;
          nx2 = x2;
        } else {
          nx1 = x1;
          nx2 = x1 + lockedW;
        }
        if (moveN) {
          ny1 = y2 - lockedH;
          ny2 = y2;
        } else {
          ny1 = y1;
          ny2 = y1 + lockedH;
        }
      }
    } else if (moveW || moveE) {
      const lockedH = Math.max(MIN_CLUSTER_HEIGHT, curW / aspect);
      const lockedW = Math.max(MIN_CLUSTER_WIDTH, lockedH * aspect);
      if (fromCenter) {
        nx1 = startBox.cx - lockedW / 2;
        nx2 = startBox.cx + lockedW / 2;
      } else if (moveW) {
        nx1 = x2 - lockedW;
        nx2 = x2;
      } else {
        nx1 = x1;
        nx2 = x1 + lockedW;
      }
      ny1 = startBox.cy - lockedH / 2;
      ny2 = startBox.cy + lockedH / 2;
    } else if (moveN || moveS) {
      const lockedW = Math.max(MIN_CLUSTER_WIDTH, curH * aspect);
      const lockedH = Math.max(MIN_CLUSTER_HEIGHT, lockedW / aspect);
      if (fromCenter) {
        ny1 = startBox.cy - lockedH / 2;
        ny2 = startBox.cy + lockedH / 2;
      } else if (moveN) {
        ny1 = y2 - lockedH;
        ny2 = y2;
      } else {
        ny1 = y1;
        ny2 = y1 + lockedH;
      }
      nx1 = startBox.cx - lockedW / 2;
      nx2 = startBox.cx + lockedW / 2;
    }
  }

  const guides: SnapGuide[] = [];
  const sizeMatches: SizeMatchGuide[] = [];
  const siblingSubgraphs = geometry.subgraphs.filter((sg) => sg.id !== subgraphId);
  const edgeSnapBoxes: SvgRect[] = [...siblingSubgraphs.map((s) => s.box), ...geometry.nodes.map((n) => n.box)];

  if (snap && !lockAspect) {
    let snappedX = false;
    if ((moveW || moveE) && !fromCenter && edgeSnapBoxes.length > 0) {
      const edgeX = moveW ? nx1 : nx2;
      let bestDist = threshold + 1;
      let bestSnap = edgeX;
      let bestGuide: SnapGuide | null = null;
      for (const other of edgeSnapBoxes) {
        for (const ox of [other.x, other.x + other.width, other.cx]) {
          const dist = Math.abs(ox - edgeX);
          if (dist <= threshold && dist < bestDist) {
            const candW = moveW ? nx2 - ox : ox - nx1;
            if (candW < MIN_CLUSTER_WIDTH) continue;
            bestDist = dist;
            bestSnap = ox;
            bestGuide = {
              axis: "x",
              pos: ox,
              from: Math.min(ny1, other.y) - 14,
              to: Math.max(ny2, other.y + other.height) + 14,
            };
          }
        }
      }
      if (bestGuide) {
        if (moveW) nx1 = bestSnap;
        else nx2 = bestSnap;
        guides.push(bestGuide);
        snappedX = true;
      }
    }

    if (!snappedX && (moveW || moveE) && siblingSubgraphs.length > 0) {
      const candW = nx2 - nx1;
      const sizeThresh = Math.min(6, threshold);
      let bestDist = sizeThresh + 1;
      let bestMatch: SvgRect | null = null;
      for (const sg of siblingSubgraphs) {
        if (sg.box.width < MIN_CLUSTER_WIDTH) continue;
        const dist = Math.abs(sg.box.width - candW);
        if (dist <= sizeThresh && dist < bestDist) {
          bestDist = dist;
          bestMatch = sg.box;
        }
      }
      if (bestMatch) {
        const w = bestMatch.width;
        if (fromCenter) {
          nx1 = startBox.cx - w / 2;
          nx2 = startBox.cx + w / 2;
        } else if (moveW) {
          nx1 = nx2 - w;
        } else {
          nx2 = nx1 + w;
        }
        sizeMatches.push({
          axis: "w",
          value: Math.round(w),
          targetBox: {
            x: nx1,
            y: ny1,
            width: nx2 - nx1,
            height: ny2 - ny1,
            cx: (nx1 + nx2) / 2,
            cy: (ny1 + ny2) / 2,
          },
          matchBox: bestMatch,
        });
      }
    }

    let snappedY = false;
    if ((moveN || moveS) && !fromCenter && edgeSnapBoxes.length > 0) {
      const edgeY = moveN ? ny1 : ny2;
      let bestDist = threshold + 1;
      let bestSnap = edgeY;
      let bestGuide: SnapGuide | null = null;
      for (const other of edgeSnapBoxes) {
        for (const oy of [other.y, other.y + other.height, other.cy]) {
          const dist = Math.abs(oy - edgeY);
          if (dist <= threshold && dist < bestDist) {
            const candH = moveN ? ny2 - oy : oy - ny1;
            if (candH < MIN_CLUSTER_HEIGHT) continue;
            bestDist = dist;
            bestSnap = oy;
            bestGuide = {
              axis: "y",
              pos: oy,
              from: Math.min(nx1, other.x) - 14,
              to: Math.max(nx2, other.x + other.width) + 14,
            };
          }
        }
      }
      if (bestGuide) {
        if (moveN) ny1 = bestSnap;
        else ny2 = bestSnap;
        guides.push(bestGuide);
        snappedY = true;
      }
    }

    if (!snappedY && (moveN || moveS) && siblingSubgraphs.length > 0) {
      const candH = ny2 - ny1;
      const sizeThresh = Math.min(6, threshold);
      let bestDist = sizeThresh + 1;
      let bestMatch: SvgRect | null = null;
      for (const sg of siblingSubgraphs) {
        if (sg.box.height < MIN_CLUSTER_HEIGHT) continue;
        const dist = Math.abs(sg.box.height - candH);
        if (dist <= sizeThresh && dist < bestDist) {
          bestDist = dist;
          bestMatch = sg.box;
        }
      }
      if (bestMatch) {
        const h = bestMatch.height;
        if (fromCenter) {
          ny1 = startBox.cy - h / 2;
          ny2 = startBox.cy + h / 2;
        } else if (moveN) {
          ny1 = ny2 - h;
        } else {
          ny2 = ny1 + h;
        }
        sizeMatches.push({
          axis: "h",
          value: Math.round(h),
          targetBox: {
            x: nx1,
            y: ny1,
            width: nx2 - nx1,
            height: ny2 - ny1,
            cx: (nx1 + nx2) / 2,
            cy: (ny1 + ny2) / 2,
          },
          matchBox: bestMatch,
        });
      }
    }
  }

  const finalW = Math.max(MIN_CLUSTER_WIDTH, Math.round(nx2 - nx1));
  const finalH = Math.max(MIN_CLUSTER_HEIGHT, Math.round(ny2 - ny1));
  const fx1 = fromCenter || (!moveW && !moveE) ? startBox.cx - finalW / 2 : moveW && !moveE ? x2 - finalW : nx1;
  const fy1 = fromCenter || (!moveN && !moveS) ? startBox.cy - finalH / 2 : moveN && !moveS ? y2 - finalH : ny1;
  const rx = Math.round(fx1);
  const ry = Math.round(fy1);
  const box: SvgRect = {
    x: rx,
    y: ry,
    width: finalW,
    height: finalH,
    cx: rx + finalW / 2,
    cy: ry + finalH / 2,
  };
  for (const m of sizeMatches) m.targetBox = box;

  return {
    box,
    rect: [rx, ry, finalW, finalH],
    size: [finalW, finalH],
    guides,
    sizeMatches,
  };
}

// ---------------------------------------------------------------------------
// Lucidchart-style Quick-Add placement & Multi-Select Align / Distribute math
// ---------------------------------------------------------------------------

export interface QuickAddPreview {
  box: SvgRect;
  start: SvgPoint;
  end: SvgPoint;
  toSide: EdgePortSide;
}

export function oppositePortSide(side: EdgePortSide): EdgePortSide {
  switch (side) {
    case "n":
      return "s";
    case "e":
      return "w";
    case "s":
      return "n";
    case "w":
      return "e";
  }
}

function rectsOverlap(a: SvgRect, b: SvgRect, margin = 12): boolean {
  return (
    a.x - margin < b.x + b.width &&
    a.x + a.width + margin > b.x &&
    a.y - margin < b.y + b.height &&
    a.y + a.height + margin > b.y
  );
}

/**
 * Computes a collision-free Lucidchart Quick-Add ghost node position along `side`
 * from `sourceNode`, branching perpendicularly if space is already occupied.
 */
export function computeQuickAddPreview(
  sourceNode: SvgNodeGeometry,
  side: EdgePortSide,
  allNodes: readonly SvgNodeGeometry[],
): QuickAddPreview {
  const width = Math.max(96, Math.min(140, Math.round(sourceNode.box.width)));
  const height = Math.max(38, Math.min(54, Math.round(sourceNode.box.height)));
  const gapX = 72;
  const gapY = 56;
  const horiz = side === "e" || side === "w";

  const baseCx =
    side === "e"
      ? sourceNode.box.x + sourceNode.box.width + gapX + width / 2
      : side === "w"
        ? sourceNode.box.x - gapX - width / 2
        : sourceNode.box.cx;
  const baseCy =
    side === "s"
      ? sourceNode.box.y + sourceNode.box.height + gapY + height / 2
      : side === "n"
        ? sourceNode.box.y - gapY - height / 2
        : sourceNode.box.cy;

  const makeBox = (cx: number, cy: number): SvgRect => ({
    x: cx - width / 2,
    y: cy - height / 2,
    width,
    height,
    cx,
    cy,
  });

  const branchStep = horiz ? height + 32 : width + 32;
  const offsets = [0, 1, -1, 2, -2, 3, -3, 4, -4];
  let chosen = makeBox(baseCx, baseCy);
  for (const mult of offsets) {
    const cand = horiz ? makeBox(baseCx, baseCy + mult * branchStep) : makeBox(baseCx + mult * branchStep, baseCy);
    if (!allNodes.some((n) => rectsOverlap(cand, n.box, 10))) {
      chosen = cand;
      break;
    }
  }

  const toSide = oppositePortSide(side);
  return {
    box: chosen,
    start: portPointOfBox(sourceNode.box, side),
    end: portPointOfBox(chosen, toSide),
    toSide,
  };
}

export type AlignKind = "left" | "centerH" | "right" | "top" | "middleV" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";

/** Computes target center coordinates `[cx, cy]` aligning 2+ selected nodes along the requested edge or axis. */
export function computeAlignedPositions(
  selectedNodes: readonly SvgNodeGeometry[],
  kind: AlignKind,
): Record<string, [number, number]> {
  if (selectedNodes.length < 2) return {};
  const minX = Math.min(...selectedNodes.map((n) => n.box.x));
  const maxX = Math.max(...selectedNodes.map((n) => n.box.x + n.box.width));
  const minY = Math.min(...selectedNodes.map((n) => n.box.y));
  const maxY = Math.max(...selectedNodes.map((n) => n.box.y + n.box.height));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  const out: Record<string, [number, number]> = {};
  for (const n of selectedNodes) {
    let cx = n.box.cx;
    let cy = n.box.cy;
    switch (kind) {
      case "left":
        cx = minX + n.box.width / 2;
        break;
      case "centerH":
        cx = midX;
        break;
      case "right":
        cx = maxX - n.box.width / 2;
        break;
      case "top":
        cy = minY + n.box.height / 2;
        break;
      case "middleV":
        cy = midY;
        break;
      case "bottom":
        cy = maxY - n.box.height / 2;
        break;
    }
    out[n.id] = [Math.round(cx), Math.round(cy)];
  }
  return out;
}

/** Computes target center coordinates `[cx, cy]` evenly distributing 3+ selected nodes along `axis`. */
export function computeDistributedPositions(
  selectedNodes: readonly SvgNodeGeometry[],
  axis: DistributeAxis,
): Record<string, [number, number]> {
  if (selectedNodes.length < 3) return {};
  const sorted = [...selectedNodes].sort((a, b) => (axis === "horizontal" ? a.box.cx - b.box.cx : a.box.cy - b.box.cy));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const out: Record<string, [number, number]> = {};

  if (axis === "horizontal") {
    const totalSpan = last.box.x + last.box.width - first.box.x;
    const totalSizes = sorted.reduce((sum, n) => sum + n.box.width, 0);
    const gap = (totalSpan - totalSizes) / (sorted.length - 1);
    if (gap >= 0) {
      let cursor = first.box.x;
      for (const n of sorted) {
        out[n.id] = [Math.round(cursor + n.box.width / 2), Math.round(n.box.cy)];
        cursor += n.box.width + gap;
      }
    } else {
      const step = (last.box.cx - first.box.cx) / (sorted.length - 1);
      sorted.forEach((n, idx) => {
        out[n.id] = [Math.round(first.box.cx + idx * step), Math.round(n.box.cy)];
      });
    }
  } else {
    const totalSpan = last.box.y + last.box.height - first.box.y;
    const totalSizes = sorted.reduce((sum, n) => sum + n.box.height, 0);
    const gap = (totalSpan - totalSizes) / (sorted.length - 1);
    if (gap >= 0) {
      let cursor = first.box.y;
      for (const n of sorted) {
        out[n.id] = [Math.round(n.box.cx), Math.round(cursor + n.box.height / 2)];
        cursor += n.box.height + gap;
      }
    } else {
      const step = (last.box.cy - first.box.cy) / (sorted.length - 1);
      sorted.forEach((n, idx) => {
        out[n.id] = [Math.round(n.box.cx), Math.round(first.box.cy + idx * step)];
      });
    }
  }
  return out;
}
