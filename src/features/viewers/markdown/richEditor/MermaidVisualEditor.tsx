/**
 * Visual Mermaid diagram editor for Markdown Live Preview.
 *
 * Implements three progressive states:
 * 1. Reading (quiet SVG + hover pill `Edit` · `Code` · `Expand`)
 * 2. Inline Quick-Edit (toolbar, direct SVG selection, drag-to-connect ports,
 *    freeform node dragging + snap guides, edge bend handles, contextual inspector)
 * 3. Expanded Focus Canvas (full-pane dot-grid workspace with shape palette,
 *    pan/zoom, marquee multi-select, and collapsible live Mermaid source drawer)
 *
 * Supports:
 * - Phase 1 & 2 full visual graph editing on `flowchart` / `graph`
 * - Structured item editing on `sequenceDiagram`, `stateDiagram`, `classDiagram`, `erDiagram`
 * - Graceful fallback (pan/zoom + inline item label editing where supported) on
 *   `pie`, `gantt`, `timeline`, `journey`, and other chart types.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Icon } from "@/ui";
import {
  applyMermaidLayoutToSvg,
  computeAlignedPositions,
  computeDistributedPositions,
  computeQuickAddPreview,
  computeSnapGuides,
  extractSvgGeometry,
  nearestPortSide,
  portPointOfBox,
  type AlignKind,
  type DistributeAxis,
  type SnapGuide,
  type SvgDiagramGeometry,
  type SvgPoint,
  type SvgRect,
} from "../mermaidLayout";
import {
  FLOWCHART_SHAPES,
  addFlowchartEdge,
  addFlowchartNode,
  addStructuredItem,
  clearMermaidLayout,
  deleteFlowchartEdge,
  deleteFlowchartNodes,
  deleteStructuredItem,
  detectMermaidDiagramKind,
  duplicateFlowchartNodes,
  hasMermaidLayout,
  mermaidLabelToEditableText,
  moveNodeToSubgraph,
  normalizeEdgeLayout,
  parseFallbackItems,
  parseFlowchart,
  parseMermaidLayout,
  parseStructuredDiagram,
  renameFallbackItem,
  renameFlowchartEdge,
  renameFlowchartNode,
  renameFlowchartSubgraph,
  renameStructuredItem,
  reorderSequenceMessage,
  reverseFlowchartEdge,
  rewireFlowchartEdge,
  setFlowchartDirection,
  setFlowchartEdgeLinkStyle,
  setFlowchartEdgeStyle,
  setFlowchartNodeShape,
  setFlowchartNodeStyle,
  wrapNodesInSubgraph,
  writeMermaidLayout,
  type EdgePortSide,
  type EdgeRouteStyle,
  type FlowchartDirection,
  type FlowchartEdgeArrowhead,
  type FlowchartEdgeLineStyle,
  type FlowchartNodeShape,
  type FlowchartNodeStyle,
} from "../mermaidVisualModel";
import styles from "./MermaidVisualEditor.module.css";

export interface MermaidVisualEditorProps {
  source: string;
  mermaidSvg?: string;
  mermaidWidth?: number;
  mermaidError?: string;
  editable: boolean;
  editingSource: boolean;
  onToggleSource: () => void;
  onChangeSource: (nextSource: string) => void;
  onUndo: () => void;
  onRedo: () => void;
}

interface ColorPreset {
  id: string;
  label: string;
  fill?: string;
  stroke?: string;
  color?: string;
}

/** Mermaid diagram data presets (written into Mermaid `style` / `linkStyle` syntax). */
const NODE_COLOR_PRESETS: readonly ColorPreset[] = [
  { id: "default", label: "Default color" },
  { id: "blue", label: "Blue", fill: "#dbeafe", stroke: "#2563eb", color: "#1e3a8a" },
  { id: "green", label: "Green", fill: "#dcfce7", stroke: "#16a34a", color: "#14532d" },
  { id: "amber", label: "Amber", fill: "#fef3c7", stroke: "#d97706", color: "#78350f" },
  { id: "rose", label: "Rose", fill: "#ffe4e6", stroke: "#e11d48", color: "#881337" },
  { id: "purple", label: "Purple", fill: "#f3e8ff", stroke: "#9333ea", color: "#581c87" },
  { id: "slate", label: "Slate", fill: "#f1f5f9", stroke: "#475569", color: "#0f172a" },
];

const EDGE_COLOR_PRESETS: readonly { id: string; label: string; stroke?: string }[] = [
  { id: "default", label: "Default color" },
  { id: "blue", label: "Blue", stroke: "#2563eb" },
  { id: "green", label: "Green", stroke: "#16a34a" },
  { id: "amber", label: "Amber", stroke: "#d97706" },
  { id: "rose", label: "Rose", stroke: "#e11d48" },
  { id: "purple", label: "Purple", stroke: "#9333ea" },
];

const DIRECTIONS: readonly FlowchartDirection[] = ["TD", "LR", "BT", "RL"];

const EDGE_LINE_STYLES: readonly { id: FlowchartEdgeLineStyle; label: string }[] = [
  { id: "solid", label: "Solid" },
  { id: "dashed", label: "Dashed" },
  { id: "thick", label: "Thick" },
  { id: "invisible", label: "Invisible" },
];

const EDGE_ARROWHEADS: readonly { id: FlowchartEdgeArrowhead; label: string }[] = [
  { id: "arrow", label: "Arrow" },
  { id: "bidirectional", label: "Both" },
  { id: "open", label: "None" },
  { id: "circle", label: "Circle" },
  { id: "cross", label: "Cross" },
];

const EDGE_ROUTE_STYLES: readonly { id: EdgeRouteStyle; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "straight", label: "Straight" },
  { id: "curved", label: "Curved" },
  { id: "elbow", label: "Elbow" },
];

const SHAPE_LABELS: Record<FlowchartNodeShape, string> = {
  rect: "Rectangle",
  rounded: "Rounded",
  stadium: "Stadium",
  diamond: "Diamond",
  cylinder: "Cylinder",
  hexagon: "Hexagon",
  circle: "Circle",
  subroutine: "Subroutine",
  parallelogram: "Parallelogram",
};

function ShapeGlyph({ shape }: { shape: FlowchartNodeShape }) {
  switch (shape) {
    case "rounded":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "stadium":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" rx="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "diamond":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="8,1 15,6 8,11 1,6" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "cylinder":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <ellipse cx="8" cy="3" rx="6" ry="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M2 3v6c0 1.1 2.7 2 6 2s6-.9 6-2V3" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      );
    case "hexagon":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="4,1.5 12,1.5 15,6 12,10.5 4,10.5 1,6" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "circle":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "subroutine":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <line x1="4" y1="1.5" x2="4" y2="10.5" stroke="currentColor" strokeWidth="1.2" />
          <line x1="12" y1="1.5" x2="12" y2="10.5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      );
    case "parallelogram":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="3.5,1.5 15,1.5 12.5,10.5 1,10.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    default:
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
  }
}

const PROMPT_SHAPES: readonly FlowchartNodeShape[] = ["rect", "rounded", "diamond", "cylinder", "stadium", "circle"];

const ALIGN_ACTIONS: readonly { id: AlignKind; label: string }[] = [
  { id: "left", label: "Align left" },
  { id: "centerH", label: "Align center" },
  { id: "right", label: "Align right" },
  { id: "top", label: "Align top" },
  { id: "middleV", label: "Align middle" },
  { id: "bottom", label: "Align bottom" },
];

function AlignGlyph({ kind }: { kind: AlignKind | DistributeAxis }) {
  switch (kind) {
    case "left":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="1.5" y1="1" x2="1.5" y2="11" stroke="currentColor" strokeWidth="1.3" />
          <rect x="3" y="2.5" width="7" height="2.5" rx="0.5" fill="currentColor" />
          <rect x="3" y="7" width="4.5" height="2.5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "centerH":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="6" y1="1" x2="6" y2="11" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2" y="2.5" width="8" height="2.5" rx="0.5" fill="currentColor" />
          <rect x="3.5" y="7" width="5" height="2.5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "right":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="10.5" y1="1" x2="10.5" y2="11" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2" y="2.5" width="7" height="2.5" rx="0.5" fill="currentColor" />
          <rect x="4.5" y="7" width="4.5" height="2.5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "top":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="1" y1="1.5" x2="11" y2="1.5" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2.5" y="3" width="2.5" height="7" rx="0.5" fill="currentColor" />
          <rect x="7" y="3" width="2.5" height="4.5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "middleV":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="1" y1="6" x2="11" y2="6" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2.5" y="2" width="2.5" height="8" rx="0.5" fill="currentColor" />
          <rect x="7" y="3.5" width="2.5" height="5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "bottom":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="1" y1="10.5" x2="11" y2="10.5" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2.5" y="2" width="2.5" height="7" rx="0.5" fill="currentColor" />
          <rect x="7" y="4.5" width="2.5" height="4.5" rx="0.5" fill="currentColor" />
        </svg>
      );
    case "horizontal":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect x="1" y="2.5" width="2.2" height="7" rx="0.5" fill="currentColor" />
          <rect x="4.9" y="2.5" width="2.2" height="7" rx="0.5" fill="currentColor" />
          <rect x="8.8" y="2.5" width="2.2" height="7" rx="0.5" fill="currentColor" />
        </svg>
      );
    default:
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect x="2.5" y="1" width="7" height="2.2" rx="0.5" fill="currentColor" />
          <rect x="2.5" y="4.9" width="7" height="2.2" rx="0.5" fill="currentColor" />
          <rect x="2.5" y="8.8" width="7" height="2.2" rx="0.5" fill="currentColor" />
        </svg>
      );
  }
}

type InlineLabelTarget =
  | { kind: "node"; id: string; xPct: number; yPct: number; initial: string; selectAll?: boolean }
  | { kind: "edge"; index: number; xPct: number; yPct: number; initial: string; selectAll?: boolean }
  | { kind: "subgraph"; id: string; xPct: number; yPct: number; initial: string; selectAll?: boolean };

interface ShapePromptState {
  fromId: string;
  fromPort?: EdgePortSide;
  startSvg: SvgPoint;
  dropSvg: SvgPoint;
  xPct: number;
  yPct: number;
}

type ContextMenuState =
  | { kind: "node"; nodeId: string; xPct: number; yPct: number }
  | { kind: "edge"; edgeIndex: number; xPct: number; yPct: number }
  | { kind: "canvas"; svgPt: SvgPoint; xPct: number; yPct: number };

interface CopiedFlowchartClipboard {
  nodes: Array<{
    oldId: string;
    label: string;
    shape: FlowchartNodeShape;
    style?: FlowchartNodeStyle;
    subgraphId: string | null;
    cx: number;
    cy: number;
  }>;
  edges: Array<{
    from: string;
    to: string;
    label: string;
    lineStyle: FlowchartEdgeLineStyle;
    arrowhead: FlowchartEdgeArrowhead;
  }>;
  pasteCount: number;
}

type DragSession =
  | {
      kind: "moveNodes";
      nodeIds: string[];
      startSvg: SvgPoint;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      baseGeometry: SvgDiagramGeometry;
      duplicateOnDrop: boolean;
      moved: boolean;
      lastDx: number;
      lastDy: number;
    }
  | {
      kind: "connect";
      fromId: string;
      fromPort?: EdgePortSide;
      pointerDownSvg: SvgPoint;
      startSvg: SvgPoint;
      currentSvg: SvgPoint;
    }
  | {
      kind: "rewireEdge";
      edgeIndex: number;
      end: "from" | "to";
      anchorSvg: SvgPoint;
      currentSvg: SvgPoint;
      moved: boolean;
    }
  | {
      kind: "bendEdge";
      edgeIndex: number;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      elbowAxis?: "x" | "y" | "both";
      anchorControl: SvgPoint;
      currentSvg: SvgPoint;
      moved: boolean;
    }
  | {
      kind: "marquee";
      startSvg: SvgPoint;
      currentSvg: SvgPoint;
      captured: boolean;
    }
  | {
      kind: "pan";
      startClientX: number;
      startClientY: number;
      startPanX: number;
      startPanY: number;
    };

function clientToSvgPoint(
  svgEl: SVGSVGElement,
  clientX: number,
  clientY: number,
  vb: SvgDiagramGeometry["viewBox"],
): SvgPoint {
  const rect = svgEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { x: vb.x, y: vb.y };
  return {
    x: vb.x + ((clientX - rect.left) / rect.width) * vb.width,
    y: vb.y + ((clientY - rect.top) / rect.height) * vb.height,
  };
}

function pointInBox(pt: SvgPoint, box: { x: number; y: number; width: number; height: number }): boolean {
  return pt.x >= box.x && pt.x <= box.x + box.width && pt.y >= box.y && pt.y <= box.y + box.height;
}

interface MagneticSnapTarget {
  nodeId: string;
  /** `"port"` locks a specific N/E/S/W border dot; `"smart"` attaches dynamically to the node body (Lucidchart Smart Line). */
  mode: "smart" | "port";
  side: EdgePortSide;
  point: SvgPoint;
}

function findMagneticSnapTarget(
  pt: SvgPoint,
  fromPt: SvgPoint,
  geometry: SvgDiagramGeometry,
  excludeNodeId?: string,
  portRadius = 14,
): MagneticSnapTarget | null {
  const sides: readonly EdgePortSide[] = ["n", "e", "s", "w"];
  let bestPort: MagneticSnapTarget | null = null;
  let bestPortDist = portRadius;

  for (const node of geometry.nodes) {
    if (node.id === excludeNodeId) continue;
    const distCenter = Math.hypot(pt.x - node.box.cx, pt.y - node.box.cy);
    const inside = pointInBox(pt, node.box);
    for (const side of sides) {
      const portPt = portPointOfBox(node.box, side);
      const dist = Math.hypot(pt.x - portPt.x, pt.y - portPt.y);
      // Prefer explicit border port when close to a N/E/S/W dot (and nearer the border dot than the node interior center).
      if (dist <= bestPortDist && (!inside || dist <= distCenter)) {
        bestPortDist = dist;
        bestPort = { nodeId: node.id, mode: "port", side, point: portPt };
      }
    }
  }
  if (bestPort) return bestPort;

  // Interior body hit -> Smart Line (auto-picks closest side dynamically as nodes move).
  const bodyMargin = 6;
  for (const node of geometry.nodes) {
    if (node.id === excludeNodeId) continue;
    const expanded = {
      x: node.box.x - bodyMargin,
      y: node.box.y - bodyMargin,
      width: node.box.width + bodyMargin * 2,
      height: node.box.height + bodyMargin * 2,
    };
    if (!pointInBox(pt, expanded)) continue;
    const side = nearestPortSide(node.box, fromPt);
    return {
      nodeId: node.id,
      mode: "smart",
      side,
      point: portPointOfBox(node.box, side),
    };
  }
  return null;
}

function clampPct(pct: number): number {
  return Math.max(8, Math.min(92, pct));
}

function pinCurrentNodePositions(
  nextSource: string,
  geom: SvgDiagramGeometry | null,
  extraPos?: Record<string, [number, number]>,
): string {
  if (!geom || geom.nodes.length === 0) return nextSource;
  const model = parseFlowchart(nextSource);
  const validIds = model ? new Set(model.nodes.map((n) => n.id)) : null;
  const layout = parseMermaidLayout(nextSource);
  const pos: Record<string, [number, number]> = { ...(layout.pos ?? {}) };
  for (const n of geom.nodes) {
    if (validIds && !validIds.has(n.id)) continue;
    pos[n.id] = [Math.round(n.box.cx), Math.round(n.box.cy)];
  }
  if (extraPos) {
    for (const [id, pt] of Object.entries(extraPos)) {
      pos[id] = [Math.round(pt[0]), Math.round(pt[1])];
    }
  }
  return writeMermaidLayout(nextSource, {
    nodes: {},
    pos,
    ...(layout.edges ? { edges: layout.edges } : {}),
  });
}

export function MermaidVisualEditor({
  source,
  mermaidSvg,
  mermaidWidth,
  mermaidError,
  editable,
  editingSource,
  onToggleSource,
  onChangeSource,
  onUndo,
  onRedo,
}: MermaidVisualEditorProps) {
  const kind = useMemo(() => detectMermaidDiagramKind(source), [source]);
  const flowchart = useMemo(() => (kind.mode === "flowchart" ? parseFlowchart(source) : null), [kind.mode, source]);
  const structuredItems = useMemo(
    () => (kind.mode === "structured" ? parseStructuredDiagram(source) : []),
    [kind.mode, source],
  );
  const fallbackItems = useMemo(
    () => (kind.mode === "fallback" && kind.supportsItemLabels ? parseFallbackItems(source) : []),
    [kind.mode, kind.supportsItemLabels, source],
  );
  const customLayoutActive = useMemo(() => hasMermaidLayout(source), [source]);

  const [inlineEditing, setInlineEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [showExpandedSource, setShowExpandedSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<SvgPoint>({ x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [snapTarget, setSnapTarget] = useState<MagneticSnapTarget | null>(null);

  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIndex, setSelectedEdgeIndex] = useState<number | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredPort, setHoveredPort] = useState<{ nodeId: string; side: EdgePortSide } | null>(null);
  const [hoveredSubgraphDrop, setHoveredSubgraphDrop] = useState<string | null>(null);
  const [inlineLabel, setInlineLabel] = useState<InlineLabelTarget | null>(null);
  const [inlineLabelDraft, setInlineLabelDraft] = useState("");
  const [shapePrompt, setShapePrompt] = useState<ShapePromptState | null>(null);
  const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [connectPreview, setConnectPreview] = useState<{ from: SvgPoint; to: SvgPoint } | null>(null);
  const [duplicateGhosts, setDuplicateGhosts] = useState<Array<{ id: string; box: SvgRect }>>([]);
  const [marqueeRect, setMarqueeRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  // Structured / fallback selected item editing
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [itemEditDraft, setItemEditDraft] = useState("");
  const [editingItem, setEditingItem] = useState(false);

  const [geometry, setGeometry] = useState<SvgDiagramGeometry | null>(null);
  const inlineSvgHostRef = useRef<HTMLDivElement>(null);
  const expandedSvgHostRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const overlaySvgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const inlineInputRef = useRef<HTMLTextAreaElement>(null);
  const inlineLabelActiveRef = useRef<{ target: InlineLabelTarget; draft: string } | null>(null);
  const justCommittedInlineLabelRef = useRef(false);
  const clipboardRef = useRef<CopiedFlowchartClipboard | null>(null);
  const [hasCopiedNodes, setHasCopiedNodes] = useState(false);
  const expandedCloseFocusRef = useRef<HTMLDivElement>(null);

  // Keep SVG markup object reference stable so React never remounts `<svg>` across debounce/error states.
  const mermaidMarkup = useMemo(() => (mermaidSvg ? { __html: mermaidSvg } : undefined), [mermaidSvg]);
  const isVisualActive = editable && (inlineEditing || expanded);

  const getActiveSvg = useCallback((): SVGSVGElement | null => {
    const host = expanded ? expandedSvgHostRef.current : inlineSvgHostRef.current;
    return host?.querySelector<SVGSVGElement>("svg") ?? null;
  }, [expanded]);

  useLayoutEffect(() => {
    if (!isVisualActive || kind.mode !== "flowchart" || !mermaidSvg) return;
    const sync = () => {
      const svg = getActiveSvg();
      setGeometry(svg ? extractSvgGeometry(svg, source) : null);
    };
    const raf = requestAnimationFrame(sync);
    // Also run synchronously on microtask for jsdom / immediate test interactions.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) sync();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [getActiveSvg, isVisualActive, kind.mode, mermaidSvg, source]);

  // Derive active selections filtered against current flowchart nodes/edges (avoids stale IDs without effect setState).
  const activeSelectedNodeIds = useMemo(() => {
    if (!flowchart) return [];
    const valid = new Set(flowchart.nodes.map((n) => n.id));
    return selectedNodeIds.filter((id) => valid.has(id));
  }, [flowchart, selectedNodeIds]);

  const activeSelectedEdgeIndex = useMemo(() => {
    if (!flowchart || selectedEdgeIndex === null) return null;
    return selectedEdgeIndex < flowchart.edges.length ? selectedEdgeIndex : null;
  }, [flowchart, selectedEdgeIndex]);

  useEffect(() => {
    if (!inlineLabel) return;
    const input = inlineInputRef.current;
    if (!input) return;
    input.focus();
    if (inlineLabel.selectAll === false) {
      const len = input.value.length;
      input.setSelectionRange(len, len);
    } else {
      input.select();
    }
  }, [inlineLabel]);

  // Release Space-pan smoothly if Space is released anywhere or window loses focus.
  useEffect(() => {
    if (!spacePanning) return;
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === " ") setSpacePanning(false);
    };
    const onBlur = () => setSpacePanning(false);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [spacePanning]);

  const quickAddPreview = useMemo(() => {
    if (!hoveredPort || !geometry || connectPreview || shapePrompt || inlineLabel || contextMenu) return null;
    const portsVisibleForNode =
      hoveredNodeId === hoveredPort.nodeId || activeSelectedNodeIds.includes(hoveredPort.nodeId);
    if (!portsVisibleForNode) return null;
    const srcNode = geometry.nodes.find((n) => n.id === hoveredPort.nodeId);
    if (!srcNode) return null;
    return computeQuickAddPreview(srcNode, hoveredPort.side, geometry.nodes);
  }, [
    activeSelectedNodeIds,
    connectPreview,
    contextMenu,
    geometry,
    hoveredNodeId,
    hoveredPort,
    inlineLabel,
    shapePrompt,
  ]);

  const commitSource = useCallback(
    (next: string) => {
      if (next !== source) onChangeSource(next);
    },
    [onChangeSource, source],
  );

  const openInlineLabelForNode = useCallback(
    (
      nodeId: string,
      opts?: {
        geom?: SvgDiagramGeometry | null;
        seedDraft?: string;
        selectAll?: boolean;
        point?: SvgPoint;
        sourceOverride?: string;
      },
    ) => {
      const activeSrc = opts?.sourceOverride ?? source;
      const model = parseFlowchart(activeSrc);
      const node = model?.nodes.find((n) => n.id === nodeId);
      const g = opts?.geom ?? geometry;
      const ng = g?.nodes.find((n) => n.id === nodeId);
      const anchor = opts?.point ?? (ng ? { x: ng.box.cx, y: ng.box.cy } : null);
      const xPct =
        anchor && g && g.viewBox.width > 0 ? clampPct(((anchor.x - g.viewBox.x) / g.viewBox.width) * 100) : 50;
      const yPct =
        anchor && g && g.viewBox.height > 0 ? clampPct(((anchor.y - g.viewBox.y) / g.viewBox.height) * 100) : 50;
      const initial = opts?.seedDraft ?? mermaidLabelToEditableText(node?.label ?? nodeId);
      const nextTarget: InlineLabelTarget = {
        kind: "node",
        id: nodeId,
        xPct,
        yPct,
        initial,
        selectAll: opts?.selectAll,
      };
      inlineLabelActiveRef.current = { target: nextTarget, draft: initial };
      setInlineLabel(nextTarget);
      setInlineLabelDraft(initial);
    },
    [geometry, source],
  );

  const openInlineLabelForEdge = useCallback(
    (edgeIndex: number, opts?: { seedDraft?: string; selectAll?: boolean }) => {
      const edge = flowchart?.edges[edgeIndex];
      const eg = geometry?.edges.find((e) => e.index === edgeIndex);
      const xPct =
        eg && geometry && geometry.viewBox.width > 0
          ? clampPct(((eg.mid.x - geometry.viewBox.x) / geometry.viewBox.width) * 100)
          : 50;
      const yPct =
        eg && geometry && geometry.viewBox.height > 0
          ? clampPct(((eg.mid.y - geometry.viewBox.y) / geometry.viewBox.height) * 100)
          : 50;
      const initial = opts?.seedDraft ?? mermaidLabelToEditableText(edge?.label ?? "");
      const nextTarget: InlineLabelTarget = {
        kind: "edge",
        index: edgeIndex,
        xPct,
        yPct,
        initial,
        selectAll: opts?.selectAll,
      };
      inlineLabelActiveRef.current = { target: nextTarget, draft: initial };
      setInlineLabel(nextTarget);
      setInlineLabelDraft(initial);
    },
    [flowchart, geometry],
  );

  const openInlineLabelForSubgraph = useCallback(
    (subgraphId: string) => {
      const sg = flowchart?.subgraphs.find((s) => s.id === subgraphId);
      const sgg = geometry?.subgraphs.find((s) => s.id === subgraphId);
      const xPct =
        sgg && geometry && geometry.viewBox.width > 0
          ? ((sgg.box.cx - geometry.viewBox.x) / geometry.viewBox.width) * 100
          : 50;
      const yPct =
        sgg && geometry && geometry.viewBox.height > 0
          ? ((sgg.box.y + 12 - geometry.viewBox.y) / geometry.viewBox.height) * 100
          : 20;
      const initial = mermaidLabelToEditableText(sg?.title ?? subgraphId);
      const nextTarget: InlineLabelTarget = { kind: "subgraph", id: subgraphId, xPct, yPct, initial };
      inlineLabelActiveRef.current = { target: nextTarget, draft: initial };
      setInlineLabel(nextTarget);
      setInlineLabelDraft(initial);
    },
    [flowchart, geometry],
  );

  const cancelInlineLabel = useCallback(() => {
    inlineLabelActiveRef.current = null;
    setInlineLabel(null);
  }, []);

  const commitInlineLabel = useCallback(() => {
    const active = inlineLabelActiveRef.current;
    if (!active) return;
    inlineLabelActiveRef.current = null;
    const { target, draft } = active;
    if (target.kind === "node") {
      commitSource(renameFlowchartNode(source, target.id, draft));
    } else if (target.kind === "edge") {
      commitSource(renameFlowchartEdge(source, target.index, draft));
    } else {
      commitSource(renameFlowchartSubgraph(source, target.id, draft));
    }
    setInlineLabel(null);
  }, [commitSource, source]);

  const handleContainerPointerDownCapture = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (shapeMenuOpen && !target?.closest("[data-mermaid-shape-picker]")) {
        setShapeMenuOpen(false);
      }
      if (contextMenu && !target?.closest("[data-mermaid-context-menu]")) {
        setContextMenu(null);
      }
      if (shapePrompt && !target?.closest("[data-mermaid-shape-prompt]")) {
        setShapePrompt(null);
      }
      if (!inlineLabelActiveRef.current) return;
      if (target?.closest("[data-mermaid-inline-label]")) return;
      commitInlineLabel();
      justCommittedInlineLabelRef.current = Boolean(target?.closest("[data-mermaid-overlay]"));
    },
    [commitInlineLabel, contextMenu, shapeMenuOpen, shapePrompt],
  );

  /** Spawns a connected child node at `dropSvg` (keeping existing nodes pinned, defaulting to rounded Elbow route) and immediately opens inline label editing. */
  const spawnConnectedNodeAt = useCallback(
    (fromId: string, shape: FlowchartNodeShape, dropSvg: SvgPoint, fromPort?: EdgePortSide) => {
      const { source: withNode, nodeId } = addFlowchartNode(source, { shape, label: tx("New node") });
      let withEdge = addFlowchartEdge(withNode, fromId, nodeId);
      const newIdx = (parseFlowchart(withEdge)?.edges.length ?? 0) - 1;
      if (newIdx >= 0) {
        const layout = parseMermaidLayout(withEdge);
        withEdge = writeMermaidLayout(withEdge, {
          ...layout,
          edges: {
            ...(layout.edges ?? {}),
            [String(newIdx)]: {
              route: "elbow",
              ...(fromPort ? { fromPort } : {}),
            },
          },
        });
      }
      const pinned = pinCurrentNodePositions(withEdge, geometry, { [nodeId]: [dropSvg.x, dropSvg.y] });
      commitSource(pinned);
      setShapePrompt(null);
      setHoveredPort(null);
      setHoveredNodeId(null);
      setSelectedNodeIds([nodeId]);
      setSelectedEdgeIndex(null);
      openInlineLabelForNode(nodeId, { point: dropSvg, sourceOverride: pinned, selectAll: true });
    },
    [commitSource, geometry, openInlineLabelForNode, source],
  );

  const handleNudgeSelectedNodes = useCallback(
    (dx: number, dy: number) => {
      if (kind.mode !== "flowchart" || activeSelectedNodeIds.length === 0) return;
      const layout = parseMermaidLayout(source);
      const nextLayout: ReturnType<typeof parseMermaidLayout> = {
        nodes: { ...layout.nodes },
        ...(layout.pos ? { pos: { ...layout.pos } } : {}),
        ...(layout.edges ? { edges: { ...layout.edges } } : {}),
      };
      for (const id of activeSelectedNodeIds) {
        if (nextLayout.pos?.[id]) {
          const prev = nextLayout.pos[id]!;
          nextLayout.pos[id] = [prev[0] + dx, prev[1] + dy];
        } else {
          const prev = nextLayout.nodes[id] ?? [0, 0];
          nextLayout.nodes[id] = [prev[0] + dx, prev[1] + dy];
        }
      }
      commitSource(writeMermaidLayout(source, nextLayout));
    },
    [activeSelectedNodeIds, commitSource, kind.mode, source],
  );

  const handleAlignSelectedNodes = useCallback(
    (alignKind: AlignKind) => {
      if (!geometry || activeSelectedNodeIds.length < 2) return;
      const idSet = new Set(activeSelectedNodeIds);
      const targets = computeAlignedPositions(
        geometry.nodes.filter((n) => idSet.has(n.id)),
        alignKind,
      );
      if (Object.keys(targets).length === 0) return;
      commitSource(pinCurrentNodePositions(source, geometry, targets));
    },
    [activeSelectedNodeIds, commitSource, geometry, source],
  );

  const handleDistributeSelectedNodes = useCallback(
    (axis: DistributeAxis) => {
      if (!geometry || activeSelectedNodeIds.length < 3) return;
      const idSet = new Set(activeSelectedNodeIds);
      const targets = computeDistributedPositions(
        geometry.nodes.filter((n) => idSet.has(n.id)),
        axis,
      );
      if (Object.keys(targets).length === 0) return;
      commitSource(pinCurrentNodePositions(source, geometry, targets));
    },
    [activeSelectedNodeIds, commitSource, geometry, source],
  );

  const handleAddNode = useCallback(
    (shape: FlowchartNodeShape = "rect", opts?: { atPoint?: SvgPoint; autoEdit?: boolean }) => {
      const { source: next, nodeId } = addFlowchartNode(source, { shape });
      let finalSource = next;
      let targetPoint = opts?.atPoint;

      if (targetPoint && geometry) {
        finalSource = pinCurrentNodePositions(next, geometry, { [nodeId]: [targetPoint.x, targetPoint.y] });
      } else if (hasMermaidLayout(source) && geometry && geometry.nodes.length > 0) {
        // Keep existing custom-positioned nodes anchored when adding via toolbar/palette.
        const refNode =
          (activeSelectedNodeIds.length > 0
            ? geometry.nodes.find((n) => n.id === activeSelectedNodeIds[0])
            : undefined) ??
          geometry.nodes.reduce((best, n) => (n.box.x + n.box.width > best.box.x + best.box.width ? n : best));
        const preview = computeQuickAddPreview(refNode, "e", geometry.nodes);
        targetPoint = { x: preview.box.cx, y: preview.box.cy };
        finalSource = pinCurrentNodePositions(next, geometry, { [nodeId]: [targetPoint.x, targetPoint.y] });
      }

      commitSource(finalSource);
      setSelectedNodeIds([nodeId]);
      setSelectedEdgeIndex(null);
      if (opts?.autoEdit) {
        openInlineLabelForNode(nodeId, {
          ...(targetPoint ? { point: targetPoint } : {}),
          sourceOverride: finalSource,
          selectAll: true,
        });
      }
    },
    [activeSelectedNodeIds, commitSource, geometry, openInlineLabelForNode, source],
  );

  const handleDeleteSelection = useCallback(() => {
    if (kind.mode === "flowchart") {
      if (activeSelectedNodeIds.length > 0) {
        const deleted = deleteFlowchartNodes(source, activeSelectedNodeIds);
        const remainingCount = (geometry?.nodes.length ?? 0) - activeSelectedNodeIds.length;
        commitSource(remainingCount > 0 ? pinCurrentNodePositions(deleted, geometry) : deleted);
        setSelectedNodeIds([]);
      } else if (activeSelectedEdgeIndex !== null) {
        commitSource(pinCurrentNodePositions(deleteFlowchartEdge(source, activeSelectedEdgeIndex), geometry));
        setSelectedEdgeIndex(null);
      }
    } else if (kind.mode === "structured" && selectedItemId) {
      commitSource(deleteStructuredItem(source, selectedItemId));
      setSelectedItemId(null);
      setEditingItem(false);
    }
  }, [activeSelectedEdgeIndex, activeSelectedNodeIds, commitSource, geometry, kind.mode, selectedItemId, source]);

  const handleDuplicateSelection = useCallback(() => {
    if (kind.mode !== "flowchart" || activeSelectedNodeIds.length === 0) return;
    const { source: next, newIds } = duplicateFlowchartNodes(source, activeSelectedNodeIds);
    if (geometry && geometry.nodes.length > 0) {
      const extraPos: Record<string, [number, number]> = {};
      activeSelectedNodeIds.forEach((origId, idx) => {
        const newId = newIds[idx];
        const origGeom = geometry.nodes.find((n) => n.id === origId);
        if (newId && origGeom) {
          extraPos[newId] = [origGeom.box.cx + 32, origGeom.box.cy + 32];
        }
      });
      commitSource(pinCurrentNodePositions(next, geometry, extraPos));
    } else {
      commitSource(next);
    }
    setSelectedNodeIds(newIds);
    setSelectedEdgeIndex(null);
  }, [activeSelectedNodeIds, commitSource, geometry, kind.mode, source]);

  const handleCopySelection = useCallback(() => {
    if (kind.mode !== "flowchart" || !flowchart || activeSelectedNodeIds.length === 0) return;
    const idSet = new Set(activeSelectedNodeIds);
    const copiedNodes = flowchart.nodes
      .filter((n) => idSet.has(n.id))
      .map((n) => {
        const geom = geometry?.nodes.find((g) => g.id === n.id);
        return {
          oldId: n.id,
          label: n.label,
          shape: n.shape,
          style: n.style,
          subgraphId: n.subgraphId,
          cx: geom?.box.cx ?? 100,
          cy: geom?.box.cy ?? 80,
        };
      });
    if (copiedNodes.length === 0) return;
    const copiedEdges = flowchart.edges
      .filter((ed) => idSet.has(ed.from) && idSet.has(ed.to))
      .map((ed) => ({
        from: ed.from,
        to: ed.to,
        label: ed.label,
        lineStyle: ed.lineStyle,
        arrowhead: ed.arrowhead,
      }));
    clipboardRef.current = { nodes: copiedNodes, edges: copiedEdges, pasteCount: 0 };
    setHasCopiedNodes(true);
  }, [activeSelectedNodeIds, flowchart, geometry, kind.mode]);

  const handlePasteNodes = useCallback(
    (atPoint?: SvgPoint) => {
      const clip = clipboardRef.current;
      if (kind.mode !== "flowchart" || !clip || clip.nodes.length === 0) return;
      clip.pasteCount += 1;
      const avgCx = clip.nodes.reduce((sum, n) => sum + n.cx, 0) / clip.nodes.length;
      const avgCy = clip.nodes.reduce((sum, n) => sum + n.cy, 0) / clip.nodes.length;
      const shiftX = atPoint ? atPoint.x - avgCx : clip.pasteCount * 28;
      const shiftY = atPoint ? atPoint.y - avgCy : clip.pasteCount * 28;

      let nextSrc = source;
      const idMap = new Map<string, string>();
      const newIds: string[] = [];
      const extraPos: Record<string, [number, number]> = {};

      for (const item of clip.nodes) {
        const res = addFlowchartNode(nextSrc, {
          label: item.label,
          shape: item.shape,
          style: item.style,
          subgraphId: item.subgraphId,
        });
        nextSrc = res.source;
        idMap.set(item.oldId, res.nodeId);
        newIds.push(res.nodeId);
        extraPos[res.nodeId] = [item.cx + shiftX, item.cy + shiftY];
      }
      for (const ed of clip.edges) {
        const f = idMap.get(ed.from);
        const t = idMap.get(ed.to);
        if (f && t) {
          nextSrc = addFlowchartEdge(nextSrc, f, t, {
            label: ed.label,
            lineStyle: ed.lineStyle,
            arrowhead: ed.arrowhead,
          });
        }
      }
      commitSource(pinCurrentNodePositions(nextSrc, geometry, extraPos));
      setSelectedNodeIds(newIds);
      setSelectedEdgeIndex(null);
    },
    [commitSource, geometry, kind.mode, source],
  );

  const handleZoomToFit = useCallback(() => {
    const vp = viewportRef.current;
    const svg = getActiveSvg();
    if (!vp || !svg) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const vb = geometry?.viewBox;
    const contentW = vb && vb.width > 0 ? vb.width : svg.getBoundingClientRect().width / Math.max(zoom, 0.1);
    const contentH = vb && vb.height > 0 ? vb.height : svg.getBoundingClientRect().height / Math.max(zoom, 0.1);
    const availW = Math.max(120, vp.clientWidth - 64);
    const availH = Math.max(100, vp.clientHeight - 112);
    if (contentW > 0 && contentH > 0) {
      const fit = Math.min(2, Math.max(0.35, Math.min(availW / contentW, availH / contentH)));
      setZoom(Number(fit.toFixed(2)));
    } else {
      setZoom(1);
    }
    setPan({ x: 0, y: 0 });
  }, [geometry?.viewBox, getActiveSvg, zoom]);

  const handleWrapSubgraph = useCallback(() => {
    if (kind.mode !== "flowchart" || !flowchart) return;
    const ids = activeSelectedNodeIds.length > 0 ? activeSelectedNodeIds : flowchart.nodes.slice(0, 1).map((n) => n.id);
    if (ids.length === 0) return;
    commitSource(wrapNodesInSubgraph(source, ids, tx("Group")));
  }, [activeSelectedNodeIds, commitSource, flowchart, kind.mode, source]);

  const handleResetAutoLayout = useCallback(() => {
    commitSource(clearMermaidLayout(source));
  }, [commitSource, source]);

  // Unified keyboard handler: Undo/Redo, Cmd+A select-all, Cmd+D duplicate, Arrow/Shift+Arrow nudge, Space pan, Type-to-Edit, Delete, Escape.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const textEntry = target?.closest("input, textarea, select, [contenteditable='true']");
      const inTextInput = Boolean(textEntry && e.currentTarget.contains(textEntry));

      if ((e.metaKey || e.ctrlKey) && !inTextInput) {
        const lower = e.key.toLowerCase();
        if (lower === "z") {
          e.preventDefault();
          e.stopPropagation();
          if (e.shiftKey) onRedo();
          else onUndo();
          return;
        }
        if (lower === "y" && e.ctrlKey) {
          e.preventDefault();
          e.stopPropagation();
          onRedo();
          return;
        }
        if (lower === "a" && isVisualActive && kind.mode === "flowchart" && flowchart) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedNodeIds(flowchart.nodes.map((n) => n.id));
          setSelectedEdgeIndex(null);
          return;
        }
        if (lower === "d" && isVisualActive && kind.mode === "flowchart" && selectedNodeIds.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          handleDuplicateSelection();
          return;
        }
        if (lower === "c" && isVisualActive && kind.mode === "flowchart" && activeSelectedNodeIds.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          handleCopySelection();
          return;
        }
        if (lower === "v" && isVisualActive && kind.mode === "flowchart" && clipboardRef.current) {
          e.preventDefault();
          e.stopPropagation();
          handlePasteNodes();
          return;
        }
      }

      if (inTextInput) return;

      if (shapePrompt) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setShapePrompt(null);
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          spawnConnectedNodeAt(shapePrompt.fromId, "rect", shapePrompt.dropSvg, shapePrompt.fromPort);
          return;
        }
      }

      if (e.key === " " && isVisualActive && kind.mode === "flowchart" && !inlineLabel) {
        e.preventDefault();
        e.stopPropagation();
        setSpacePanning(true);
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (shapeMenuOpen) {
          setShapeMenuOpen(false);
        } else if (contextMenu) {
          setContextMenu(null);
        } else if (inlineLabel) {
          cancelInlineLabel();
        } else if (selectedNodeIds.length > 0 || selectedEdgeIndex !== null) {
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
        } else if (expanded) {
          setExpanded(false);
          expandedCloseFocusRef.current?.focus();
        } else if (inlineEditing) {
          setInlineEditing(false);
        }
        return;
      }

      if (
        isVisualActive &&
        kind.mode === "flowchart" &&
        activeSelectedNodeIds.length > 0 &&
        !inlineLabel &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 1 : 8;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        handleNudgeSelectedNodes(dx, dy);
        return;
      }

      if ((e.key === "Backspace" || e.key === "Delete") && isVisualActive) {
        if (selectedNodeIds.length > 0 || selectedEdgeIndex !== null || selectedItemId) {
          e.preventDefault();
          e.stopPropagation();
          handleDeleteSelection();
          return;
        }
      }

      // Lucidchart Type-to-Edit: typing a printable character while 1 node or 1 edge is selected edits its label immediately.
      if (
        isVisualActive &&
        kind.mode === "flowchart" &&
        !inlineLabel &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.length === 1 &&
        e.key !== " "
      ) {
        if (activeSelectedNodeIds.length === 1) {
          e.preventDefault();
          e.stopPropagation();
          openInlineLabelForNode(activeSelectedNodeIds[0]!, { seedDraft: e.key, selectAll: false });
          return;
        }
        if (activeSelectedEdgeIndex !== null) {
          e.preventDefault();
          e.stopPropagation();
          openInlineLabelForEdge(activeSelectedEdgeIndex, { seedDraft: e.key, selectAll: false });
        }
      }
    },
    [
      activeSelectedEdgeIndex,
      activeSelectedNodeIds,
      cancelInlineLabel,
      contextMenu,
      expanded,
      flowchart,
      handleCopySelection,
      handleDeleteSelection,
      handleDuplicateSelection,
      handleNudgeSelectedNodes,
      handlePasteNodes,
      inlineEditing,
      inlineLabel,
      isVisualActive,
      kind.mode,
      onRedo,
      onUndo,
      openInlineLabelForEdge,
      openInlineLabelForNode,
      selectedEdgeIndex,
      selectedItemId,
      selectedNodeIds.length,
      shapeMenuOpen,
      shapePrompt,
      spawnConnectedNodeAt,
    ],
  );

  // Wheel handling: never trap normal scroll in inline mode; zoom only with Ctrl/Meta+wheel (or in expanded canvas).
  const handleWheel = useCallback((e: ReactWheelEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.deltaY < 0 ? 0.12 : -0.12;
    setZoom((z) => Number(Math.min(3, Math.max(0.35, z + step)).toFixed(2)));
  }, []);

  // Direct SVG overlay pointer handlers (node drag, modeless hover-port connect, edge endpoint rewire, edge bend, marquee, pan)
  const handleOverlayPointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (!isVisualActive || kind.mode !== "flowchart" || !geometry) return;
      const svg = getActiveSvg();
      if (!svg) return;
      setHoveredPort(null);

      // If this tap just committed & closed the inline label editor, only update selection cleanly (no drag/mutation on stale source).
      if (justCommittedInlineLabelRef.current) {
        justCommittedInlineLabelRef.current = false;
        const target = e.target as Element;
        const nodeId = target.getAttribute("data-hit-node");
        const edgeAttr = target.getAttribute("data-hit-edge");
        if (nodeId) {
          setSelectedNodeIds([nodeId]);
          setSelectedEdgeIndex(null);
        } else if (edgeAttr !== null && !Number.isNaN(Number.parseInt(edgeAttr, 10))) {
          setSelectedEdgeIndex(Number.parseInt(edgeAttr, 10));
          setSelectedNodeIds([]);
        } else {
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
        }
        return;
      }

      if (panMode || spacePanning || e.button === 1) {
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragRef.current = {
          kind: "pan",
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPanX: pan.x,
          startPanY: pan.y,
        };
        return;
      }

      if (e.button !== 0) return;
      const target = e.target as Element;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);

      // 1. Edge endpoint handle drag -> rewire source/target node or change attachment port
      const endpointEdgeAttr = target.getAttribute("data-endpoint-edge");
      const endpointEnd = target.getAttribute("data-endpoint-end");
      if (endpointEdgeAttr !== null && (endpointEnd === "from" || endpointEnd === "to")) {
        const edgeIndex = Number.parseInt(endpointEdgeAttr, 10);
        const edgeGeom = geometry.edges.find((ed) => ed.index === edgeIndex);
        if (!Number.isNaN(edgeIndex) && edgeGeom) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          const anchorSvg = endpointEnd === "from" ? edgeGeom.end : edgeGeom.start;
          dragRef.current = {
            kind: "rewireEdge",
            edgeIndex,
            end: endpointEnd,
            anchorSvg,
            currentSvg: pt,
            moved: false,
          };
          setConnectPreview(endpointEnd === "from" ? { from: pt, to: anchorSvg } : { from: anchorSvg, to: pt });
          return;
        }
      }

      // 2. Port handle drag -> modeless Lucidchart-style connector creation with explicit side port
      const portFrom = target.getAttribute("data-port-node");
      if (portFrom) {
        const portSideAttr = target.getAttribute("data-port-side");
        const fromPort: EdgePortSide | undefined =
          portSideAttr === "n" || portSideAttr === "e" || portSideAttr === "s" || portSideAttr === "w"
            ? portSideAttr
            : undefined;
        const fromNode = geometry.nodes.find((n) => n.id === portFrom);
        const startSvg = fromNode && fromPort ? portPointOfBox(fromNode.box, fromPort) : pt;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragRef.current = {
          kind: "connect",
          fromId: portFrom,
          fromPort,
          pointerDownSvg: pt,
          startSvg,
          currentSvg: pt,
        };
        setConnectPreview({ from: startSvg, to: pt });
        return;
      }

      // 3. Edge bend / elbow track handle drag
      const bendAttr = target.getAttribute("data-bend-edge");
      if (bendAttr !== null) {
        const edgeIndex = Number.parseInt(bendAttr, 10);
        const edgeGeom = geometry.edges.find((ed) => ed.index === edgeIndex);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          dragRef.current = {
            kind: "bendEdge",
            edgeIndex,
            initialLayout: parseMermaidLayout(source),
            elbowAxis: edgeGeom?.elbowAxis,
            anchorControl: edgeGeom?.control ?? pt,
            currentSvg: pt,
            moved: false,
          };
          return;
        }
      }

      // 4. Node click / drag (hold Option/Alt while dragging to duplicate in place)
      const nodeId = target.getAttribute("data-hit-node");
      if (nodeId) {
        e.preventDefault();
        e.stopPropagation();
        let nextSelection: string[];
        if (e.shiftKey) {
          nextSelection = selectedNodeIds.includes(nodeId)
            ? selectedNodeIds.filter((id) => id !== nodeId)
            : [...selectedNodeIds, nodeId];
        } else if (selectedNodeIds.includes(nodeId)) {
          nextSelection = selectedNodeIds;
        } else {
          nextSelection = [nodeId];
        }
        setSelectedNodeIds(nextSelection);
        setSelectedEdgeIndex(null);
        dragRef.current = {
          kind: "moveNodes",
          nodeIds: nextSelection.length > 0 ? nextSelection : [nodeId],
          startSvg: pt,
          initialLayout: parseMermaidLayout(source),
          baseGeometry: geometry,
          duplicateOnDrop: e.altKey,
          moved: false,
          lastDx: 0,
          lastDy: 0,
        };
        return;
      }

      // 5. Edge click
      const edgeAttr = target.getAttribute("data-hit-edge");
      if (edgeAttr !== null) {
        const edgeIndex = Number.parseInt(edgeAttr, 10);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedEdgeIndex(edgeIndex);
          setSelectedNodeIds([]);
          return;
        }
      }

      // 6. Empty background -> clear selection & start marquee selection
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      dragRef.current = { kind: "marquee", startSvg: pt, currentSvg: pt, captured: false };
    },
    [geometry, getActiveSvg, isVisualActive, kind.mode, pan.x, pan.y, panMode, selectedNodeIds, source, spacePanning],
  );

  const handleOverlayPointerMove = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      if (!drag || !geometry) return;

      const svg = getActiveSvg();

      if (drag.kind === "pan") {
        setPan({
          x: drag.startPanX + (e.clientX - drag.startClientX),
          y: drag.startPanY + (e.clientY - drag.startClientY),
        });
        return;
      }

      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);

      if (drag.kind === "moveNodes") {
        const rawDx = pt.x - drag.startSvg.x;
        const rawDy = pt.y - drag.startSvg.y;
        if (!drag.moved && Math.hypot(rawDx, rawDy) < 3) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }
        drag.moved = true;

        const snapped = computeSnapGuides(new Set(drag.nodeIds), rawDx, rawDy, drag.baseGeometry, 6);
        drag.lastDx = Math.round(snapped.dx);
        drag.lastDy = Math.round(snapped.dy);
        setSnapGuides(snapped.guides);

        if (drag.duplicateOnDrop) {
          // Option/Alt+drag: keep originals visually fixed and show ghost boxes at the duplicate drop positions.
          const ghosts: Array<{ id: string; box: SvgRect }> = [];
          for (const id of drag.nodeIds) {
            const orig = drag.baseGeometry.nodes.find((n) => n.id === id);
            if (!orig) continue;
            ghosts.push({
              id,
              box: {
                x: orig.box.x + drag.lastDx,
                y: orig.box.y + drag.lastDy,
                width: orig.box.width,
                height: orig.box.height,
                cx: orig.box.cx + drag.lastDx,
                cy: orig.box.cy + drag.lastDy,
              },
            });
          }
          setDuplicateGhosts(ghosts);
          setHoveredSubgraphDrop(null);
          return;
        }

        // Live 60fps DOM preview without re-running Mermaid.
        if (svg) {
          const previewLayout: ReturnType<typeof parseMermaidLayout> = {
            nodes: { ...drag.initialLayout.nodes },
            ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
            ...(drag.initialLayout.edges ? { edges: { ...drag.initialLayout.edges } } : {}),
          };
          for (const id of drag.nodeIds) {
            if (previewLayout.pos?.[id]) {
              const prev = drag.initialLayout.pos![id]!;
              previewLayout.pos[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
            } else {
              const prev = drag.initialLayout.nodes[id] ?? [0, 0];
              previewLayout.nodes[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
            }
          }
          applyMermaidLayoutToSvg(svg, source, previewLayout);
        }

        // Highlight subgraph container when dragging a single node over a different subgraph.
        if (drag.nodeIds.length === 1) {
          const draggedNode = flowchart?.nodes.find((n) => n.id === drag.nodeIds[0]);
          const hitSg = drag.baseGeometry.subgraphs.find((sg) => pointInBox(pt, sg.box));
          setHoveredSubgraphDrop(hitSg && hitSg.id !== draggedNode?.subgraphId ? hitSg.id : null);
        } else {
          setHoveredSubgraphDrop(null);
        }
        return;
      }

      if (drag.kind === "connect") {
        drag.currentSvg = pt;
        const snap = findMagneticSnapTarget(pt, drag.startSvg, geometry, drag.fromId);
        setSnapTarget(snap);
        setConnectPreview({ from: drag.startSvg, to: snap ? snap.point : pt });
        return;
      }

      if (drag.kind === "rewireEdge") {
        drag.currentSvg = pt;
        drag.moved = true;
        const edgeModel = flowchart?.edges[drag.edgeIndex];
        const otherNodeId = edgeModel ? (drag.end === "from" ? edgeModel.to : edgeModel.from) : undefined;
        const snap = findMagneticSnapTarget(pt, drag.anchorSvg, geometry, otherNodeId);
        setSnapTarget(snap);
        const tip = snap ? snap.point : pt;
        setConnectPreview(drag.end === "from" ? { from: tip, to: drag.anchorSvg } : { from: drag.anchorSvg, to: tip });
        return;
      }

      if (drag.kind === "bendEdge") {
        // Axis-lock orthogonal elbow tracks so vertical segments slide strictly along X and horizontal segments strictly along Y.
        const lockedPt: SvgPoint = {
          x: drag.elbowAxis === "y" ? drag.anchorControl.x : pt.x,
          y: drag.elbowAxis === "x" ? drag.anchorControl.y : pt.y,
        };
        drag.currentSvg = lockedPt;
        drag.moved = true;
        if (svg) {
          const prevEdge = normalizeEdgeLayout(drag.initialLayout.edges?.[String(drag.edgeIndex)]);
          const previewLayout: ReturnType<typeof parseMermaidLayout> = {
            nodes: { ...drag.initialLayout.nodes },
            ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
            edges: {
              ...(drag.initialLayout.edges ?? {}),
              [String(drag.edgeIndex)]: {
                ...prevEdge,
                route: prevEdge?.route === "elbow" ? ("elbow" as const) : ("curved" as const),
                bend: [Math.round(lockedPt.x), Math.round(lockedPt.y)] as [number, number],
              },
            },
          };
          applyMermaidLayoutToSvg(svg, source, previewLayout);
        }
        return;
      }

      if (drag.kind === "marquee") {
        drag.currentSvg = pt;
        const x = Math.min(drag.startSvg.x, pt.x);
        const y = Math.min(drag.startSvg.y, pt.y);
        const width = Math.abs(pt.x - drag.startSvg.x);
        const height = Math.abs(pt.y - drag.startSvg.y);
        if (width >= 4 || height >= 4) {
          if (!drag.captured) {
            drag.captured = true;
            e.currentTarget.setPointerCapture?.(e.pointerId);
          }
          setMarqueeRect({ x, y, width, height });
        }
      }
    },
    [flowchart, geometry, getActiveSvg, source],
  );

  const handleOverlayPointerUp = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current;
      dragRef.current = null;
      setSnapGuides([]);
      setConnectPreview(null);
      setSnapTarget(null);
      setDuplicateGhosts([]);
      setMarqueeRect(null);
      setHoveredSubgraphDrop(null);
      if (!drag || !geometry) return;

      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);

      if (drag.kind === "moveNodes" && drag.moved) {
        if (drag.duplicateOnDrop) {
          // Option/Alt+drag: keep originals pinned and place duplicates right at the dropped offset.
          const { source: withDupes, newIds } = duplicateFlowchartNodes(source, drag.nodeIds);
          const extraPos: Record<string, [number, number]> = {};
          drag.nodeIds.forEach((origId, idx) => {
            const newId = newIds[idx];
            const origGeom = drag.baseGeometry.nodes.find((n) => n.id === origId);
            if (newId && origGeom) {
              extraPos[newId] = [origGeom.box.cx + drag.lastDx, origGeom.box.cy + drag.lastDy];
            }
          });
          commitSource(pinCurrentNodePositions(withDupes, drag.baseGeometry, extraPos));
          setSelectedNodeIds(newIds);
          setSelectedEdgeIndex(null);
          return;
        }

        // Check if a single node was dropped onto a different subgraph container.
        if (drag.nodeIds.length === 1) {
          const nodeId = drag.nodeIds[0]!;
          const draggedNode = flowchart?.nodes.find((n) => n.id === nodeId);
          const hitSg = drag.baseGeometry.subgraphs.find((sg) => pointInBox(pt, sg.box));
          if (hitSg && hitSg.id !== draggedNode?.subgraphId) {
            commitSource(moveNodeToSubgraph(source, nodeId, hitSg.id));
            return;
          }
        }
        const nextLayout: ReturnType<typeof parseMermaidLayout> = {
          nodes: { ...drag.initialLayout.nodes },
          ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
          ...(drag.initialLayout.edges ? { edges: { ...drag.initialLayout.edges } } : {}),
        };
        for (const id of drag.nodeIds) {
          if (nextLayout.pos?.[id]) {
            const prev = drag.initialLayout.pos![id]!;
            nextLayout.pos[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
          } else {
            const prev = drag.initialLayout.nodes[id] ?? [0, 0];
            nextLayout.nodes[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
          }
        }
        commitSource(writeMermaidLayout(source, nextLayout));
        return;
      }

      if (drag.kind === "connect") {
        const dist = Math.hypot(pt.x - drag.pointerDownSvg.x, pt.y - drag.pointerDownSvg.y);
        if (dist < 8) {
          // Lucidchart Quick-Add: single-clicking a port spawns & connects a node in that direction and opens inline editing.
          const srcGeom = geometry.nodes.find((n) => n.id === drag.fromId);
          const side = drag.fromPort ?? "e";
          if (srcGeom) {
            const preview = computeQuickAddPreview(srcGeom, side, geometry.nodes);
            const srcModel = flowchart?.nodes.find((n) => n.id === drag.fromId);
            const inheritedShape: FlowchartNodeShape =
              srcModel &&
              (srcModel.shape === "rounded" || srcModel.shape === "stadium" || srcModel.shape === "cylinder")
                ? srcModel.shape
                : "rect";
            spawnConnectedNodeAt(drag.fromId, inheritedShape, { x: preview.box.cx, y: preview.box.cy }, side);
          }
          return;
        }
        const snap = findMagneticSnapTarget(pt, drag.startSvg, geometry, drag.fromId);
        if (snap) {
          let nextSrc = addFlowchartEdge(source, drag.fromId, snap.nodeId);
          const newIdx = (parseFlowchart(nextSrc)?.edges.length ?? 0) - 1;
          if (newIdx >= 0) {
            const layout = parseMermaidLayout(nextSrc);
            // Lucidchart default: rounded Elbow route; Smart Line (interior drop) omits toPort, border-dot drop locks toPort.
            const edgeEntry = {
              route: "elbow" as const,
              ...(drag.fromPort ? { fromPort: drag.fromPort } : {}),
              ...(snap.mode === "port" ? { toPort: snap.side } : {}),
            };
            nextSrc = writeMermaidLayout(nextSrc, {
              ...layout,
              edges: {
                ...(layout.edges ?? {}),
                [String(newIdx)]: edgeEntry,
              },
            });
          }
          // Pin all existing nodes so Mermaid's Dagre pass does not jump them when the new edge is added.
          nextSrc = pinCurrentNodePositions(nextSrc, geometry);
          commitSource(nextSrc);
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(newIdx >= 0 ? newIdx : null);
        } else {
          // Drop on empty canvas -> open Lucidchart shape auto-prompt popover right at the release point.
          const xPct =
            geometry.viewBox.width > 0 ? clampPct(((pt.x - geometry.viewBox.x) / geometry.viewBox.width) * 100) : 50;
          const yPct =
            geometry.viewBox.height > 0 ? clampPct(((pt.y - geometry.viewBox.y) / geometry.viewBox.height) * 100) : 50;
          setShapePrompt({
            fromId: drag.fromId,
            fromPort: drag.fromPort,
            startSvg: drag.startSvg,
            dropSvg: pt,
            xPct,
            yPct,
          });
        }
        return;
      }

      if (drag.kind === "rewireEdge" && drag.moved) {
        const edgeModel = flowchart?.edges[drag.edgeIndex];
        if (!edgeModel) return;
        const otherNodeId = drag.end === "from" ? edgeModel.to : edgeModel.from;
        const snap = findMagneticSnapTarget(pt, drag.anchorSvg, geometry, otherNodeId);
        if (!snap) return;

        const currentEndpointNode = drag.end === "from" ? edgeModel.from : edgeModel.to;
        let nextSrc = source;
        if (snap.nodeId !== currentEndpointNode) {
          nextSrc = rewireFlowchartEdge(
            source,
            drag.edgeIndex,
            drag.end === "from" ? { from: snap.nodeId } : { to: snap.nodeId },
          );
        }
        const layout = parseMermaidLayout(nextSrc);
        const prevEdge = normalizeEdgeLayout(layout.edges?.[String(drag.edgeIndex)]) ?? {};
        const nextEdgeLayout = { ...prevEdge };
        if (snap.mode === "port") {
          if (drag.end === "from") nextEdgeLayout.fromPort = snap.side;
          else nextEdgeLayout.toPort = snap.side;
        } else {
          // Dropping onto target interior converts this endpoint to a Smart Line (unpinned port).
          if (drag.end === "from") delete nextEdgeLayout.fromPort;
          else delete nextEdgeLayout.toPort;
        }
        if (snap.nodeId !== currentEndpointNode) {
          // Clear stale bend when reattaching to a different node so the new route stays clean.
          delete nextEdgeLayout.bend;
        }
        const nextEdges = { ...(layout.edges ?? {}) };
        if (nextEdgeLayout.route || nextEdgeLayout.bend || nextEdgeLayout.fromPort || nextEdgeLayout.toPort) {
          nextEdges[String(drag.edgeIndex)] = nextEdgeLayout;
        } else {
          delete nextEdges[String(drag.edgeIndex)];
        }
        nextSrc = writeMermaidLayout(nextSrc, {
          ...layout,
          edges: nextEdges,
        });
        if (snap.nodeId !== currentEndpointNode) {
          nextSrc = pinCurrentNodePositions(nextSrc, geometry);
        }
        commitSource(nextSrc);
        setSelectedEdgeIndex(drag.edgeIndex);
        return;
      }

      if (drag.kind === "bendEdge" && drag.moved) {
        const prevEdge = normalizeEdgeLayout(drag.initialLayout.edges?.[String(drag.edgeIndex)]);
        const nextLayout: ReturnType<typeof parseMermaidLayout> = {
          nodes: { ...drag.initialLayout.nodes },
          ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
          edges: {
            ...(drag.initialLayout.edges ?? {}),
            [String(drag.edgeIndex)]: {
              ...prevEdge,
              route: prevEdge?.route === "elbow" ? ("elbow" as const) : ("curved" as const),
              bend: [Math.round(drag.currentSvg.x), Math.round(drag.currentSvg.y)] as [number, number],
            },
          },
        };
        commitSource(writeMermaidLayout(source, nextLayout));
        return;
      }

      if (drag.kind === "marquee") {
        const x1 = Math.min(drag.startSvg.x, pt.x);
        const y1 = Math.min(drag.startSvg.y, pt.y);
        const x2 = Math.max(drag.startSvg.x, pt.x);
        const y2 = Math.max(drag.startSvg.y, pt.y);
        if (x2 - x1 >= 6 || y2 - y1 >= 6) {
          const hits = geometry.nodes
            .filter((n) => n.box.cx >= x1 && n.box.cx <= x2 && n.box.cy >= y1 && n.box.cy <= y2)
            .map((n) => n.id);
          setSelectedNodeIds(hits);
        }
      }
    },
    [commitSource, flowchart, geometry, source, spawnConnectedNodeAt],
  );

  const handleOverlayContextMenu = useCallback(
    (e: ReactMouseEvent<SVGSVGElement>) => {
      if (!isVisualActive || kind.mode !== "flowchart" || !geometry) return;
      const target = e.target as Element;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);
      const xPct =
        geometry.viewBox.width > 0 ? clampPct(((pt.x - geometry.viewBox.x) / geometry.viewBox.width) * 100) : 50;
      const yPct =
        geometry.viewBox.height > 0 ? clampPct(((pt.y - geometry.viewBox.y) / geometry.viewBox.height) * 100) : 50;

      const nodeId = target.getAttribute("data-hit-node");
      if (nodeId) {
        e.preventDefault();
        e.stopPropagation();
        if (!selectedNodeIds.includes(nodeId)) {
          setSelectedNodeIds([nodeId]);
          setSelectedEdgeIndex(null);
        }
        setContextMenu({ kind: "node", nodeId, xPct, yPct });
        return;
      }

      const edgeAttr = target.getAttribute("data-hit-edge") ?? target.getAttribute("data-bend-edge");
      if (edgeAttr !== null) {
        const edgeIndex = Number.parseInt(edgeAttr, 10);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedEdgeIndex(edgeIndex);
          setSelectedNodeIds([]);
          setContextMenu({ kind: "edge", edgeIndex, xPct, yPct });
          return;
        }
      }

      // Right-click empty canvas -> canvas actions menu (Add node, Paste, Select all, Reset to Auto)
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({ kind: "canvas", svgPt: pt, xPct, yPct });
    },
    [geometry, isVisualActive, kind.mode, selectedNodeIds],
  );

  const handleOverlayDoubleClick = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      if (!isVisualActive || kind.mode !== "flowchart" || !geometry) return;
      const target = e.target as Element;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);
      const nodeId = target.getAttribute("data-hit-node");
      if (nodeId) {
        e.preventDefault();
        e.stopPropagation();
        openInlineLabelForNode(nodeId);
        return;
      }
      const edgeAttr = target.getAttribute("data-hit-edge");
      if (edgeAttr !== null) {
        const idx = Number.parseInt(edgeAttr, 10);
        if (!Number.isNaN(idx)) {
          e.preventDefault();
          e.stopPropagation();
          openInlineLabelForEdge(idx);
          return;
        }
      }
      const sgId = target.getAttribute("data-hit-subgraph");
      if (sgId) {
        e.preventDefault();
        e.stopPropagation();
        openInlineLabelForSubgraph(sgId);
        return;
      }
      // Ignore double-clicks on ports or edge handles so they don't accidentally spawn a node.
      if (
        target.hasAttribute("data-port-node") ||
        target.hasAttribute("data-endpoint-edge") ||
        target.hasAttribute("data-bend-edge")
      ) {
        return;
      }
      // Double-click empty canvas -> place a new node right at the click point & focus inline label.
      e.preventDefault();
      e.stopPropagation();
      handleAddNode("rect", { atPoint: pt, autoEdit: true });
    },
    [
      geometry,
      handleAddNode,
      isVisualActive,
      kind.mode,
      openInlineLabelForEdge,
      openInlineLabelForNode,
      openInlineLabelForSubgraph,
    ],
  );

  // Palette HTML5 drag-and-drop onto expanded canvas -> drops at exact cursor coordinate & focuses label
  const handlePaletteDragStart = (shape: FlowchartNodeShape) => (e: ReactDragEvent) => {
    e.dataTransfer.setData("application/x-openidea-mermaid-shape", shape);
    e.dataTransfer.effectAllowed = "copy";
  };

  const handleCanvasDrop = (e: ReactDragEvent) => {
    const shape = e.dataTransfer.getData("application/x-openidea-mermaid-shape") as FlowchartNodeShape;
    if (!shape || !FLOWCHART_SHAPES.includes(shape)) return;
    e.preventDefault();
    const overlayEl = overlaySvgRef.current;
    if (overlayEl && geometry) {
      const dropPt = clientToSvgPoint(overlayEl, e.clientX, e.clientY, geometry.viewBox);
      handleAddNode(shape, { atPoint: dropPt, autoEdit: true });
    } else {
      handleAddNode(shape, { autoEdit: true });
    }
  };

  // Selected node / edge metadata for contextual inspector
  const primaryNode = useMemo(
    () =>
      activeSelectedNodeIds.length > 0 && flowchart
        ? (flowchart.nodes.find((n) => n.id === activeSelectedNodeIds[0]) ?? null)
        : null,
    [activeSelectedNodeIds, flowchart],
  );
  const selectedEdge = useMemo(
    () => (activeSelectedEdgeIndex !== null && flowchart ? (flowchart.edges[activeSelectedEdgeIndex] ?? null) : null),
    [activeSelectedEdgeIndex, flowchart],
  );

  const applyStyleToSelectedNodes = (patch: Partial<FlowchartNodeStyle> | null) => {
    let next = source;
    for (const id of activeSelectedNodeIds) {
      next = setFlowchartNodeStyle(next, id, patch);
    }
    commitSource(next);
  };

  const applyShapeToSelectedNodes = (shape: FlowchartNodeShape) => {
    let next = source;
    for (const id of activeSelectedNodeIds) {
      next = setFlowchartNodeShape(next, id, shape);
    }
    commitSource(next);
  };

  const renderInspector = (floating: boolean) => {
    if (!isVisualActive || kind.mode !== "flowchart") return null;

    if (primaryNode) {
      const borderMode = primaryNode.style?.strokeDasharray
        ? "dashed"
        : primaryNode.style?.strokeWidth === "3px"
          ? "thick"
          : "solid";
      return (
        <div
          className={clsx(styles.inspector, floating && styles.inspectorFloating)}
          data-mermaid-inspector="node"
          role="region"
          aria-label={tx("Node properties")}
        >
          <div className={styles.shapePickerWrap} data-mermaid-shape-picker="">
            <button
              type="button"
              className={clsx(styles.toolBtn, styles.shapePickerTrigger, shapeMenuOpen && styles.toolBtnActive)}
              aria-label={tx("Change shape")}
              title={tx("Change shape")}
              aria-expanded={shapeMenuOpen}
              aria-haspopup="menu"
              onClick={() => setShapeMenuOpen((v) => !v)}
            >
              <ShapeGlyph shape={primaryNode.shape} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {shapeMenuOpen && (
              <div
                role="menu"
                aria-label={tx("Change shape")}
                data-mermaid-shape-menu=""
                className={clsx(styles.shapeMenu, floating ? styles.shapeMenuDown : styles.shapeMenuUp)}
              >
                {FLOWCHART_SHAPES.map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    role="menuitemradio"
                    aria-checked={primaryNode.shape === shape}
                    className={styles.shapeBtn}
                    aria-label={tx(SHAPE_LABELS[shape])}
                    title={tx(SHAPE_LABELS[shape])}
                    aria-pressed={primaryNode.shape === shape}
                    onClick={() => {
                      applyShapeToSelectedNodes(shape);
                      setShapeMenuOpen(false);
                    }}
                  >
                    <ShapeGlyph shape={shape} />
                  </button>
                ))}
              </div>
            )}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Color")}</span>
            {NODE_COLOR_PRESETS.map((preset) => {
              const isActive =
                preset.id === "default"
                  ? !primaryNode.style?.fill
                  : primaryNode.style?.fill?.toLowerCase() === preset.fill?.toLowerCase();
              const swatchStyle = {
                ...(preset.fill ? { "--swatch-fill": preset.fill } : {}),
                ...(preset.stroke ? { "--swatch-stroke": preset.stroke } : {}),
              } as CSSProperties;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={styles.swatchBtn}
                  style={swatchStyle}
                  aria-label={tx(preset.label)}
                  title={tx(preset.label)}
                  aria-pressed={isActive}
                  onClick={() =>
                    applyStyleToSelectedNodes(
                      preset.id === "default"
                        ? { fill: undefined, stroke: undefined, color: undefined }
                        : { fill: preset.fill, stroke: preset.stroke, color: preset.color },
                    )
                  }
                />
              );
            })}
            <input
              type="color"
              className={styles.colorInput}
              aria-label={tx("Custom fill color")}
              title={tx("Custom fill color")}
              value={
                primaryNode.style?.fill?.startsWith("#") && primaryNode.style.fill.length === 7
                  ? primaryNode.style.fill
                  : "#dbeafe"
              }
              onChange={(e) => applyStyleToSelectedNodes({ fill: e.target.value })}
            />
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Border")}</span>
            {(["solid", "dashed", "thick"] as const).map((b) => (
              <button
                key={b}
                type="button"
                className={clsx(styles.toolBtn, borderMode === b && styles.toolBtnActive)}
                aria-pressed={borderMode === b}
                onClick={() =>
                  applyStyleToSelectedNodes(
                    b === "dashed"
                      ? { strokeDasharray: "5 5", strokeWidth: undefined }
                      : b === "thick"
                        ? { strokeWidth: "3px", strokeDasharray: undefined }
                        : { strokeWidth: undefined, strokeDasharray: undefined },
                  )
                }
              >
                {b === "solid" ? tx("Solid") : b === "dashed" ? tx("Dashed") : tx("Thick")}
              </button>
            ))}
          </div>

          {activeSelectedNodeIds.length >= 2 && (
            <>
              <span className={styles.toolbarSep} />
              <div className={styles.inspectorSection}>
                <span className={styles.inspectorLabel}>{tx("Align")}</span>
                {ALIGN_ACTIONS.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className={styles.iconBtn}
                    aria-label={tx(a.label)}
                    title={tx(a.label)}
                    onClick={() => handleAlignSelectedNodes(a.id)}
                  >
                    <AlignGlyph kind={a.id} />
                  </button>
                ))}
                {activeSelectedNodeIds.length >= 3 && (
                  <>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      aria-label={tx("Distribute horizontally")}
                      title={tx("Distribute horizontally")}
                      onClick={() => handleDistributeSelectedNodes("horizontal")}
                    >
                      <AlignGlyph kind="horizontal" />
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      aria-label={tx("Distribute vertically")}
                      title={tx("Distribute vertically")}
                      onClick={() => handleDistributeSelectedNodes("vertical")}
                    >
                      <AlignGlyph kind="vertical" />
                    </button>
                  </>
                )}
              </div>
            </>
          )}

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            {selectedNodeIds.length === 1 && (
              <button type="button" className={styles.toolBtn} onClick={() => openInlineLabelForNode(primaryNode.id)}>
                <Icon name="edit" size={12} />
                <span>{tx("Rename")}</span>
              </button>
            )}
            <button type="button" className={styles.toolBtn} onClick={handleDuplicateSelection}>
              <Icon name="copy" size={12} />
              <span>{tx("Duplicate")}</span>
            </button>
            <button type="button" className={styles.toolBtn} onClick={handleWrapSubgraph}>
              <Icon name="layers" size={12} />
              <span>{tx("Subgraph")}</span>
            </button>
            <button
              type="button"
              className={clsx(styles.toolBtn, styles.toolBtnDanger)}
              onClick={handleDeleteSelection}
            >
              <Icon name="trash" size={12} />
              <span>{tx("Delete")}</span>
            </button>
          </div>
        </div>
      );
    }

    if (selectedEdge) {
      const currentEdgeLayout = normalizeEdgeLayout(parseMermaidLayout(source).edges?.[String(selectedEdge.index)]);
      const activeRoute: EdgeRouteStyle = currentEdgeLayout?.route ?? (currentEdgeLayout?.bend ? "curved" : "auto");
      const hasCustomBend = Boolean(currentEdgeLayout);
      const applyEdgeRoute = (nextRoute: EdgeRouteStyle) => {
        const layout = parseMermaidLayout(source);
        const key = String(selectedEdge.index);
        if (nextRoute === "auto") {
          if (layout.edges) delete layout.edges[key];
          commitSource(writeMermaidLayout(source, layout));
          return;
        }
        const prev = normalizeEdgeLayout(layout.edges?.[key]);
        const nextEntry = {
          ...(prev?.fromPort ? { fromPort: prev.fromPort } : {}),
          ...(prev?.toPort ? { toPort: prev.toPort } : {}),
          ...(nextRoute !== "straight" && prev?.bend ? { bend: prev.bend } : {}),
          route: nextRoute,
        };
        commitSource(
          writeMermaidLayout(source, {
            ...layout,
            edges: { ...(layout.edges ?? {}), [key]: nextEntry },
          }),
        );
      };
      return (
        <div
          className={clsx(styles.inspector, floating && styles.inspectorFloating)}
          data-mermaid-inspector="edge"
          role="region"
          aria-label={tx("Edge properties")}
        >
          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Line")}</span>
            {EDGE_LINE_STYLES.map((st) => (
              <button
                key={st.id}
                type="button"
                className={clsx(styles.toolBtn, selectedEdge.lineStyle === st.id && styles.toolBtnActive)}
                aria-pressed={selectedEdge.lineStyle === st.id}
                onClick={() => commitSource(setFlowchartEdgeStyle(source, selectedEdge.index, { lineStyle: st.id }))}
              >
                {tx(st.label)}
              </button>
            ))}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Arrow")}</span>
            {EDGE_ARROWHEADS.map((ar) => (
              <button
                key={ar.id}
                type="button"
                className={clsx(styles.toolBtn, selectedEdge.arrowhead === ar.id && styles.toolBtnActive)}
                aria-pressed={selectedEdge.arrowhead === ar.id}
                onClick={() => commitSource(setFlowchartEdgeStyle(source, selectedEdge.index, { arrowhead: ar.id }))}
              >
                {tx(ar.label)}
              </button>
            ))}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Route")}</span>
            {EDGE_ROUTE_STYLES.map((rt) => (
              <button
                key={rt.id}
                type="button"
                className={clsx(styles.toolBtn, activeRoute === rt.id && styles.toolBtnActive)}
                aria-pressed={activeRoute === rt.id}
                onClick={() => applyEdgeRoute(rt.id)}
              >
                {tx(rt.label)}
              </button>
            ))}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Color")}</span>
            {EDGE_COLOR_PRESETS.map((preset) => {
              const active =
                preset.id === "default"
                  ? !selectedEdge.linkStyle?.stroke
                  : selectedEdge.linkStyle?.stroke?.toLowerCase() === preset.stroke?.toLowerCase();
              const swatchStyle = (
                preset.stroke ? { "--swatch-fill": preset.stroke, "--swatch-stroke": preset.stroke } : {}
              ) as CSSProperties;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={styles.swatchBtn}
                  style={swatchStyle}
                  aria-label={tx(preset.label)}
                  title={tx(preset.label)}
                  aria-pressed={active}
                  onClick={() =>
                    commitSource(
                      setFlowchartEdgeLinkStyle(
                        source,
                        selectedEdge.index,
                        preset.id === "default" ? null : { stroke: preset.stroke },
                      ),
                    )
                  }
                />
              );
            })}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <button type="button" className={styles.toolBtn} onClick={() => openInlineLabelForEdge(selectedEdge.index)}>
              <Icon name="edit" size={12} />
              <span>{tx("Label")}</span>
            </button>
            <button
              type="button"
              className={styles.toolBtn}
              onClick={() =>
                commitSource(pinCurrentNodePositions(reverseFlowchartEdge(source, selectedEdge.index), geometry))
              }
            >
              <Icon name="swap-panels" size={12} />
              <span>{tx("Reverse")}</span>
            </button>
            {hasCustomBend && (
              <button type="button" className={styles.toolBtn} onClick={() => applyEdgeRoute("auto")}>
                <Icon name="refresh" size={12} />
                <span>{tx("Reset curve")}</span>
              </button>
            )}
            <button
              type="button"
              className={clsx(styles.toolBtn, styles.toolBtnDanger)}
              onClick={handleDeleteSelection}
            >
              <Icon name="trash" size={12} />
              <span>{tx("Delete")}</span>
            </button>
          </div>
        </div>
      );
    }

    return null;
  };

  const renderStructuredOrFallbackStrip = () => {
    if (!isVisualActive) return null;

    if (kind.mode === "structured") {
      const selected = structuredItems.find((it) => it.id === selectedItemId) ?? null;
      const messageCount = structuredItems.filter((it) => it.kind === "message").length;
      return (
        <div className={styles.itemStrip} data-mermaid-structured-strip="">
          <span className={styles.inspectorLabel}>{tx("Elements")}</span>
          {structuredItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={clsx(styles.itemChip, selectedItemId === item.id && styles.itemChipSelected)}
              onClick={() => {
                setSelectedItemId(item.id);
                setItemEditDraft(item.label);
                setEditingItem(false);
              }}
              onDoubleClick={() => {
                setSelectedItemId(item.id);
                setItemEditDraft(item.label);
                setEditingItem(true);
              }}
            >
              <span>{item.from && item.to ? `${item.from} → ${item.to}: ${item.label || "…"}` : item.label}</span>
            </button>
          ))}
          {selected && !editingItem && (
            <div className={styles.toolbarGroup}>
              <button
                type="button"
                className={styles.toolBtn}
                onClick={() => {
                  setItemEditDraft(selected.label);
                  setEditingItem(true);
                }}
              >
                <Icon name="edit" size={12} />
                <span>{tx("Rename")}</span>
              </button>
              {kind.subtype === "sequence" && selected.kind === "message" && selected.messageIndex !== undefined && (
                <>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={tx("Move up")}
                    title={tx("Move up")}
                    disabled={selected.messageIndex === 0}
                    onClick={() => {
                      const nextIdx = selected.messageIndex! - 1;
                      commitSource(reorderSequenceMessage(source, selected.messageIndex!, "up"));
                      setSelectedItemId(`message:${nextIdx}`);
                    }}
                  >
                    <Icon name="arrow-up" size={12} />
                  </button>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={tx("Move down")}
                    title={tx("Move down")}
                    disabled={selected.messageIndex >= messageCount - 1}
                    onClick={() => {
                      const nextIdx = selected.messageIndex! + 1;
                      commitSource(reorderSequenceMessage(source, selected.messageIndex!, "down"));
                      setSelectedItemId(`message:${nextIdx}`);
                    }}
                  >
                    <Icon name="arrow-down" size={12} />
                  </button>
                </>
              )}
              <button
                type="button"
                className={clsx(styles.toolBtn, styles.toolBtnDanger)}
                onClick={handleDeleteSelection}
              >
                <Icon name="trash" size={12} />
                <span>{tx("Delete")}</span>
              </button>
            </div>
          )}
          {selected && editingItem && (
            <form
              className={styles.itemEditForm}
              onSubmit={(e) => {
                e.preventDefault();
                commitSource(renameStructuredItem(source, selected.id, itemEditDraft));
                setEditingItem(false);
              }}
            >
              <input
                type="text"
                className={styles.itemEditInput}
                aria-label={tx("Edit label")}
                value={itemEditDraft}
                autoFocus
                onChange={(e) => setItemEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditingItem(false);
                }}
              />
              <button type="submit" className={clsx(styles.toolBtn, styles.toolBtnPrimary)}>
                {tx("Apply")}
              </button>
            </form>
          )}
        </div>
      );
    }

    if (kind.mode === "fallback" && kind.supportsItemLabels && fallbackItems.length > 0) {
      const selected = fallbackItems.find((it) => it.id === selectedItemId) ?? null;
      return (
        <div className={styles.itemStrip} data-mermaid-fallback-strip="">
          <span className={styles.inspectorLabel}>{tx("Labels")}</span>
          {fallbackItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={clsx(styles.itemChip, selectedItemId === item.id && styles.itemChipSelected)}
              onClick={() => {
                setSelectedItemId(item.id);
                setItemEditDraft(item.label);
                setEditingItem(true);
              }}
            >
              <span>{item.label}</span>
            </button>
          ))}
          {selected && editingItem && (
            <form
              className={styles.itemEditForm}
              onSubmit={(e) => {
                e.preventDefault();
                commitSource(renameFallbackItem(source, selected.lineIndex, itemEditDraft));
                setEditingItem(false);
              }}
            >
              <input
                type="text"
                className={styles.itemEditInput}
                aria-label={tx("Edit label")}
                value={itemEditDraft}
                autoFocus
                onChange={(e) => setItemEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setEditingItem(false);
                }}
              />
              <button type="submit" className={clsx(styles.toolBtn, styles.toolBtnPrimary)}>
                {tx("Apply")}
              </button>
            </form>
          )}
        </div>
      );
    }

    return null;
  };

  const renderViewportHud = () => (
    <div
      className={styles.viewportHud}
      role="toolbar"
      aria-label={tx("Viewport controls")}
      data-mermaid-viewport-hud=""
    >
      <button
        type="button"
        className={clsx(styles.toolBtn, panMode && styles.toolBtnActive)}
        aria-pressed={panMode}
        onClick={() => setPanMode((v) => !v)}
      >
        <span>{tx("Pan")}</span>
      </button>
      <span className={styles.toolbarSep} />
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={tx("Zoom out")}
        title={tx("Zoom out")}
        onClick={() => setZoom((z) => Number(Math.max(0.35, z - 0.15).toFixed(2)))}
      >
        <Icon name="zoom-out" size={12} />
      </button>
      <button
        type="button"
        className={styles.toolBtn}
        aria-label={tx("Reset zoom")}
        onClick={() => {
          setZoom(1);
          setPan({ x: 0, y: 0 });
        }}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={tx("Zoom in")}
        title={tx("Zoom in")}
        onClick={() => setZoom((z) => Number(Math.min(3, z + 0.15).toFixed(2)))}
      >
        <Icon name="zoom-in" size={12} />
      </button>
      <button
        type="button"
        className={styles.toolBtn}
        aria-label={tx("Zoom to fit")}
        title={tx("Zoom to fit")}
        onClick={handleZoomToFit}
      >
        <span>{tx("Fit")}</span>
      </button>
    </div>
  );

  const renderToolbar = (inExpanded: boolean) => (
    <div className={styles.toolbar} role="toolbar" aria-label={tx("Diagram editor")}>
      {kind.mode === "flowchart" && flowchart && (
        <>
          {!inExpanded && (
            <>
              <button type="button" className={styles.toolBtn} onClick={() => handleAddNode("rect")}>
                <Icon name="plus" size={12} />
                <span>{tx("Add node")}</span>
              </button>
              <button type="button" className={styles.toolBtn} onClick={handleWrapSubgraph}>
                <Icon name="layers" size={12} />
                <span>{tx("Subgraph")}</span>
              </button>
            </>
          )}
          <select
            className={styles.directionSelect}
            aria-label={tx("Diagram direction")}
            value={flowchart.direction === "TB" ? "TD" : flowchart.direction}
            onChange={(e) => commitSource(setFlowchartDirection(source, e.target.value as FlowchartDirection))}
          >
            {DIRECTIONS.map((dir) => (
              <option key={dir} value={dir}>
                {dir}
              </option>
            ))}
          </select>
          <span className={styles.toolbarSep} />
          {customLayoutActive ? (
            <div className={styles.toolbarGroup}>
              <span className={clsx(styles.badge, styles.badgeAccent)}>{tx("Custom layout")}</span>
              <button type="button" className={styles.toolBtn} onClick={handleResetAutoLayout}>
                <Icon name="refresh" size={12} />
                <span>{tx("Reset to Auto")}</span>
              </button>
            </div>
          ) : (
            <span className={styles.badge}>{tx("Auto layout")}</span>
          )}
        </>
      )}

      {kind.mode === "structured" && (
        <>
          <span className={styles.badge}>{kind.subtype}</span>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={() =>
              commitSource(
                addStructuredItem(
                  source,
                  kind.subtype as "sequence" | "state" | "class" | "er",
                  kind.subtype === "sequence" ? tx("New message") : tx("New item"),
                ),
              )
            }
          >
            <Icon name="plus" size={12} />
            <span>{tx("Add item")}</span>
          </button>
        </>
      )}

      {kind.mode === "fallback" && (
        <span className={styles.badge} data-mermaid-fallback-badge={kind.subtype}>
          {kind.subtype === "other" ? tx("Diagram") : kind.subtype}
        </span>
      )}

      <span className={styles.toolbarSpacer} />

      {!inExpanded && (
        <>
          <div className={styles.toolbarGroup}>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={tx("Zoom out")}
              title={tx("Zoom out")}
              onClick={() => setZoom((z) => Number(Math.max(0.35, z - 0.15).toFixed(2)))}
            >
              <Icon name="zoom-out" size={12} />
            </button>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label={tx("Reset zoom")}
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={tx("Zoom in")}
              title={tx("Zoom in")}
              onClick={() => setZoom((z) => Number(Math.min(3, z + 0.15).toFixed(2)))}
            >
              <Icon name="zoom-in" size={12} />
            </button>
          </div>
          <span className={styles.toolbarSep} />
        </>
      )}

      {inExpanded ? (
        <>
          <button
            type="button"
            className={clsx(styles.toolBtn, showExpandedSource && styles.toolBtnActive)}
            aria-pressed={showExpandedSource}
            onClick={() => setShowExpandedSource((v) => !v)}
          >
            <Icon name="md-code-block" size={12} />
            <span>{tx("Code")}</span>
          </button>
          <button
            type="button"
            className={clsx(styles.toolBtn, styles.toolBtnPrimary)}
            onClick={() => {
              commitInlineLabel();
              setExpanded(false);
              expandedCloseFocusRef.current?.focus();
            }}
          >
            <span>{tx("Done")}</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className={clsx(styles.toolBtn, editingSource && styles.toolBtnActive)}
            aria-pressed={editingSource}
            onClick={onToggleSource}
          >
            <Icon name="md-code-block" size={12} />
            <span>{editingSource ? tx("Hide source") : tx("Code")}</span>
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={tx("Expand diagram")}
            title={tx("Expand diagram")}
            onClick={() => {
              commitInlineLabel();
              setExpanded(true);
            }}
          >
            <Icon name="fullscreen" size={12} />
          </button>
          <button
            type="button"
            className={clsx(styles.toolBtn, styles.toolBtnPrimary)}
            onClick={() => {
              commitInlineLabel();
              setInlineEditing(false);
              setConnectPreview(null);
              setSnapTarget(null);
              setSelectedNodeIds([]);
              setSelectedEdgeIndex(null);
            }}
          >
            <span>{tx("Done")}</span>
          </button>
        </>
      )}
    </div>
  );

  const renderCanvasContent = (hostRef: React.RefObject<HTMLDivElement | null>, inExpanded: boolean) => {
    const showOverlay = isVisualActive && kind.mode === "flowchart" && Boolean(geometry) && Boolean(mermaidMarkup);
    const naturalWidth = mermaidWidth && mermaidWidth > 0 ? Number(mermaidWidth.toFixed(2)) : undefined;
    const stageStyle: CSSProperties | undefined =
      naturalWidth || zoom !== 1 || pan.x !== 0 || pan.y !== 0
        ? ({
            ...(naturalWidth
              ? {
                  "--diagram-width": `${naturalWidth}px`,
                  "--diagram-units": String(naturalWidth),
                }
              : {}),
            ...(zoom !== 1 || pan.x !== 0 || pan.y !== 0
              ? { transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }
              : {}),
          } as CSSProperties)
        : undefined;

    return (
      <div
        ref={viewportRef}
        data-mermaid-viewport=""
        className={clsx(
          styles.viewport,
          (inExpanded || isVisualActive) && styles.viewportGrid,
          inExpanded && styles.expandedViewport,
          (panMode || spacePanning) && styles.viewportPanning,
        )}
        onWheel={handleWheel}
        onDragOver={kind.mode === "flowchart" ? (e) => e.preventDefault() : undefined}
        onDrop={kind.mode === "flowchart" ? handleCanvasDrop : undefined}
        onClick={() => {
          if (editable && !inlineEditing && !expanded) {
            setInlineEditing(true);
          }
        }}
        onDoubleClick={() => {
          if (!editable) return;
          if (!inlineEditing && !expanded) {
            if (kind.mode === "fallback" && !kind.supportsItemLabels) {
              onToggleSource();
            } else {
              setInlineEditing(true);
            }
          }
        }}
      >
        {mermaidMarkup ? (
          <div className={styles.stageWrap} data-natural-width={naturalWidth ? "" : undefined} style={stageStyle}>
            <div
              ref={hostRef}
              data-md-mermaid-preview=""
              className={clsx(styles.svgHost, mermaidError && styles.svgHostDimmed)}
              dangerouslySetInnerHTML={mermaidMarkup}
            />
            {showOverlay && geometry && (
              <svg
                ref={overlaySvgRef}
                className={styles.overlaySvg}
                viewBox={`${geometry.viewBox.x} ${geometry.viewBox.y} ${geometry.viewBox.width} ${geometry.viewBox.height}`}
                data-mermaid-overlay=""
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                onPointerLeave={() => {
                  setHoveredNodeId(null);
                  setHoveredPort(null);
                }}
                onDoubleClick={handleOverlayDoubleClick}
                onContextMenu={handleOverlayContextMenu}
              >
                <defs>
                  <marker
                    id="openidea-connect-arrow"
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1.5 L 9 5 L 0 8.5 z" className={styles.connectPreviewArrow} />
                  </marker>
                </defs>

                {/* Subgraph drop highlights & title double-click targets */}
                {geometry.subgraphs.map((sg) => (
                  <g key={sg.id}>
                    <rect
                      x={sg.box.x}
                      y={sg.box.y}
                      width={sg.box.width}
                      height={sg.box.height}
                      rx={6}
                      data-hit-subgraph={sg.id}
                      className={hoveredSubgraphDrop === sg.id ? styles.subgraphDropTarget : styles.subgraphHit}
                    />
                  </g>
                ))}

                {/* Edge hit targets */}
                {geometry.edges.map((edge) => (
                  <path
                    key={edge.index}
                    d={edge.pathD}
                    transform={edge.pathTransform}
                    className={styles.edgeHit}
                    data-hit-edge={String(edge.index)}
                  />
                ))}

                {/* Lucidchart Quick-Add ghost arrow + shape preview when hovering a port dot */}
                {quickAddPreview && (
                  <g className={styles.quickAddGhost} data-mermaid-quick-add-preview="">
                    <line
                      x1={quickAddPreview.start.x}
                      y1={quickAddPreview.start.y}
                      x2={quickAddPreview.end.x}
                      y2={quickAddPreview.end.y}
                      markerEnd="url(#openidea-connect-arrow)"
                      className={styles.quickAddGhostLine}
                    />
                    <rect
                      x={quickAddPreview.box.x}
                      y={quickAddPreview.box.y}
                      width={quickAddPreview.box.width}
                      height={quickAddPreview.box.height}
                      rx={6}
                      className={styles.quickAddGhostNode}
                    />
                    <path
                      d={`M ${quickAddPreview.box.cx - 5} ${quickAddPreview.box.cy} H ${quickAddPreview.box.cx + 5} M ${quickAddPreview.box.cx} ${quickAddPreview.box.cy - 5} V ${quickAddPreview.box.cy + 5}`}
                      className={styles.quickAddGhostPlus}
                    />
                  </g>
                )}

                {/* Node hit boxes + Smart/Port snap halo + Lucidchart-style modeless 4-side hover ports */}
                {geometry.nodes.map((node) => {
                  const isSelected = activeSelectedNodeIds.includes(node.id);
                  const isSnapTarget = snapTarget?.nodeId === node.id;
                  const showPorts = isSelected || hoveredNodeId === node.id || isSnapTarget;
                  const ports: Array<{ side: EdgePortSide; x: number; y: number }> = [
                    { side: "n", x: node.box.cx, y: node.box.y },
                    { side: "e", x: node.box.x + node.box.width, y: node.box.cy },
                    { side: "s", x: node.box.cx, y: node.box.y + node.box.height },
                    { side: "w", x: node.box.x, y: node.box.cy },
                  ];
                  return (
                    <g
                      key={node.id}
                      onPointerEnter={() => setHoveredNodeId(node.id)}
                      onPointerLeave={() => {
                        setHoveredNodeId((prev) => (prev === node.id ? null : prev));
                        setHoveredPort((prev) => (prev?.nodeId === node.id ? null : prev));
                      }}
                    >
                      <rect
                        x={node.box.x - 2}
                        y={node.box.y - 2}
                        width={node.box.width + 4}
                        height={node.box.height + 4}
                        rx={4}
                        data-hit-node={node.id}
                        className={clsx(
                          styles.nodeHit,
                          isSelected && styles.nodeHitSelected,
                          isSnapTarget && styles.nodeHitConnectTarget,
                        )}
                      />
                      {showPorts &&
                        ports.map((p) => {
                          const isSnappedPort =
                            isSnapTarget && snapTarget?.mode === "port" && snapTarget?.side === p.side;
                          return (
                            <g
                              key={p.side}
                              className={styles.portGroup}
                              onPointerEnter={() => setHoveredPort({ nodeId: node.id, side: p.side })}
                              onPointerLeave={() =>
                                setHoveredPort((prev) =>
                                  prev?.nodeId === node.id && prev?.side === p.side ? null : prev,
                                )
                              }
                            >
                              <circle
                                cx={p.x}
                                cy={p.y}
                                r={isSnappedPort ? 6.5 : 5}
                                className={clsx(styles.portHandle, isSnappedPort && styles.portHandleSnapped)}
                              />
                              <circle
                                cx={p.x}
                                cy={p.y}
                                r={11}
                                className={styles.portHitArea}
                                data-port-node={node.id}
                                data-port-side={p.side}
                              />
                            </g>
                          );
                        })}
                    </g>
                  );
                })}

                {/* Selected edge soft halo + hollow endpoint grips + track/bend handle rendered above node ports */}
                {geometry.edges.map((edge) => {
                  if (selectedEdgeIndex !== edge.index) return null;
                  return (
                    <g key={`selected-edge-${edge.index}`}>
                      <path d={edge.pathD} transform={edge.pathTransform} className={styles.edgeSelectedPath} />
                      <g className={styles.endpointGroup}>
                        <circle cx={edge.start.x} cy={edge.start.y} r={3.5} className={styles.endpointHandle} />
                        <circle
                          cx={edge.start.x}
                          cy={edge.start.y}
                          r={10}
                          className={styles.endpointHitArea}
                          data-endpoint-edge={String(edge.index)}
                          data-endpoint-end="from"
                        />
                      </g>
                      <g className={styles.endpointGroup}>
                        <circle cx={edge.end.x} cy={edge.end.y} r={3.5} className={styles.endpointHandle} />
                        <circle
                          cx={edge.end.x}
                          cy={edge.end.y}
                          r={10}
                          className={styles.endpointHitArea}
                          data-endpoint-edge={String(edge.index)}
                          data-endpoint-end="to"
                        />
                      </g>
                      <g className={styles.bendGroup}>
                        <circle cx={edge.control.x} cy={edge.control.y} r={4.5} className={styles.bendHandle} />
                        <circle
                          cx={edge.control.x}
                          cy={edge.control.y}
                          r={10}
                          className={clsx(
                            styles.bendHitArea,
                            edge.elbowAxis === "x" && styles.bendHandleX,
                            edge.elbowAxis === "y" && styles.bendHandleY,
                          )}
                          data-bend-edge={String(edge.index)}
                        />
                      </g>
                    </g>
                  );
                })}

                {/* Option/Alt+drag duplicate ghost preview boxes */}
                {duplicateGhosts.map((g) => (
                  <rect
                    key={g.id}
                    x={g.box.x}
                    y={g.box.y}
                    width={g.box.width}
                    height={g.box.height}
                    rx={6}
                    className={styles.quickAddGhostNode}
                  />
                ))}

                {/* Magnetic snap alignment guides */}
                {snapGuides.map((g) =>
                  g.axis === "x" ? (
                    <line
                      key={`x-${g.pos}-${g.from}`}
                      x1={g.pos}
                      y1={g.from}
                      x2={g.pos}
                      y2={g.to}
                      className={styles.snapGuide}
                    />
                  ) : (
                    <line
                      key={`y-${g.pos}-${g.from}`}
                      x1={g.from}
                      y1={g.pos}
                      x2={g.to}
                      y2={g.pos}
                      className={styles.snapGuide}
                    />
                  ),
                )}

                {/* Live connect / rewire / shape-prompt preview arrow */}
                {(connectPreview || shapePrompt) && (
                  <line
                    x1={(connectPreview?.from ?? shapePrompt!.startSvg).x}
                    y1={(connectPreview?.from ?? shapePrompt!.startSvg).y}
                    x2={(connectPreview?.to ?? shapePrompt!.dropSvg).x}
                    y2={(connectPreview?.to ?? shapePrompt!.dropSvg).y}
                    markerEnd="url(#openidea-connect-arrow)"
                    className={styles.connectPreview}
                  />
                )}

                {/* Marquee multi-select box */}
                {marqueeRect && (
                  <rect
                    x={marqueeRect.x}
                    y={marqueeRect.y}
                    width={marqueeRect.width}
                    height={marqueeRect.height}
                    className={styles.marquee}
                  />
                )}
              </svg>
            )}

            {/* Lucidchart drop-to-blank Shape Auto-Prompt popover */}
            {shapePrompt && (
              <div
                data-mermaid-shape-prompt=""
                role="dialog"
                aria-label={tx("Insert shape")}
                className={styles.shapePrompt}
                style={{ left: `${shapePrompt.xPct}%`, top: `${shapePrompt.yPct}%` }}
              >
                {PROMPT_SHAPES.map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    className={styles.shapeBtn}
                    aria-label={tx(SHAPE_LABELS[shape])}
                    title={tx(SHAPE_LABELS[shape])}
                    onClick={() =>
                      spawnConnectedNodeAt(shapePrompt.fromId, shape, shapePrompt.dropSvg, shapePrompt.fromPort)
                    }
                  >
                    <ShapeGlyph shape={shape} />
                  </button>
                ))}
              </div>
            )}

            {/* Right-click context menu for nodes and edges */}
            {contextMenu && (
              <div
                data-mermaid-context-menu=""
                role="menu"
                className={styles.contextMenu}
                style={{ left: `${contextMenu.xPct}%`, top: `${contextMenu.yPct}%` }}
              >
                {contextMenu.kind === "node" ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const id = contextMenu.nodeId;
                        setContextMenu(null);
                        openInlineLabelForNode(id);
                      }}
                    >
                      <Icon name="edit" size={12} />
                      <span>{tx("Edit label")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        setContextMenu(null);
                        handleCopySelection();
                      }}
                    >
                      <Icon name="copy" size={12} />
                      <span>{tx("Copy")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        setContextMenu(null);
                        handleDuplicateSelection();
                      }}
                    >
                      <Icon name="copy" size={12} />
                      <span>{tx("Duplicate")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        setContextMenu(null);
                        handleWrapSubgraph();
                      }}
                    >
                      <Icon name="layers" size={12} />
                      <span>{tx("Wrap in subgraph")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={clsx(styles.contextMenuItem, styles.contextMenuItemDanger)}
                      onClick={() => {
                        setContextMenu(null);
                        handleDeleteSelection();
                      }}
                    >
                      <Icon name="trash" size={12} />
                      <span>{tx("Delete")}</span>
                    </button>
                  </>
                ) : contextMenu.kind === "edge" ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const idx = contextMenu.edgeIndex;
                        setContextMenu(null);
                        openInlineLabelForEdge(idx);
                      }}
                    >
                      <Icon name="edit" size={12} />
                      <span>{tx("Edit label")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const idx = contextMenu.edgeIndex;
                        setContextMenu(null);
                        commitSource(pinCurrentNodePositions(reverseFlowchartEdge(source, idx), geometry));
                      }}
                    >
                      <Icon name="swap-panels" size={12} />
                      <span>{tx("Reverse")}</span>
                    </button>
                    {Boolean(
                      normalizeEdgeLayout(parseMermaidLayout(source).edges?.[String(contextMenu.edgeIndex)]),
                    ) && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          const idx = contextMenu.edgeIndex;
                          setContextMenu(null);
                          const layout = parseMermaidLayout(source);
                          if (layout.edges) delete layout.edges[String(idx)];
                          commitSource(writeMermaidLayout(source, layout));
                        }}
                      >
                        <Icon name="refresh" size={12} />
                        <span>{tx("Reset line")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={clsx(styles.contextMenuItem, styles.contextMenuItemDanger)}
                      onClick={() => {
                        setContextMenu(null);
                        handleDeleteSelection();
                      }}
                    >
                      <Icon name="trash" size={12} />
                      <span>{tx("Delete")}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const pt = contextMenu.svgPt;
                        setContextMenu(null);
                        handleAddNode("rect", { atPoint: pt, autoEdit: true });
                      }}
                    >
                      <Icon name="plus" size={12} />
                      <span>{tx("Add node")}</span>
                    </button>
                    {hasCopiedNodes && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          const pt = contextMenu.svgPt;
                          setContextMenu(null);
                          handlePasteNodes(pt);
                        }}
                      >
                        <Icon name="copy" size={12} />
                        <span>{tx("Paste")}</span>
                      </button>
                    )}
                    {flowchart && flowchart.nodes.length > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          setContextMenu(null);
                          setSelectedNodeIds(flowchart.nodes.map((n) => n.id));
                          setSelectedEdgeIndex(null);
                        }}
                      >
                        <span>{tx("Select all")}</span>
                      </button>
                    )}
                    {customLayoutActive && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          setContextMenu(null);
                          handleResetAutoLayout();
                        }}
                      >
                        <Icon name="refresh" size={12} />
                        <span>{tx("Reset to Auto")}</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Inline double-click multi-line label editor (Enter = newline, tap-away / Cmd+Enter / blur = commit, Esc = cancel) */}
            {inlineLabel && (
              <form
                data-mermaid-inline-label=""
                className={styles.inlineLabelForm}
                style={{ left: `${inlineLabel.xPct}%`, top: `${inlineLabel.yPct}%` }}
                onSubmit={(e) => {
                  e.preventDefault();
                  commitInlineLabel();
                }}
              >
                <textarea
                  ref={inlineInputRef}
                  className={styles.inlineLabelInput}
                  aria-label={tx("Diagram label")}
                  rows={Math.max(1, Math.min(8, inlineLabelDraft.split("\n").length))}
                  value={inlineLabelDraft}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setInlineLabelDraft(nextVal);
                    if (inlineLabelActiveRef.current) {
                      inlineLabelActiveRef.current.draft = nextVal;
                    }
                  }}
                  onBlur={commitInlineLabel}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Escape") {
                      e.preventDefault();
                      cancelInlineLabel();
                    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      commitInlineLabel();
                    }
                  }}
                />
              </form>
            )}
          </div>
        ) : (
          !mermaidError && <div className={styles.statusText}>{tx("Rendering diagram…")}</div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={expandedCloseFocusRef}
      className={styles.root}
      tabIndex={isVisualActive ? 0 : -1}
      contentEditable={false}
      data-mermaid-visual-editor=""
      data-mermaid-kind={kind.subtype}
      data-edit-mode={expanded ? "expanded" : inlineEditing ? "inline" : "reading"}
      onPointerDownCapture={handleContainerPointerDownCapture}
      onKeyDown={handleKeyDown}
    >
      {/* Reading state hover quick-pill */}
      {!inlineEditing && !expanded && (
        <div className={styles.quickPill} data-mermaid-quick-pill="">
          {editable && (
            <button type="button" className={styles.toolBtn} onClick={() => setInlineEditing(true)}>
              <Icon name="edit" size={12} />
              <span>{tx("Edit")}</span>
            </button>
          )}
          {!editingSource && (
            <button type="button" className={styles.toolBtn} onClick={onToggleSource}>
              <Icon name="md-code-block" size={12} />
              <span>{tx("Code")}</span>
            </button>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={tx("Expand diagram")}
            title={tx("Expand diagram")}
            onClick={() => setExpanded(true)}
          >
            <Icon name="fullscreen" size={12} />
          </button>
        </div>
      )}

      {/* Inline Quick-Edit toolbar */}
      {inlineEditing && !expanded && renderToolbar(false)}

      {/* Inline canvas (stays mounted so DOM node identity is preserved across edits) */}
      {!expanded && renderCanvasContent(inlineSvgHostRef, false)}

      {/* Inline contextual inspector or structured/fallback strip */}
      {!expanded && renderInspector(false)}
      {!expanded && renderStructuredOrFallbackStrip()}

      {/* Non-destructive error banner */}
      {!expanded && mermaidError && (
        <div className={styles.errorBanner} role="alert">
          {mermaidError}
        </div>
      )}

      {/* Expanded Focus Canvas (portal to document.body) */}
      {expanded &&
        createPortal(
          <div
            className={styles.expandedBackdrop}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                commitInlineLabel();
                setExpanded(false);
                expandedCloseFocusRef.current?.focus();
              }
            }}
          >
            <div
              className={styles.expandedDialog}
              role="dialog"
              aria-modal="true"
              aria-label={tx("Mermaid visual editor")}
              data-mermaid-expanded-dialog=""
              tabIndex={-1}
              onPointerDownCapture={handleContainerPointerDownCapture}
              onKeyDown={handleKeyDown}
            >
              {renderToolbar(true)}
              <div className={styles.expandedBody}>
                {kind.mode === "flowchart" && editable && (
                  <div className={styles.paletteRail} role="region" aria-label={tx("Shapes")}>
                    <span className={styles.paletteTitle}>{tx("Shapes")}</span>
                    {FLOWCHART_SHAPES.map((shape) => (
                      <button
                        key={shape}
                        type="button"
                        draggable
                        className={styles.shapeBtn}
                        aria-label={tx(SHAPE_LABELS[shape])}
                        title={tx(SHAPE_LABELS[shape])}
                        onDragStart={handlePaletteDragStart(shape)}
                        onClick={() => handleAddNode(shape)}
                      >
                        <ShapeGlyph shape={shape} />
                      </button>
                    ))}
                    <span className={styles.paletteSep} />
                    <button
                      type="button"
                      className={styles.shapeBtn}
                      aria-label={tx("Subgraph")}
                      title={tx("Subgraph")}
                      onClick={handleWrapSubgraph}
                    >
                      <Icon name="layers" size={13} />
                    </button>
                  </div>
                )}

                <div className={styles.expandedCanvasWrap}>
                  {renderInspector(true)}
                  {renderCanvasContent(expandedSvgHostRef, true)}
                  {mermaidError && (
                    <div className={styles.errorBanner} role="alert">
                      {mermaidError}
                    </div>
                  )}
                  {renderStructuredOrFallbackStrip()}
                  {renderViewportHud()}
                </div>

                {showExpandedSource && (
                  <div className={styles.sourceDrawer} data-mermaid-source-drawer="">
                    <div className={styles.sourceDrawerHeader}>
                      <span>{tx("Mermaid source")}</span>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label={tx("Close source")}
                        onClick={() => setShowExpandedSource(false)}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </div>
                    <textarea
                      className={styles.sourceTextarea}
                      aria-label={tx("Mermaid source")}
                      value={source}
                      readOnly={!editable}
                      spellCheck={false}
                      onChange={(e) => commitSource(e.target.value)}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
