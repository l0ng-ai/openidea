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
import { registerKeyClaim } from "@/platform/keymap";
import { Icon } from "@/ui";
import {
  applyMermaidLayoutToSvg,
  computeAlignedPositions,
  computeDistributedPositions,
  computeNodeResize,
  computeQuickAddPreview,
  computeSnapGuides,
  computeSubgraphResize,
  extractSvgGeometry,
  nearestPortSide,
  portPointOfBox,
  shouldApplyMermaidLayout,
  type AlignKind,
  type DistributeAxis,
  type ResizeHandle,
  type SizeMatchGuide,
  type SnapGuide,
  type SvgDiagramGeometry,
  type SvgPoint,
  type SvgRect,
} from "../mermaidLayout";
import {
  getPlainTextSelection,
  hasTextDecorationToken,
  inspectRichLabelSelection,
  parseMermaidRichRuns,
  sanitizeMermaidInlineHtml,
  serializeRichLabelDom,
  setPlainTextSelection,
  stripRichLabelTag,
  toggleRichLabelRuns,
  toggleTextDecorationValue,
  type PlainTextSelection,
  type RichLabelFlags,
  type RichLabelTag,
} from "../mermaidRichLabel";
import {
  BASIC_FLOWCHART_SHAPES,
  EXTENDED_FLOWCHART_SHAPES,
  FLOWCHART_SHAPES,
  MERMAID_DIAGRAM_LABELS,
  SYMBOL_FLOWCHART_SHAPES,
  SYSTEM_FLOWCHART_SHAPES,
  addFlowchartEdge,
  addFlowchartNode,
  addStructuredItem,
  clearMermaidLayout,
  createFlowchartSubgraph,
  deleteFlowchartEdge,
  deleteFlowchartNodes,
  deleteFlowchartSubgraph,
  deleteStructuredItem,
  detectMermaidDiagramKind,
  duplicateFlowchartNodes,
  hasMermaidLayout,
  mermaidLabelToEditableText,
  moveNodeToSubgraph,
  normalizeEdgeLayout,
  parseFallbackItems,
  parseFlowchart,
  parseFlowchartFrontmatter,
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
  setFlowchartCurve,
  setFlowchartDirection,
  setFlowchartEdgeCurve,
  setFlowchartEdgeLinkStyle,
  setFlowchartEdgeStyle,
  setFlowchartGridPlacement,
  setFlowchartLayout,
  setFlowchartNodeShape,
  setFlowchartNodeStyle,
  setFlowchartSubgraphStyle,
  ungroupFlowchartSubgraph,
  writeMermaidLayout,
  type EdgePortSide,
  type EdgeRouteStyle,
  type FlowchartCurveStyle,
  type FlowchartDirection,
  type FlowchartEdgeArrowhead,
  type FlowchartEdgeLineStyle,
  type FlowchartLayoutEngine,
  type FlowchartModel,
  type FlowchartNodeShape,
  type FlowchartNodeStyle,
  type FlowchartTextAlign,
  type GridHorizontalAlign,
  type GridPlacement,
  type GridVerticalAlign,
} from "../mermaidVisualModel";
import styles from "./MermaidVisualEditor.module.css";

export interface MermaidVisualEditorProps {
  source: string;
  mermaidSvg?: string;
  mermaidWidth?: number;
  mermaidError?: string;
  editable: boolean;
  editingSource: boolean;
  initialInlineEditing?: boolean;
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

/** Soft container tints for Group (subgraph) frames. */
const GROUP_COLOR_PRESETS: readonly ColorPreset[] = [
  { id: "default", label: "Default color" },
  { id: "amber", label: "Amber", fill: "#fffaf5", stroke: "#d48a4c", color: "#1f2328" },
  { id: "green", label: "Green", fill: "#f0fdf4", stroke: "#4ea86d", color: "#1f2328" },
  { id: "blue", label: "Blue", fill: "#eef4f9", stroke: "#4e79a7", color: "#1f2328" },
  { id: "rose", label: "Rose", fill: "#fef2f2", stroke: "#dc2626", color: "#1f2328" },
  { id: "purple", label: "Purple", fill: "#f5f3ff", stroke: "#7c3aed", color: "#1f2328" },
  { id: "slate", label: "Slate", fill: "#f8fafc", stroke: "#64748b", color: "#1f2328" },
];

const EDGE_COLOR_PRESETS: readonly { id: string; label: string; stroke?: string }[] = [
  { id: "default", label: "Default color" },
  { id: "blue", label: "Blue", stroke: "#2563eb" },
  { id: "green", label: "Green", stroke: "#16a34a" },
  { id: "amber", label: "Amber", stroke: "#d97706" },
  { id: "rose", label: "Rose", stroke: "#e11d48" },
  { id: "purple", label: "Purple", stroke: "#9333ea" },
];

const TEXT_COLOR_PRESETS: readonly { id: string; label: string; color?: string }[] = [
  { id: "default", label: "Default color" },
  { id: "slate", label: "Slate", color: "#0f172a" },
  { id: "blue", label: "Blue", color: "#1d4ed8" },
  { id: "green", label: "Green", color: "#15803d" },
  { id: "amber", label: "Amber", color: "#b45309" },
  { id: "rose", label: "Rose", color: "#be123c" },
  { id: "purple", label: "Purple", color: "#7e22ce" },
];

const FONT_FAMILIES: readonly { id: string; label: string; value?: string }[] = [
  { id: "default", label: "Default" },
  { id: "sans", label: "Sans", value: "sans-serif" },
  { id: "serif", label: "Serif", value: "serif" },
  { id: "mono", label: "Mono", value: "monospace" },
];

const FONT_SIZES: readonly { id: string; value?: string }[] = [
  { id: "default" },
  { id: "11px", value: "11px" },
  { id: "13px", value: "13px" },
  { id: "15px", value: "15px" },
  { id: "18px", value: "18px" },
  { id: "22px", value: "22px" },
];

const TEXT_ALIGNMENTS: readonly { id: FlowchartTextAlign; label: string }[] = [
  { id: "left", label: "Align left" },
  { id: "center", label: "Align center" },
  { id: "right", label: "Align right" },
];

const LAYOUT_ENGINES: readonly { id: FlowchartLayoutEngine; label: string }[] = [
  { id: "elk", label: "Auto" },
  { id: "dagre", label: "Dagre" },
  { id: "grid", label: "Grid" },
];

const CURVE_STYLES: readonly { id: FlowchartCurveStyle; label: string }[] = [
  { id: "basis", label: "Curved" },
  { id: "linear", label: "Straight" },
  { id: "step", label: "Elbow" },
  { id: "rounded", label: "Rounded" },
];

const GRID_H_ALIGNS: readonly { id: GridHorizontalAlign; label: string }[] = [
  { id: "left", label: "Left" },
  { id: "center", label: "Center" },
  { id: "right", label: "Right" },
];

const GRID_V_ALIGNS: readonly { id: GridVerticalAlign; label: string }[] = [
  { id: "top", label: "Top" },
  { id: "center", label: "Middle" },
  { id: "bottom", label: "Bottom" },
];

function CurveStyleGlyph({ curve }: { curve: FlowchartCurveStyle | undefined }) {
  if (curve === "linear") {
    return (
      <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
        <path d="M 1.5 10 L 14.5 2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (curve === "step" || curve === "stepBefore" || curve === "stepAfter") {
    return (
      <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
        <path
          d="M 1.5 10 H 8 V 2 H 14.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="miter"
        />
      </svg>
    );
  }
  if (curve === "rounded") {
    return (
      <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
        <path
          d="M 1.5 10 H 6 Q 8 10 8 8 V 4 Q 8 2 10 2 H 14.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      <path
        d="M 1.5 10 C 6 10, 10 2, 14.5 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function RouteGlyph({ route }: { route: EdgeRouteStyle }) {
  switch (route) {
    case "straight":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <line x1="2" y1="12" x2="11" y2="3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <polyline points="7,3 11,3 11,7" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "curved":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M 2 12 Q 11 11 11 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <polyline
            points="8.5,5.5 11,3 13,5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case "elbow":
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path
            d="M 2 11 H 7 V 3 H 11.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <polyline
            points="9.5,1.2 12,3 9.5,4.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M 2 10 C 6 10 8 4 12 4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <polyline
            points="9.5,2.2 12,4 9.5,5.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

function LineStyleGlyph({ style }: { style: FlowchartEdgeLineStyle }) {
  if (style === "dashed") {
    return (
      <svg width="16" height="10" viewBox="0 0 16 10" aria-hidden="true">
        <line x1="1" y1="5" x2="15" y2="5" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 2" />
      </svg>
    );
  }
  if (style === "thick") {
    return (
      <svg width="16" height="10" viewBox="0 0 16 10" aria-hidden="true">
        <line x1="1" y1="5" x2="15" y2="5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      </svg>
    );
  }
  if (style === "invisible") {
    return (
      <svg width="16" height="10" viewBox="0 0 16 10" aria-hidden="true">
        <line
          x1="1"
          y1="5"
          x2="15"
          y2="5"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeDasharray="1.5 2.5"
          opacity="0.45"
        />
      </svg>
    );
  }
  return (
    <svg width="16" height="10" viewBox="0 0 16 10" aria-hidden="true">
      <line x1="1" y1="5" x2="15" y2="5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function ArrowheadGlyph({ arrowhead }: { arrowhead: FlowchartEdgeArrowhead }) {
  switch (arrowhead) {
    case "bidirectional":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="3" y1="6" x2="13" y2="6" stroke="currentColor" strokeWidth="1.4" />
          <polyline
            points="5.5,3.5 2.5,6 5.5,8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <polyline
            points="10.5,3.5 13.5,6 10.5,8.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case "open":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="2" y1="6" x2="14" y2="6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "circle":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="2" y1="6" x2="10" y2="6" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="12.5" cy="6" r="2.2" fill="currentColor" />
        </svg>
      );
    case "cross":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="2" y1="6" x2="10" y2="6" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M 10.5 3.5 L 14.5 8.5 M 14.5 3.5 L 10.5 8.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="2" y1="6" x2="12" y2="6" stroke="currentColor" strokeWidth="1.4" />
          <polygon points="10,3 14.5,6 10,9" fill="currentColor" />
        </svg>
      );
  }
}

function ShapesRailGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="1.5" width="7.5" height="7.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="10.8" cy="10.8" r="3.7" fill="var(--bg-elev)" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  );
}

/** Lucidchart-style distance (SVG px) outside a node border where N/E/S/W connector dots sit. */
const PORT_DOT_OFFSET = 10;
/** Slightly further outward offset when a selected node displays the 8 Lucidchart resize squares on its border. */
const SELECTED_PORT_DOT_OFFSET = 12;

const CORNER_RESIZE_HANDLES: readonly ResizeHandle[] = ["nw", "ne", "se", "sw"];

function isResizeHandle(value: string | null): value is ResizeHandle {
  return (
    value === "nw" ||
    value === "n" ||
    value === "ne" ||
    value === "e" ||
    value === "se" ||
    value === "s" ||
    value === "sw" ||
    value === "w"
  );
}

function resizeHandlePoint(box: SvgRect, handle: ResizeHandle): SvgPoint {
  switch (handle) {
    case "nw":
      return { x: box.x, y: box.y };
    case "n":
      return { x: box.cx, y: box.y };
    case "ne":
      return { x: box.x + box.width, y: box.y };
    case "e":
      return { x: box.x + box.width, y: box.cy };
    case "se":
      return { x: box.x + box.width, y: box.y + box.height };
    case "s":
      return { x: box.cx, y: box.y + box.height };
    case "sw":
      return { x: box.x, y: box.y + box.height };
    case "w":
      return { x: box.x, y: box.cy };
  }
}

function visibleResizeHandlesForBox(box: SvgRect): ResizeHandle[] {
  const handles: ResizeHandle[] = [...CORNER_RESIZE_HANDLES];
  if (box.width >= 40) handles.push("n", "s");
  if (box.height >= 34) handles.push("e", "w");
  return handles;
}

function buildResizedLayout(
  initialLayout: ReturnType<typeof parseMermaidLayout>,
  nodeId: string,
  startBox: SvgRect,
  size: [number, number],
  center: [number, number],
): ReturnType<typeof parseMermaidLayout> {
  const nextLayout: ReturnType<typeof parseMermaidLayout> = {
    nodes: { ...initialLayout.nodes },
    ...(initialLayout.pos ? { pos: { ...initialLayout.pos } } : {}),
    size: { ...(initialLayout.size ?? {}), [nodeId]: size },
    ...(initialLayout.clusters ? { clusters: { ...initialLayout.clusters } } : {}),
    ...(initialLayout.edges ? { edges: { ...initialLayout.edges } } : {}),
  };
  const dcx = center[0] - startBox.cx;
  const dcy = center[1] - startBox.cy;
  if (nextLayout.pos?.[nodeId]) {
    nextLayout.pos[nodeId] = center;
  } else if (Math.abs(dcx) > 0.25 || Math.abs(dcy) > 0.25) {
    const prev = initialLayout.nodes[nodeId] ?? [0, 0];
    nextLayout.nodes[nodeId] = [Math.round(prev[0] + dcx), Math.round(prev[1] + dcy)];
  }
  return nextLayout;
}

function buildResizedSubgraphLayout(
  initialLayout: ReturnType<typeof parseMermaidLayout>,
  subgraphId: string,
  rect: [number, number, number, number],
): ReturnType<typeof parseMermaidLayout> {
  return {
    nodes: { ...initialLayout.nodes },
    ...(initialLayout.pos ? { pos: { ...initialLayout.pos } } : {}),
    ...(initialLayout.size ? { size: { ...initialLayout.size } } : {}),
    clusters: { ...(initialLayout.clusters ?? {}), [subgraphId]: rect },
    ...(initialLayout.edges ? { edges: { ...initialLayout.edges } } : {}),
  };
}

function collectSubgraphMemberIds(model: FlowchartModel | null, subgraphId: string): string[] {
  if (!model) return [];
  const targetSgs = new Set<string>([subgraphId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const sg of model.subgraphs) {
      if (sg.parentId && targetSgs.has(sg.parentId) && !targetSgs.has(sg.id)) {
        targetSgs.add(sg.id);
        grew = true;
      }
    }
  }
  return model.nodes.filter((n) => n.subgraphId && targetSgs.has(n.subgraphId)).map((n) => n.id);
}

function buildMovedSubgraphLayout(
  initialLayout: ReturnType<typeof parseMermaidLayout>,
  subgraphId: string,
  startBox: SvgRect,
  memberNodeIds: readonly string[],
  internalEdgeIndices: readonly number[],
  dx: number,
  dy: number,
): ReturnType<typeof parseMermaidLayout> {
  const nextNodes = { ...initialLayout.nodes };
  const nextPos = initialLayout.pos ? { ...initialLayout.pos } : undefined;
  for (const id of memberNodeIds) {
    if (nextPos?.[id]) {
      const prev = initialLayout.pos![id]!;
      nextPos[id] = [Math.round(prev[0] + dx), Math.round(prev[1] + dy)];
    } else {
      const prev = initialLayout.nodes[id] ?? [0, 0];
      nextNodes[id] = [Math.round(prev[0] + dx), Math.round(prev[1] + dy)];
    }
  }
  const nextEdges = initialLayout.edges ? { ...initialLayout.edges } : undefined;
  if (nextEdges) {
    for (const idx of internalEdgeIndices) {
      const norm = normalizeEdgeLayout(initialLayout.edges?.[String(idx)]);
      if (norm?.bend) {
        nextEdges[String(idx)] = {
          ...norm,
          bend: [Math.round(norm.bend[0] + dx), Math.round(norm.bend[1] + dy)],
        };
      }
    }
  }
  return {
    nodes: nextNodes,
    ...(nextPos ? { pos: nextPos } : {}),
    ...(initialLayout.size ? { size: { ...initialLayout.size } } : {}),
    clusters: {
      ...(initialLayout.clusters ?? {}),
      [subgraphId]: [
        Math.round(startBox.x + dx),
        Math.round(startBox.y + dy),
        Math.round(startBox.width),
        Math.round(startBox.height),
      ],
    },
    ...(nextEdges ? { edges: nextEdges } : {}),
  };
}

function outerPortPoint(box: SvgRect, side: EdgePortSide, offset = PORT_DOT_OFFSET): SvgPoint {
  switch (side) {
    case "n":
      return { x: box.cx, y: box.y - offset };
    case "e":
      return { x: box.x + box.width + offset, y: box.cy };
    case "s":
      return { x: box.cx, y: box.y + box.height + offset };
    case "w":
      return { x: box.x - offset, y: box.cy };
  }
}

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

const SHAPE_GROUPS: readonly { label: string; shapes: readonly FlowchartNodeShape[] }[] = [
  { label: "Standard", shapes: BASIC_FLOWCHART_SHAPES },
  { label: "Flowchart", shapes: EXTENDED_FLOWCHART_SHAPES },
  { label: "System", shapes: SYSTEM_FLOWCHART_SHAPES },
  { label: "Symbols", shapes: SYMBOL_FLOWCHART_SHAPES },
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
  doc: "Document",
  docs: "Multi-document",
  "lin-doc": "Lined document",
  "tag-doc": "Tagged document",
  "st-rect": "Multi-process",
  "lin-rect": "Lined process",
  "div-rect": "Divided process",
  "tag-rect": "Tagged process",
  "sl-rect": "Manual input",
  "h-cyl": "Horizontal cylinder",
  "win-pane": "Internal storage",
  flag: "Paper tape",
  "lean-l": "Parallelogram left",
  "trap-t": "Manual operation",
  "trap-b": "Trapezoid bottom",
  delay: "Delay",
  "bow-rect": "Stored data",
  tri: "Extract",
  "flip-tri": "Merge",
  "cross-circ": "Summing junction",
  "curv-trap": "Display",
  "notch-rect": "Card",
  "notch-pent": "Loop limit",
  hourglass: "Hourglass",
  fork: "Fork / Join",
  odd: "Asymmetric flag",
  brace: "Comment brace",
  "brace-r": "Comment right",
  braces: "Comment braces",
  cloud: "Cloud",
  person: "Person",
  folder: "Folder",
  browser: "Browser",
  console: "Terminal",
  bolt: "Lightning bolt",
  bucket: "Bucket",
  datastore: "Data store",
  "lin-cyl": "Disk storage",
  "sm-circ": "Start circle",
  "fr-circ": "Stop circle",
  "dbl-circ": "Double circle",
  "f-circ": "Junction",
  bang: "Bang",
  text: "Text block",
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
    case "doc":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M2 1.5 H14 V9.2 Q11 11.5 8 9.5 Q5 7.5 2 9.5 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "docs":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M4 1.5 H14.5 V7.5" fill="none" stroke="currentColor" strokeWidth="1.15" />
          <path
            d="M1.5 3.2 H12.5 V9.5 Q9.8 11.5 7 9.8 Q4.2 8 1.5 9.8 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
          />
        </svg>
      );
    case "sl-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="1.5,4 14.5,1.5 14.5,10.5 1.5,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "h-cyl":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <ellipse cx="12.5" cy="6" rx="2" ry="4.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path
            d="M12.5 1.5 H3.8 C2.2 1.5 1.5 3.5 1.5 6 C1.5 8.5 2.2 10.5 3.8 10.5 H12.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
          />
        </svg>
      );
    case "win-pane":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <line x1="4.5" y1="1.5" x2="4.5" y2="10.5" stroke="currentColor" strokeWidth="1.15" />
          <line x1="1.5" y1="4.2" x2="14.5" y2="4.2" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      );
    case "flag":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M1.5 3 Q5 1 8 3 Q11 5 14.5 3 V9 Q11 11 8 9 Q5 7 1.5 9 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
          />
        </svg>
      );
    case "trap-t":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="1.5,1.5 14.5,1.5 12,10.5 4,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "delay":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M2 1.5 H9.5 A4.5 4.5 0 0 1 9.5 10.5 H2 Z" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "bow-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M4 1.5 H14 C12 4 12 8 14 10.5 H4 C1.5 8 1.5 4 4 1.5 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "tri":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="8,1.5 14.5,10.5 1.5,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "flip-tri":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="1.5,1.5 14.5,1.5 8,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "cross-circ":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M4.8 2.8 L11.2 9.2 M11.2 2.8 L4.8 9.2" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      );
    case "curv-trap":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M4.5 1.5 H11.5 C14.5 1.5 14.5 10.5 11.5 10.5 H4.5 L1.5 6 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "notch-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="5,1.5 14.5,1.5 14.5,10.5 1.5,10.5 1.5,5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "brace":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M6 1.5 C4.2 1.5 4.2 3.2 4.2 4.5 C4.2 5.4 3.4 6 2.5 6 C3.4 6 4.2 6.6 4.2 7.5 C4.2 8.8 4.2 10.5 6 10.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <line x1="7.5" y1="4.5" x2="13.5" y2="4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="7.5" y1="7.5" x2="12" y2="7.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case "cloud":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M4.5 10 H12 A2.4 2.4 0 0 0 12.4 5.3 A3.3 3.3 0 0 0 6 4.2 A2.7 2.7 0 0 0 4.5 10 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "person":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="3.5" r="2.1" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path
            d="M3.5 10.8 C3.5 8 5.5 6.8 8 6.8 C10.5 6.8 12.5 8 12.5 10.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case "folder":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M1.5 2.5 H6 L7.5 4 H14.5 V10.5 H1.5 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "browser":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <line x1="1.5" y1="4.2" x2="14.5" y2="4.2" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      );
    case "console":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <polyline
            points="4,4.5 6.2,6.2 4,7.9"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line x1="7.5" y1="7.9" x2="11" y2="7.9" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </svg>
      );
    case "bolt":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="9.2,1 3.8,6.5 7.8,6.5 6.8,11 12.2,5.5 8.2,5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "lin-doc":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M2 1.5 H14 V9.2 Q11 11.5 8 9.5 Q5 7.5 2 9.5 Z" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <line x1="4.5" y1="1.5" x2="4.5" y2="9.1" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      );
    case "tag-doc":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M2 1.5 H14 V9.2 Q11 11.5 8 9.5 Q5 7.5 2 9.5 Z" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M10.5 1.5 L14 5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      );
    case "st-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M4 1.5 H14.5 V8" fill="none" stroke="currentColor" strokeWidth="1.15" />
          <rect x="1.5" y="3.5" width="11" height="7" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      );
    case "lin-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <line x1="4.5" y1="1.5" x2="4.5" y2="10.5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      );
    case "div-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <line x1="1.5" y1="4.2" x2="14.5" y2="4.2" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      );
    case "tag-rect":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <path d="M10.5 10.5 L14.5 6.8" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      );
    case "lean-l":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="1,1.5 12.5,1.5 15,10.5 3.5,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "trap-b":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon points="4,1.5 12,1.5 14.5,10.5 1.5,10.5" fill="none" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
    case "notch-pent":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="4.5,1.5 11.5,1.5 14.5,4.5 14.5,10.5 1.5,10.5 1.5,4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "hourglass":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="3,1.5 13,1.5 8,6 13,10.5 3,10.5 8,6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "fork":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="1.5" y="4.5" width="13" height="3" rx="0.8" fill="currentColor" />
        </svg>
      );
    case "odd":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="1.5,1.5 14.5,1.5 14.5,10.5 1.5,10.5 4.5,6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "brace-r":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M10 1.5 C11.8 1.5 11.8 3.2 11.8 4.5 C11.8 5.4 12.6 6 13.5 6 C12.6 6 11.8 6.6 11.8 7.5 C11.8 8.8 11.8 10.5 10 10.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <line x1="2.5" y1="4.5" x2="8.5" y2="4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          <line x1="4" y1="7.5" x2="8.5" y2="7.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case "braces":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path
            d="M5 1.5 C3.5 1.5 3.5 3.2 3.5 4.5 C3.5 5.4 2.7 6 2 6 C2.7 6 3.5 6.6 3.5 7.5 C3.5 8.8 3.5 10.5 5 10.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <path
            d="M11 1.5 C12.5 1.5 12.5 3.2 12.5 4.5 C12.5 5.4 13.3 6 14 6 C13.3 6 12.5 6.6 12.5 7.5 C12.5 8.8 12.5 10.5 11 10.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <line x1="6" y1="6" x2="10" y2="6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case "bucket":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <ellipse cx="8" cy="2.6" rx="5.5" ry="1.6" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path
            d="M2.5 2.6 L4.2 10.2 C4.5 10.8 6 11.2 8 11.2 C10 11.2 11.5 10.8 11.8 10.2 L13.5 2.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
          />
        </svg>
      );
    case "datastore":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <line x1="1.5" y1="2.2" x2="14.5" y2="2.2" stroke="currentColor" strokeWidth="1.4" />
          <line x1="1.5" y1="9.8" x2="14.5" y2="9.8" stroke="currentColor" strokeWidth="1.4" />
        </svg>
      );
    case "lin-cyl":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <ellipse cx="8" cy="2.8" rx="6" ry="1.8" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path d="M2 2.8v6.2c0 1 2.7 1.8 6 1.8s6-.8 6-1.8V2.8" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path d="M2 5.2c0 1 2.7 1.8 6 1.8s6-.8 6-1.8" fill="none" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      );
    case "sm-circ":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="3.2" fill="currentColor" />
        </svg>
      );
    case "fr-circ":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="8" cy="6" r="2.5" fill="currentColor" />
        </svg>
      );
    case "dbl-circ":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="5" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="8" cy="6" r="3.1" fill="none" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      );
    case "f-circ":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <circle cx="8" cy="6" r="4.5" fill="currentColor" />
        </svg>
      );
    case "bang":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <polygon
            points="8,1 9.8,3.6 13.5,2.5 11.8,5.8 14.5,8.2 10.6,8.4 9.2,11.2 7.2,8.6 3.2,9.8 4.8,6.6 1.8,4.2 5.8,3.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "text":
      return (
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <path d="M4 2.2 H12 M8 2.2 V10.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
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
  | { kind: "subgraph"; subgraphId: string; xPct: number; yPct: number }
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
      kind: "resizeNode";
      nodeId: string;
      handle: ResizeHandle;
      startSvg: SvgPoint;
      startBox: SvgRect;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      baseGeometry: SvgDiagramGeometry;
      moved: boolean;
      lastSize: [number, number];
      lastCenter: [number, number];
      lastBox: SvgRect;
    }
  | {
      kind: "resizeSubgraph";
      subgraphId: string;
      handle: ResizeHandle;
      startSvg: SvgPoint;
      startBox: SvgRect;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      baseGeometry: SvgDiagramGeometry;
      moved: boolean;
      lastRect: [number, number, number, number];
      lastBox: SvgRect;
    }
  | {
      kind: "moveSubgraph";
      subgraphId: string;
      memberNodeIds: string[];
      internalEdgeIndices: number[];
      startSvg: SvgPoint;
      startBox: SvgRect;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      baseGeometry: SvgDiagramGeometry;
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

function snapGuidesEqual(a: readonly SnapGuide[], b: readonly SnapGuide[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.axis !== y.axis || x.pos !== y.pos || x.from !== y.from || x.to !== y.to) return false;
  }
  return true;
}

function sizeMatchesEqual(a: readonly SizeMatchGuide[], b: readonly SizeMatchGuide[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.axis !== y.axis ||
      x.value !== y.value ||
      x.targetBox.x !== y.targetBox.x ||
      x.targetBox.y !== y.targetBox.y ||
      x.targetBox.width !== y.targetBox.width ||
      x.targetBox.height !== y.targetBox.height ||
      x.matchBox.x !== y.matchBox.x ||
      x.matchBox.y !== y.matchBox.y
    ) {
      return false;
    }
  }
  return true;
}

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
      const outerPt = outerPortPoint(node.box, side);
      const dist = Math.min(
        Math.hypot(pt.x - portPt.x, pt.y - portPt.y),
        Math.hypot(pt.x - outerPt.x, pt.y - outerPt.y),
      );
      // Prefer explicit border port when close to a N/E/S/W border or outside connector dot.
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
    ...(layout.size ? { size: layout.size } : {}),
    ...(layout.clusters ? { clusters: layout.clusters } : {}),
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
  initialInlineEditing = false,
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

  const [inlineEditing, setInlineEditing] = useState(() => editable && initialInlineEditing);
  const [expanded, setExpanded] = useState(false);
  const [showExpandedSource, setShowExpandedSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<SvgPoint>({ x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const [snapTarget, setSnapTarget] = useState<MagneticSnapTarget | null>(null);

  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIndex, setSelectedEdgeIndex] = useState<number | null>(null);
  const [selectedSubgraphId, setSelectedSubgraphId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredSubgraphId, setHoveredSubgraphId] = useState<string | null>(null);
  const [hoveredPort, setHoveredPort] = useState<{ nodeId: string; side: EdgePortSide } | null>(null);
  const [hoveredSubgraphDrop, setHoveredSubgraphDrop] = useState<string | null>(null);
  const [inlineLabel, setInlineLabel] = useState<InlineLabelTarget | null>(null);
  const [inlineLabelDraft, setInlineLabelDraft] = useState("");
  const [inlineSelectionFlags, setInlineSelectionFlags] = useState<RichLabelFlags>({
    b: false,
    i: false,
    u: false,
    s: false,
  });
  const [shapePrompt, setShapePrompt] = useState<ShapePromptState | null>(null);
  const [activeInspectorMenu, setActiveInspectorMenu] = useState<
    | "shape"
    | "fill"
    | "border"
    | "text"
    | "gridAlign"
    | "edgeRoute"
    | "edgeCurve"
    | "edgeColor"
    | "edgeStyle"
    | "edgeArrow"
    | "groupFill"
    | "groupBorder"
    | "groupText"
    | "groupGridAlign"
    | null
  >(null);
  const [inspectorMenuPlacement, setInspectorMenuPlacement] = useState<"down" | "up">("down");
  const [activeRailFlyout, setActiveRailFlyout] = useState<"shapes" | "line" | null>(null);
  const [defaultEdgeRoute, setDefaultEdgeRoute] = useState<"elbow" | "curved" | "straight">("elbow");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [sizeMatchGuides, setSizeMatchGuides] = useState<SizeMatchGuide[]>([]);
  const [resizePreview, setResizePreview] = useState<{
    kind: "node" | "subgraph";
    id: string;
    box: SvgRect;
    size: [number, number];
  } | null>(null);
  const [activeDragKind, setActiveDragKind] = useState<
    "moveNodes" | "moveSubgraph" | "bendEdge" | "resizeNode" | "resizeSubgraph" | null
  >(null);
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
  const richInputRef = useRef<HTMLDivElement>(null);
  const lastRichSelRef = useRef<PlainTextSelection | null>(null);
  const inlineLabelActiveRef = useRef<{ target: InlineLabelTarget; draft: string } | null>(null);
  const justCommittedInlineLabelRef = useRef(false);
  const pendingOutsideExitRef = useRef(false);
  const commitInlineLabelRef = useRef<() => void>(() => {});
  const clipboardRef = useRef<CopiedFlowchartClipboard | null>(null);
  const [hasCopiedNodes, setHasCopiedNodes] = useState(false);
  const expandedCloseFocusRef = useRef<HTMLDivElement>(null);
  const expandedDialogRef = useRef<HTMLDivElement>(null);

  // Keep SVG markup object reference stable so React never remounts `<svg>` across debounce/error states.
  const mermaidMarkup = useMemo(() => (mermaidSvg ? { __html: mermaidSvg } : undefined), [mermaidSvg]);
  const isVisualActive = editable && (inlineEditing || expanded);

  const focusCanvasRoot = useCallback(() => {
    const target = expanded ? expandedDialogRef.current : expandedCloseFocusRef.current;
    if (!target) return;
    // Blur any surrounding ProseMirror contentEditable and clear its text caret so keystrokes never leak into Markdown outside.
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== target && !target.contains(active) && active.isContentEditable) {
      active.blur();
    }
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const anchor = sel.anchorNode;
      if (anchor && !target.contains(anchor)) {
        sel.removeAllRanges();
      }
    }
    target.focus({ preventScroll: true });
  }, [expanded]);

  useEffect(() => {
    if (!isVisualActive) return;
    focusCanvasRoot();
  }, [expanded, focusCanvasRoot, inlineEditing, isVisualActive]);

  // Claim canvas shortcuts (⌘G Group, ⇧⌘G Ungroup, ⌘D Duplicate) while focus is inside the visual editor
  // so global IDE keybindings like `find.next` (⌘G) don't swallow them before `handleKeyDown` runs.
  useEffect(() => {
    if (!isVisualActive || kind.mode !== "flowchart") return;
    return registerKeyClaim((event) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return false;
      const root = expanded ? expandedDialogRef.current : expandedCloseFocusRef.current;
      if (!root?.contains(target)) return false;
      if (!(event.metaKey || event.ctrlKey)) return false;
      const key = event.key.toLowerCase();
      return key === "g" || key === "d";
    });
  }, [expanded, isVisualActive, kind.mode]);

  const getActiveSvg = useCallback((): SVGSVGElement | null => {
    const host = expanded ? expandedSvgHostRef.current : inlineSvgHostRef.current;
    return host?.querySelector<SVGSVGElement>("svg") ?? null;
  }, [expanded]);

  useLayoutEffect(() => {
    if (kind.mode !== "flowchart" || !mermaidSvg) return;
    // Apply layout synchronously before paint so layout-only updates (drag drop, bend, nudge, Reset to Auto)
    // mutate the already-mounted SVG in place with real getBBox() measurements and zero 1-frame blink.
    const svgNow = getActiveSvg();
    if (svgNow) {
      applyMermaidLayoutToSvg(svgNow, source);
    }
    const syncGeometry = () => {
      if (dragRef.current) return;
      const svg = getActiveSvg();
      if (svg) {
        applyMermaidLayoutToSvg(svg, source);
      }
      if (isVisualActive) {
        setGeometry(svg ? extractSvgGeometry(svg, source) : null);
      }
    };
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) syncGeometry();
    });
    const raf = requestAnimationFrame(() => {
      if (!cancelled) syncGeometry();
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

  const activeSelectedSubgraphId = useMemo(() => {
    if (!flowchart || !selectedSubgraphId) return null;
    return flowchart.subgraphs.some((sg) => sg.id === selectedSubgraphId) ? selectedSubgraphId : null;
  }, [flowchart, selectedSubgraphId]);

  const syncRichSelectionState = useCallback(() => {
    const richEl = richInputRef.current;
    if (!richEl || (inlineLabel?.kind !== "node" && inlineLabel?.kind !== "subgraph")) return;
    const sel = getPlainTextSelection(richEl);
    if (!sel) return;
    lastRichSelRef.current = sel;
    const draft = inlineLabelActiveRef.current?.draft ?? serializeRichLabelDom(richEl);
    setInlineSelectionFlags(inspectRichLabelSelection(draft, sel.start, sel.end));
  }, [inlineLabel]);

  useEffect(() => {
    if (!inlineLabel) {
      lastRichSelRef.current = null;
      return;
    }
    if (inlineLabel.kind === "node" || inlineLabel.kind === "subgraph") {
      const richEl = richInputRef.current;
      if (!richEl) return;
      richEl.innerHTML = sanitizeMermaidInlineHtml(inlineLabel.initial);
      richEl.focus({ preventScroll: true });
      const total = parseMermaidRichRuns(inlineLabel.initial).length;
      if (inlineLabel.selectAll === false) {
        setPlainTextSelection(richEl, total, total);
        lastRichSelRef.current = { start: total, end: total, total };
      } else {
        setPlainTextSelection(richEl, 0, total);
        lastRichSelRef.current = { start: 0, end: total, total };
      }
      setInlineSelectionFlags(
        inspectRichLabelSelection(inlineLabel.initial, inlineLabel.selectAll === false ? total : 0, total),
      );
      return;
    }
    const input = inlineInputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    if (inlineLabel.selectAll === false) {
      const len = input.value.length;
      input.setSelectionRange(len, len);
    } else {
      input.select();
    }
  }, [inlineLabel]);

  // Auto-size edge label textareas to their content height so wrapped lines never clip.
  useLayoutEffect(() => {
    if (!inlineLabel || inlineLabel.kind !== "edge") return;
    const input = inlineInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    if (input.scrollHeight > 0) {
      input.style.height = `${input.scrollHeight}px`;
    }
  }, [inlineLabel, inlineLabelDraft, geometry]);

  useEffect(() => {
    if (inlineLabel?.kind !== "node" && inlineLabel?.kind !== "subgraph") return;
    const onSelectionChange = () => syncRichSelectionState();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [inlineLabel, syncRichSelectionState]);

  // Hide the underlying SVG label text while editing in-place and match the live SVG font scale/color directly on the rich editor element.
  useLayoutEffect(() => {
    if (!inlineLabel) return;
    const host = expanded ? expandedSvgHostRef.current : inlineSvgHostRef.current;
    const svg = host?.querySelector<SVGSVGElement>("svg");
    const rect = svg?.getBoundingClientRect();
    const scale =
      rect && rect.width > 0 && geometry && geometry.viewBox.width > 0 ? rect.width / geometry.viewBox.width : 1;

    const hiddenEls: Array<{ el: SVGElement; prev: string }> = [];
    const hideEl = (el: SVGElement | null | undefined) => {
      if (!el) return;
      hiddenEls.push({ el, prev: el.style.visibility });
      el.style.visibility = "hidden";
    };

    if (inlineLabel.kind === "node") {
      const ng = geometry?.nodes.find((n) => n.id === inlineLabel.id);
      const editingNode = flowchart?.nodes.find((n) => n.id === inlineLabel.id);
      const labelG = ng?.element.querySelector<SVGGElement>("g.label");
      const richEl = richInputRef.current;
      if (richEl) {
        const baseFontPx = Number.parseFloat(editingNode?.style?.fontSize ?? "") || 16;
        richEl.style.fontSize = `${Math.max(9, Number((baseFontPx * scale).toFixed(2)))}px`;
        if (!editingNode?.style?.color) {
          const textSample = ng?.element.querySelector<HTMLElement>("foreignObject .nodeLabel, foreignObject p");
          const computed = textSample ? getComputedStyle(textSample).color : "";
          if (computed) richEl.style.color = computed;
        }
      }
      hideEl(labelG);
    } else if (inlineLabel.kind === "edge" && svg) {
      const eg = geometry?.edges.find((e) => e.index === inlineLabel.index);
      const dataId = eg?.element.getAttribute("data-id");
      if (dataId) {
        for (const el of svg.querySelectorAll<SVGGElement>("g.edgeLabel")) {
          if (el.querySelector(`[data-id="${CSS.escape(dataId)}"]`)) {
            hideEl(el);
          }
        }
      }
    } else if (inlineLabel.kind === "subgraph") {
      const sgg = geometry?.subgraphs.find((s) => s.id === inlineLabel.id);
      const editingSg = flowchart?.subgraphs.find((s) => s.id === inlineLabel.id);
      const labelG = sgg?.element.querySelector<SVGGElement>("g.cluster-label");
      const richEl = richInputRef.current;
      if (richEl) {
        const textSample = labelG?.querySelector<HTMLElement>(
          "foreignObject .nodeLabel, foreignObject p, foreignObject span",
        );
        const baseFontPx =
          Number.parseFloat(editingSg?.style?.fontSize ?? "") ||
          (textSample ? Number.parseFloat(getComputedStyle(textSample).fontSize) : NaN) ||
          14;
        richEl.style.fontSize = `${Math.max(10, Number((baseFontPx * scale).toFixed(2)))}px`;
        if (!editingSg?.style?.color) {
          const computedColor = textSample ? getComputedStyle(textSample).color : "";
          if (computedColor) richEl.style.color = computedColor;
        }
      }
      hideEl(labelG);
    }

    return () => {
      for (const { el, prev } of hiddenEls) {
        el.style.visibility = prev;
      }
    };
  }, [expanded, flowchart, geometry, inlineLabel, mermaidSvg]);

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

  const latestSourceRef = useRef(source);
  useLayoutEffect(() => {
    latestSourceRef.current = source;
  }, [source]);

  const commitSource = useCallback(
    (next: string) => {
      if (next !== latestSourceRef.current) {
        latestSourceRef.current = next;
        onChangeSource(next);
      }
    },
    [onChangeSource],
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
      const total = parseMermaidRichRuns(initial).length;
      setInlineSelectionFlags(inspectRichLabelSelection(initial, opts?.selectAll === false ? total : 0, total));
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
    (
      subgraphId: string,
      opts?: { point?: SvgPoint; seedDraft?: string; selectAll?: boolean; sourceOverride?: string },
    ) => {
      const model = opts?.sourceOverride ? parseFlowchart(opts.sourceOverride) : flowchart;
      const sg = model?.subgraphs.find((s) => s.id === subgraphId);
      const sgg = geometry?.subgraphs.find((s) => s.id === subgraphId);
      const anchorPt = opts?.point ?? (sgg ? { x: sgg.box.cx, y: sgg.box.y + 12 } : null);
      const xPct =
        anchorPt && geometry && geometry.viewBox.width > 0
          ? clampPct(((anchorPt.x - geometry.viewBox.x) / geometry.viewBox.width) * 100)
          : 50;
      const yPct =
        anchorPt && geometry && geometry.viewBox.height > 0
          ? clampPct(((anchorPt.y - geometry.viewBox.y) / geometry.viewBox.height) * 100)
          : 20;
      const initial = opts?.seedDraft ?? mermaidLabelToEditableText(sg?.title ?? subgraphId);
      const nextTarget: InlineLabelTarget = {
        kind: "subgraph",
        id: subgraphId,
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

  const cancelInlineLabel = useCallback(() => {
    inlineLabelActiveRef.current = null;
    setInlineLabel(null);
    setInlineSelectionFlags({ b: false, i: false, u: false, s: false });
    if (!pendingOutsideExitRef.current) focusCanvasRoot();
  }, [focusCanvasRoot]);

  const commitInlineLabel = useCallback(() => {
    const active = inlineLabelActiveRef.current;
    if (!active) return;
    inlineLabelActiveRef.current = null;
    const { target, draft } = active;
    const cur = latestSourceRef.current;
    if (target.kind === "node") {
      commitSource(renameFlowchartNode(cur, target.id, draft));
    } else if (target.kind === "edge") {
      commitSource(renameFlowchartEdge(cur, target.index, draft));
    } else {
      commitSource(renameFlowchartSubgraph(cur, target.id, draft));
    }
    setInlineLabel(null);
    setInlineSelectionFlags({ b: false, i: false, u: false, s: false });
    if (!pendingOutsideExitRef.current) focusCanvasRoot();
  }, [commitSource, focusCanvasRoot]);

  useEffect(() => {
    commitInlineLabelRef.current = commitInlineLabel;
  }, [commitInlineLabel]);

  // Notion/Typora/Obsidian north-star UX: clicking anywhere outside the diagram block commits any open inline label
  // immediately and exits inline edit mode AFTER the outside click lands (avoiding height-collapse layout shifts
  // between pointerdown and click when clicking controls or paragraphs below the diagram).
  useEffect(() => {
    if (!inlineEditing || expanded) {
      pendingOutsideExitRef.current = false;
      return;
    }
    let fallbackRaf = 0;

    const isInsideBlock = (target: Node | null): boolean => {
      const rootEl = expandedCloseFocusRef.current;
      if (!target || !rootEl) return true;
      const blockEl = rootEl.closest("[data-md-code-lang]") ?? rootEl;
      return blockEl.contains(target);
    };

    const exitInlineEditing = () => {
      pendingOutsideExitRef.current = false;
      if (fallbackRaf) {
        cancelAnimationFrame(fallbackRaf);
        fallbackRaf = 0;
      }
      commitInlineLabelRef.current();
      setActiveInspectorMenu(null);
      setShapePrompt(null);
      setContextMenu(null);
      setHoveredPort(null);
      setHoveredNodeId(null);
      setHoveredSubgraphId(null);
      setConnectPreview(null);
      setSnapTarget(null);
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      setSelectedSubgraphId(null);
      setInlineEditing(false);
    };

    const onDocumentPointerDown = (ev: PointerEvent) => {
      if (isInsideBlock(ev.target as Node | null)) {
        pendingOutsideExitRef.current = false;
        return;
      }
      // Save any open inline label right away (without collapsing the toolbar before click finishes).
      commitInlineLabelRef.current();
      setActiveInspectorMenu(null);
      setShapePrompt(null);
      setContextMenu(null);
      pendingOutsideExitRef.current = true;
    };

    const onDocumentClick = () => {
      if (!pendingOutsideExitRef.current) return;
      exitInlineEditing();
    };

    const onDocumentPointerUp = () => {
      if (!pendingOutsideExitRef.current) return;
      // Fallback for outside drags (e.g. selecting text in Markdown) where no `click` fires after `pointerup`.
      if (fallbackRaf) cancelAnimationFrame(fallbackRaf);
      fallbackRaf = requestAnimationFrame(() => {
        fallbackRaf = 0;
        if (pendingOutsideExitRef.current) exitInlineEditing();
      });
    };

    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    document.addEventListener("click", onDocumentClick, false);
    document.addEventListener("pointerup", onDocumentPointerUp, true);
    return () => {
      if (fallbackRaf) cancelAnimationFrame(fallbackRaf);
      document.removeEventListener("pointerdown", onDocumentPointerDown, true);
      document.removeEventListener("click", onDocumentClick, false);
      document.removeEventListener("pointerup", onDocumentPointerUp, true);
    };
  }, [expanded, inlineEditing]);

  const handleContainerPointerDownCapture = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (activeInspectorMenu && !target?.closest("[data-mermaid-inspector-popover]")) {
        setActiveInspectorMenu(null);
      }
      if (activeRailFlyout && !target?.closest("[data-mermaid-rail-flyout]")) {
        setActiveRailFlyout(null);
      }
      if (contextMenu && !target?.closest("[data-mermaid-context-menu]")) {
        setContextMenu(null);
      }
      if (shapePrompt && !target?.closest("[data-mermaid-shape-prompt]")) {
        setShapePrompt(null);
      }
      if (
        inlineLabelActiveRef.current &&
        !target?.closest("[data-mermaid-inline-label], [data-mermaid-text-toolbar]")
      ) {
        commitInlineLabel();
        justCommittedInlineLabelRef.current = Boolean(target?.closest("[data-mermaid-overlay]"));
      }
      // On macOS WebKit, clicking buttons or SVG elements does not move DOM focus off ProseMirror; keep focus inside the canvas.
      if (
        isVisualActive &&
        !target?.closest("input, textarea, select, [data-mermaid-inline-label], [data-mermaid-text-toolbar]")
      ) {
        focusCanvasRoot();
      }
    },
    [
      activeInspectorMenu,
      activeRailFlyout,
      commitInlineLabel,
      contextMenu,
      focusCanvasRoot,
      isVisualActive,
      shapePrompt,
    ],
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
              route: defaultEdgeRoute,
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
    [commitSource, defaultEdgeRoute, geometry, openInlineLabelForNode, source],
  );

  const handleResetNodeSize = useCallback(
    (nodeId: string) => {
      const layout = parseMermaidLayout(source);
      if (!layout.size?.[nodeId]) return;
      const nextSize = { ...layout.size };
      delete nextSize[nodeId];
      const nextSource = writeMermaidLayout(source, {
        ...layout,
        ...(Object.keys(nextSize).length > 0 ? { size: nextSize } : { size: undefined }),
      });
      const svg = getActiveSvg();
      if (svg) {
        applyMermaidLayoutToSvg(svg, nextSource);
        setGeometry(extractSvgGeometry(svg, nextSource));
      }
      commitSource(nextSource);
    },
    [commitSource, getActiveSvg, source],
  );

  const handleResetSubgraphSize = useCallback(
    (subgraphId: string) => {
      const layout = parseMermaidLayout(source);
      if (!layout.clusters?.[subgraphId]) return;
      const nextClusters = { ...layout.clusters };
      delete nextClusters[subgraphId];
      const nextSource = writeMermaidLayout(source, {
        ...layout,
        ...(Object.keys(nextClusters).length > 0 ? { clusters: nextClusters } : { clusters: undefined }),
      });
      const svg = getActiveSvg();
      if (svg) {
        applyMermaidLayoutToSvg(svg, nextSource);
        setGeometry(extractSvgGeometry(svg, nextSource));
      }
      commitSource(nextSource);
    },
    [commitSource, getActiveSvg, source],
  );

  const handleNudgeSelectedNodes = useCallback(
    (dx: number, dy: number) => {
      if (kind.mode !== "flowchart" || activeSelectedNodeIds.length === 0) return;
      const layout = parseMermaidLayout(source);
      const nextLayout: ReturnType<typeof parseMermaidLayout> = {
        nodes: { ...layout.nodes },
        ...(layout.pos ? { pos: { ...layout.pos } } : {}),
        ...(layout.size ? { size: { ...layout.size } } : {}),
        ...(layout.clusters ? { clusters: { ...layout.clusters } } : {}),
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
    (shape: FlowchartNodeShape = "rect", opts?: { atPoint?: SvgPoint; autoEdit?: boolean; textBox?: boolean }) => {
      const { source: next, nodeId } = addFlowchartNode(source, {
        shape,
        ...(opts?.textBox ? { label: tx("Text"), style: { fill: "none", stroke: "none" } } : {}),
      });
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
      if (opts?.autoEdit || opts?.textBox) {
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
      } else if (activeSelectedSubgraphId) {
        const memberCount = collectSubgraphMemberIds(flowchart, activeSelectedSubgraphId).length;
        const deleted = deleteFlowchartSubgraph(source, activeSelectedSubgraphId);
        const remainingCount = (geometry?.nodes.length ?? 0) - memberCount;
        commitSource(remainingCount > 0 ? pinCurrentNodePositions(deleted, geometry) : deleted);
        setSelectedSubgraphId(null);
      }
    } else if (kind.mode === "structured" && selectedItemId) {
      commitSource(deleteStructuredItem(source, selectedItemId));
      setSelectedItemId(null);
      setEditingItem(false);
    }
  }, [
    activeSelectedEdgeIndex,
    activeSelectedNodeIds,
    activeSelectedSubgraphId,
    commitSource,
    flowchart,
    geometry,
    kind.mode,
    selectedItemId,
    source,
  ]);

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

  const handleAddGroup = useCallback(
    (opts?: { atPoint?: SvgPoint; autoEdit?: boolean }) => {
      if (kind.mode !== "flowchart" || !flowchart) return;
      const {
        source: created,
        subgraphId,
        newNodeId,
      } = createFlowchartSubgraph(source, {
        title: tx("Group"),
        newNodeLabel: tx("New node"),
      });
      if (!subgraphId) return;
      let nextSource = created;
      let titlePoint = opts?.atPoint;
      if (newNodeId && opts?.atPoint && geometry) {
        nextSource = pinCurrentNodePositions(created, geometry, {
          [newNodeId]: [opts.atPoint.x, opts.atPoint.y + 18],
        });
        titlePoint = { x: opts.atPoint.x, y: opts.atPoint.y - 24 };
      } else if (newNodeId && hasMermaidLayout(source) && geometry && geometry.nodes.length > 0) {
        const refNode = geometry.nodes.reduce((best, n) =>
          n.box.x + n.box.width > best.box.x + best.box.width ? n : best,
        );
        const preview = computeQuickAddPreview(refNode, "e", geometry.nodes);
        nextSource = pinCurrentNodePositions(created, geometry, {
          [newNodeId]: [preview.box.cx, preview.box.cy],
        });
        titlePoint = { x: preview.box.cx, y: preview.box.y - 20 };
      }
      commitSource(nextSource);
      setSelectedSubgraphId(subgraphId);
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      if (opts?.autoEdit !== false) {
        openInlineLabelForSubgraph(subgraphId, {
          ...(titlePoint ? { point: titlePoint } : {}),
          sourceOverride: nextSource,
          selectAll: true,
        });
      }
    },
    [commitSource, flowchart, geometry, kind.mode, openInlineLabelForSubgraph, source],
  );

  const handleGroupSelection = useCallback(
    (opts?: { autoEdit?: boolean }) => {
      if (kind.mode !== "flowchart" || !flowchart) return;
      if (activeSelectedNodeIds.length === 0) {
        handleAddGroup({ autoEdit: opts?.autoEdit ?? true });
        return;
      }
      const { source: wrapped, subgraphId } = createFlowchartSubgraph(source, {
        nodeIds: activeSelectedNodeIds,
        title: tx("Group"),
      });
      if (!subgraphId) return;
      const nextSource = hasMermaidLayout(source) && geometry ? pinCurrentNodePositions(wrapped, geometry) : wrapped;
      commitSource(nextSource);
      setSelectedSubgraphId(subgraphId);
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      if (opts?.autoEdit) {
        const memberBoxes = geometry?.nodes.filter((n) => activeSelectedNodeIds.includes(n.id)).map((n) => n.box) ?? [];
        const point =
          memberBoxes.length > 0
            ? {
                x: (Math.min(...memberBoxes.map((b) => b.x)) + Math.max(...memberBoxes.map((b) => b.x + b.width))) / 2,
                y: Math.min(...memberBoxes.map((b) => b.y)) - 16,
              }
            : undefined;
        openInlineLabelForSubgraph(subgraphId, {
          ...(point ? { point } : {}),
          sourceOverride: nextSource,
          selectAll: true,
        });
      }
    },
    [
      activeSelectedNodeIds,
      commitSource,
      flowchart,
      geometry,
      handleAddGroup,
      kind.mode,
      openInlineLabelForSubgraph,
      source,
    ],
  );

  const handleUngroupSubgraph = useCallback(
    (subgraphId: string) => {
      if (kind.mode !== "flowchart") return;
      const ungrouped = ungroupFlowchartSubgraph(source, subgraphId);
      const nextSource =
        hasMermaidLayout(source) && geometry ? pinCurrentNodePositions(ungrouped, geometry) : ungrouped;
      commitSource(nextSource);
      setSelectedSubgraphId((prev) => (prev === subgraphId ? null : prev));
    },
    [commitSource, geometry, kind.mode, source],
  );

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
        if (lower === "g" && isVisualActive && kind.mode === "flowchart" && flowchart) {
          if (e.shiftKey) {
            const targetSg =
              activeSelectedSubgraphId ??
              (activeSelectedNodeIds.length > 0
                ? (flowchart.nodes.find((n) => n.id === activeSelectedNodeIds[0])?.subgraphId ?? null)
                : null);
            if (targetSg) {
              e.preventDefault();
              e.stopPropagation();
              handleUngroupSubgraph(targetSg);
              return;
            }
          } else if (activeSelectedNodeIds.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            handleGroupSelection({ autoEdit: true });
            return;
          }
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
        if (activeInspectorMenu) {
          setActiveInspectorMenu(null);
        } else if (activeRailFlyout) {
          setActiveRailFlyout(null);
        } else if (contextMenu) {
          setContextMenu(null);
        } else if (inlineLabel) {
          cancelInlineLabel();
        } else if (selectedNodeIds.length > 0 || selectedEdgeIndex !== null || selectedSubgraphId !== null) {
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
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
        e.preventDefault();
        e.stopPropagation();
        if (
          selectedNodeIds.length > 0 ||
          selectedEdgeIndex !== null ||
          activeSelectedSubgraphId !== null ||
          selectedItemId
        ) {
          handleDeleteSelection();
        }
        return;
      }

      // Lucidchart Type-to-Edit: typing a printable character while 1 node, 1 edge, or 1 group is selected edits its label immediately;
      // otherwise absorb printable keys so typing in diagram edit mode never leaks into the surrounding Markdown editor.
      if (isVisualActive && !inlineLabel && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
        if (kind.mode === "flowchart" && e.key !== " ") {
          if (activeSelectedNodeIds.length === 1) {
            openInlineLabelForNode(activeSelectedNodeIds[0]!, { seedDraft: e.key, selectAll: false });
            return;
          }
          if (activeSelectedEdgeIndex !== null) {
            openInlineLabelForEdge(activeSelectedEdgeIndex, { seedDraft: e.key, selectAll: false });
            return;
          }
          if (activeSelectedSubgraphId) {
            openInlineLabelForSubgraph(activeSelectedSubgraphId, { seedDraft: e.key, selectAll: false });
          }
        }
      }
    },
    [
      activeInspectorMenu,
      activeRailFlyout,
      activeSelectedEdgeIndex,
      activeSelectedNodeIds,
      activeSelectedSubgraphId,
      cancelInlineLabel,
      contextMenu,
      expanded,
      flowchart,
      handleCopySelection,
      handleDeleteSelection,
      handleDuplicateSelection,
      handleGroupSelection,
      handleNudgeSelectedNodes,
      handlePasteNodes,
      handleUngroupSubgraph,
      inlineEditing,
      inlineLabel,
      isVisualActive,
      kind.mode,
      onRedo,
      onUndo,
      openInlineLabelForEdge,
      openInlineLabelForNode,
      openInlineLabelForSubgraph,
      selectedEdgeIndex,
      selectedItemId,
      selectedNodeIds.length,
      selectedSubgraphId,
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
        const sgId = target.getAttribute("data-hit-subgraph");
        if (nodeId) {
          setSelectedNodeIds([nodeId]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
        } else if (edgeAttr !== null && !Number.isNaN(Number.parseInt(edgeAttr, 10))) {
          setSelectedEdgeIndex(Number.parseInt(edgeAttr, 10));
          setSelectedNodeIds([]);
          setSelectedSubgraphId(null);
        } else if (sgId) {
          setSelectedSubgraphId(sgId);
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
        } else {
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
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

      // 0a. Lucidchart 8-handle node resize (capture on handle target itself so outward drags past SVG edge work AND dblclick still targets the handle)
      const resizeNodeId = target.getAttribute("data-resize-node");
      const resizeHandleAttr = target.getAttribute("data-resize-handle");
      if (resizeNodeId && isResizeHandle(resizeHandleAttr)) {
        const nodeGeom = geometry.nodes.find((n) => n.id === resizeNodeId);
        if (nodeGeom) {
          e.preventDefault();
          e.stopPropagation();
          target.setPointerCapture?.(e.pointerId);
          setSelectedNodeIds([resizeNodeId]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
          dragRef.current = {
            kind: "resizeNode",
            nodeId: resizeNodeId,
            handle: resizeHandleAttr,
            startSvg: pt,
            startBox: nodeGeom.box,
            initialLayout: parseMermaidLayout(source),
            baseGeometry: geometry,
            moved: false,
            lastSize: [Math.round(nodeGeom.box.width), Math.round(nodeGeom.box.height)],
            lastCenter: [Math.round(nodeGeom.box.cx), Math.round(nodeGeom.box.cy)],
            lastBox: nodeGeom.box,
          };
          return;
        }
      }

      // 0b. Lucidchart 8-handle subgraph outer-box resize (capture on handle target so drags outside SVG viewBox work seamlessly)
      const resizeSubgraphId = target.getAttribute("data-resize-subgraph");
      if (resizeSubgraphId && isResizeHandle(resizeHandleAttr)) {
        const sgGeom = geometry.subgraphs.find((sg) => sg.id === resizeSubgraphId);
        if (sgGeom) {
          e.preventDefault();
          e.stopPropagation();
          target.setPointerCapture?.(e.pointerId);
          setSelectedSubgraphId(resizeSubgraphId);
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
          dragRef.current = {
            kind: "resizeSubgraph",
            subgraphId: resizeSubgraphId,
            handle: resizeHandleAttr,
            startSvg: pt,
            startBox: sgGeom.box,
            initialLayout: parseMermaidLayout(source),
            baseGeometry: geometry,
            moved: false,
            lastRect: [
              Math.round(sgGeom.box.x),
              Math.round(sgGeom.box.y),
              Math.round(sgGeom.box.width),
              Math.round(sgGeom.box.height),
            ],
            lastBox: sgGeom.box,
          };
          return;
        }
      }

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

      // 3. Edge bend / elbow track handle drag (defer pointer capture until >= 3px movement so dblclick edits edge label)
      const bendAttr = target.getAttribute("data-bend-edge");
      if (bendAttr !== null) {
        const edgeIndex = Number.parseInt(bendAttr, 10);
        const edgeGeom = geometry.edges.find((ed) => ed.index === edgeIndex);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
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
        setSelectedSubgraphId(null);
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
          setSelectedSubgraphId(null);
          return;
        }
      }

      // 6. Group border / header click or drag -> select group (8 resize handles) and drag header/border to move group + members together
      const hitSubgraphId = target.getAttribute("data-hit-subgraph");
      if (hitSubgraphId) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedSubgraphId(hitSubgraphId);
        setSelectedNodeIds([]);
        setSelectedEdgeIndex(null);
        const sgGeom = geometry.subgraphs.find((sg) => sg.id === hitSubgraphId);
        if (sgGeom) {
          const memberNodeIds = collectSubgraphMemberIds(flowchart, hitSubgraphId);
          const memberSet = new Set(memberNodeIds);
          const internalEdgeIndices = (flowchart?.edges ?? [])
            .filter((ed) => memberSet.has(ed.from) && memberSet.has(ed.to))
            .map((ed) => ed.index);
          dragRef.current = {
            kind: "moveSubgraph",
            subgraphId: hitSubgraphId,
            memberNodeIds,
            internalEdgeIndices,
            startSvg: pt,
            startBox: sgGeom.box,
            initialLayout: parseMermaidLayout(source),
            baseGeometry: geometry,
            moved: false,
            lastDx: 0,
            lastDy: 0,
          };
        }
        return;
      }

      // 7. Empty background -> clear selection & start marquee selection
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      setSelectedSubgraphId(null);
      dragRef.current = { kind: "marquee", startSvg: pt, currentSvg: pt, captured: false };
    },
    [
      flowchart,
      geometry,
      getActiveSvg,
      isVisualActive,
      kind.mode,
      pan.x,
      pan.y,
      panMode,
      selectedNodeIds,
      source,
      spacePanning,
    ],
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

      const activeViewBox =
        drag.kind === "moveNodes" ||
        drag.kind === "moveSubgraph" ||
        drag.kind === "resizeNode" ||
        drag.kind === "resizeSubgraph"
          ? drag.baseGeometry.viewBox
          : geometry.viewBox;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, activeViewBox);

      if (drag.kind === "moveSubgraph") {
        const rawDx = pt.x - drag.startSvg.x;
        const rawDy = pt.y - drag.startSvg.y;
        if (!drag.moved && Math.hypot(rawDx, rawDy) < 3) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setActiveDragKind("moveSubgraph");
        }
        drag.moved = true;
        // Snap the dragged group box against sibling groups along left/right/center/top/bottom edges.
        const siblings = drag.baseGeometry.subgraphs.filter((sg) => sg.id !== drag.subgraphId);
        let snapDx = rawDx;
        let snapDy = rawDy;
        const guides: SnapGuide[] = [];
        const candX1 = drag.startBox.x + rawDx;
        const candX2 = candX1 + drag.startBox.width;
        const candCx = candX1 + drag.startBox.width / 2;
        const candY1 = drag.startBox.y + rawDy;
        const candY2 = candY1 + drag.startBox.height;
        const candCy = candY1 + drag.startBox.height / 2;
        let bestDistX = 7;
        let bestGuideX: SnapGuide | null = null;
        let bestDistY = 7;
        let bestGuideY: SnapGuide | null = null;
        for (const other of siblings) {
          for (const [cx, ox] of [
            [candX1, other.box.x],
            [candX2, other.box.x + other.box.width],
            [candCx, other.box.cx],
          ] as const) {
            const dist = Math.abs(ox - cx);
            if (dist < bestDistX) {
              bestDistX = dist;
              snapDx = rawDx + (ox - cx);
              bestGuideX = {
                axis: "x",
                pos: ox,
                from: Math.min(candY1, other.box.y) - 14,
                to: Math.max(candY2, other.box.y + other.box.height) + 14,
              };
            }
          }
          for (const [cy, oy] of [
            [candY1, other.box.y],
            [candY2, other.box.y + other.box.height],
            [candCy, other.box.cy],
          ] as const) {
            const dist = Math.abs(oy - cy);
            if (dist < bestDistY) {
              bestDistY = dist;
              snapDy = rawDy + (oy - cy);
              bestGuideY = {
                axis: "y",
                pos: oy,
                from: Math.min(candX1, other.box.x) - 14,
                to: Math.max(candX2, other.box.x + other.box.width) + 14,
              };
            }
          }
        }
        if (bestGuideX) guides.push(bestGuideX);
        if (bestGuideY) guides.push(bestGuideY);
        drag.lastDx = Math.round(snapDx);
        drag.lastDy = Math.round(snapDy);
        setSnapGuides((prev) => (snapGuidesEqual(prev, guides) ? prev : guides));

        if (svg) {
          const previewLayout = buildMovedSubgraphLayout(
            drag.initialLayout,
            drag.subgraphId,
            drag.startBox,
            drag.memberNodeIds,
            drag.internalEdgeIndices,
            drag.lastDx,
            drag.lastDy,
          );
          applyMermaidLayoutToSvg(svg, source, previewLayout, { preserveViewBox: true });
        }
        const overlay = overlaySvgRef.current;
        if (overlay) {
          const tr = `translate(${drag.lastDx}, ${drag.lastDy})`;
          const sgG = overlay.querySelector<SVGGElement>(`[data-overlay-subgraph="${CSS.escape(drag.subgraphId)}"]`);
          if (sgG) sgG.setAttribute("transform", tr);
          for (const nid of drag.memberNodeIds) {
            const g = overlay.querySelector<SVGGElement>(`[data-overlay-node="${CSS.escape(nid)}"]`);
            if (g) g.setAttribute("transform", tr);
          }
        }
        return;
      }

      if (drag.kind === "resizeSubgraph") {
        const rawDx = pt.x - drag.startSvg.x;
        const rawDy = pt.y - drag.startSvg.y;
        if (!drag.moved && Math.hypot(rawDx, rawDy) < 2) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setActiveDragKind("resizeSubgraph");
        }
        drag.moved = true;
        const res = computeSubgraphResize(
          drag.subgraphId,
          drag.handle,
          drag.startBox,
          rawDx,
          rawDy,
          drag.baseGeometry,
          {
            lockAspect: e.shiftKey,
            fromCenter: e.altKey,
          },
        );
        drag.lastRect = res.rect;
        drag.lastBox = res.box;
        setSnapGuides((prev) => (snapGuidesEqual(prev, res.guides) ? prev : res.guides));
        setSizeMatchGuides((prev) => (sizeMatchesEqual(prev, res.sizeMatches) ? prev : res.sizeMatches));
        setResizePreview({ kind: "subgraph", id: drag.subgraphId, box: res.box, size: res.size });
        if (svg) {
          const previewLayout = buildResizedSubgraphLayout(drag.initialLayout, drag.subgraphId, res.rect);
          applyMermaidLayoutToSvg(svg, source, previewLayout, { preserveViewBox: true });
        }
        return;
      }

      if (drag.kind === "resizeNode") {
        const rawDx = pt.x - drag.startSvg.x;
        const rawDy = pt.y - drag.startSvg.y;
        if (!drag.moved && Math.hypot(rawDx, rawDy) < 2) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setActiveDragKind("resizeNode");
        }
        drag.moved = true;
        const res = computeNodeResize(drag.nodeId, drag.handle, drag.startBox, rawDx, rawDy, drag.baseGeometry, {
          lockAspect: e.shiftKey,
          fromCenter: e.altKey,
        });
        drag.lastSize = res.size;
        drag.lastCenter = res.center;
        drag.lastBox = res.box;
        setSnapGuides((prev) => (snapGuidesEqual(prev, res.guides) ? prev : res.guides));
        setSizeMatchGuides((prev) => (sizeMatchesEqual(prev, res.sizeMatches) ? prev : res.sizeMatches));
        setResizePreview({ kind: "node", id: drag.nodeId, box: res.box, size: res.size });
        if (svg) {
          const previewLayout = buildResizedLayout(
            drag.initialLayout,
            drag.nodeId,
            drag.startBox,
            res.size,
            res.center,
          );
          applyMermaidLayoutToSvg(svg, source, previewLayout, { preserveViewBox: true });
        }
        return;
      }

      if (drag.kind === "moveNodes") {
        const rawDx = pt.x - drag.startSvg.x;
        const rawDy = pt.y - drag.startSvg.y;
        if (!drag.moved && Math.hypot(rawDx, rawDy) < 3) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setActiveDragKind("moveNodes");
        }
        drag.moved = true;

        const snapped = computeSnapGuides(new Set(drag.nodeIds), rawDx, rawDy, drag.baseGeometry, 6);
        drag.lastDx = Math.round(snapped.dx);
        drag.lastDy = Math.round(snapped.dy);
        setSnapGuides((prev) => (snapGuidesEqual(prev, snapped.guides) ? prev : snapped.guides));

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

        // Live 60fps DOM preview without re-running Mermaid or mutating viewBox mid-drag (prevents coordinate-space oscillation).
        if (svg) {
          const previewLayout: ReturnType<typeof parseMermaidLayout> = {
            nodes: { ...drag.initialLayout.nodes },
            ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
            ...(drag.initialLayout.size ? { size: { ...drag.initialLayout.size } } : {}),
            ...(drag.initialLayout.clusters ? { clusters: { ...drag.initialLayout.clusters } } : {}),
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
          applyMermaidLayoutToSvg(svg, source, previewLayout, { preserveViewBox: true });
        }

        // Move the overlay selection boxes in exact lockstep via direct DOM transform (zero per-frame React re-render).
        const overlay = overlaySvgRef.current;
        if (overlay) {
          const tr = `translate(${drag.lastDx}, ${drag.lastDy})`;
          for (const id of drag.nodeIds) {
            const g = overlay.querySelector<SVGGElement>(`[data-overlay-node="${CSS.escape(id)}"]`);
            if (g) g.setAttribute("transform", tr);
          }
        }

        // Highlight subgraph container when dragging a single node over a different subgraph.
        if (drag.nodeIds.length === 1) {
          const draggedNode = flowchart?.nodes.find((n) => n.id === drag.nodeIds[0]);
          const hitSg = drag.baseGeometry.subgraphs.find((sg) => pointInBox(pt, sg.box));
          const nextSg = hitSg && hitSg.id !== draggedNode?.subgraphId ? hitSg.id : null;
          setHoveredSubgraphDrop((prev) => (prev === nextSg ? prev : nextSg));
        } else {
          setHoveredSubgraphDrop((prev) => (prev === null ? prev : null));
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
        if (!drag.moved && Math.hypot(lockedPt.x - drag.currentSvg.x, lockedPt.y - drag.currentSvg.y) < 3) return;
        if (!drag.moved) {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setActiveDragKind("bendEdge");
        }
        drag.currentSvg = lockedPt;
        drag.moved = true;
        if (svg) {
          const prevEdge = normalizeEdgeLayout(drag.initialLayout.edges?.[String(drag.edgeIndex)]);
          const previewLayout: ReturnType<typeof parseMermaidLayout> = {
            nodes: { ...drag.initialLayout.nodes },
            ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
            ...(drag.initialLayout.size ? { size: { ...drag.initialLayout.size } } : {}),
            ...(drag.initialLayout.clusters ? { clusters: { ...drag.initialLayout.clusters } } : {}),
            edges: {
              ...(drag.initialLayout.edges ?? {}),
              [String(drag.edgeIndex)]: {
                ...prevEdge,
                route: prevEdge?.route === "elbow" ? ("elbow" as const) : ("curved" as const),
                bend: [Math.round(lockedPt.x), Math.round(lockedPt.y)] as [number, number],
              },
            },
          };
          applyMermaidLayoutToSvg(svg, source, previewLayout, { preserveViewBox: true });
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
      setActiveDragKind(null);
      setSnapGuides((prev) => (prev.length === 0 ? prev : []));
      setSizeMatchGuides((prev) => (prev.length === 0 ? prev : []));
      setResizePreview(null);
      setConnectPreview(null);
      setSnapTarget(null);
      setDuplicateGhosts([]);
      setMarqueeRect(null);
      setHoveredSubgraphDrop(null);
      // Clear any direct DOM drag transforms applied to overlay node or group boxes.
      if (overlaySvgRef.current) {
        for (const g of overlaySvgRef.current.querySelectorAll<SVGGElement>(
          "[data-overlay-node][transform], [data-overlay-subgraph][transform]",
        )) {
          g.removeAttribute("transform");
        }
      }
      if (!drag || !geometry) return;

      const activeViewBox =
        drag.kind === "moveNodes" ||
        drag.kind === "moveSubgraph" ||
        drag.kind === "resizeNode" ||
        drag.kind === "resizeSubgraph"
          ? drag.baseGeometry.viewBox
          : geometry.viewBox;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, activeViewBox);

      if (drag.kind === "moveSubgraph" && drag.moved) {
        const nextLayout = buildMovedSubgraphLayout(
          drag.initialLayout,
          drag.subgraphId,
          drag.startBox,
          drag.memberNodeIds,
          drag.internalEdgeIndices,
          drag.lastDx,
          drag.lastDy,
        );
        const nextSource = writeMermaidLayout(source, nextLayout);
        const svg = getActiveSvg();
        if (svg) {
          applyMermaidLayoutToSvg(svg, nextSource);
          setGeometry(extractSvgGeometry(svg, nextSource));
        }
        commitSource(nextSource);
        return;
      }

      if (drag.kind === "resizeSubgraph" && drag.moved) {
        const nextLayout = buildResizedSubgraphLayout(drag.initialLayout, drag.subgraphId, drag.lastRect);
        const nextSource = writeMermaidLayout(source, nextLayout);
        const svg = getActiveSvg();
        if (svg) {
          applyMermaidLayoutToSvg(svg, nextSource);
          setGeometry(extractSvgGeometry(svg, nextSource));
        }
        commitSource(nextSource);
        return;
      }

      if (drag.kind === "resizeNode" && drag.moved) {
        const nextLayout = buildResizedLayout(
          drag.initialLayout,
          drag.nodeId,
          drag.startBox,
          drag.lastSize,
          drag.lastCenter,
        );
        const nextSource = writeMermaidLayout(source, nextLayout);
        const svg = getActiveSvg();
        if (svg) {
          applyMermaidLayoutToSvg(svg, nextSource);
          setGeometry(extractSvgGeometry(svg, nextSource));
        }
        commitSource(nextSource);
        return;
      }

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

        // Check if a single node was dropped into another group or dragged completely outside its current group.
        if (drag.nodeIds.length === 1) {
          const nodeId = drag.nodeIds[0]!;
          const draggedNode = flowchart?.nodes.find((n) => n.id === nodeId);
          const origGeom = drag.baseGeometry.nodes.find((n) => n.id === nodeId);
          const droppedCenter: SvgPoint = origGeom
            ? { x: origGeom.box.cx + drag.lastDx, y: origGeom.box.cy + drag.lastDy }
            : pt;
          const hitSg = drag.baseGeometry.subgraphs.find((sg) => pointInBox(droppedCenter, sg.box));
          const targetSgId = hitSg?.id ?? null;
          if (draggedNode && targetSgId !== draggedNode.subgraphId) {
            const moved = moveNodeToSubgraph(source, nodeId, targetSgId);
            if (moved !== source) {
              const pinned = pinCurrentNodePositions(moved, drag.baseGeometry, {
                [nodeId]: [droppedCenter.x, droppedCenter.y],
              });
              commitSource(pinned);
              return;
            }
          }
        }
        const nextLayout: ReturnType<typeof parseMermaidLayout> = {
          nodes: { ...drag.initialLayout.nodes },
          ...(drag.initialLayout.pos ? { pos: { ...drag.initialLayout.pos } } : {}),
          ...(drag.initialLayout.size ? { size: { ...drag.initialLayout.size } } : {}),
          ...(drag.initialLayout.clusters ? { clusters: { ...drag.initialLayout.clusters } } : {}),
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
        const nextSource = writeMermaidLayout(source, nextLayout);
        const svg = getActiveSvg();
        if (svg) {
          applyMermaidLayoutToSvg(svg, nextSource);
          setGeometry(extractSvgGeometry(svg, nextSource));
        }
        commitSource(nextSource);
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
            // Lucidchart default line route (Elbow/Curved/Straight); Smart Line (interior drop) omits toPort, border-dot drop locks toPort.
            const edgeEntry = {
              route: defaultEdgeRoute,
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
          ...(drag.initialLayout.size ? { size: { ...drag.initialLayout.size } } : {}),
          ...(drag.initialLayout.clusters ? { clusters: { ...drag.initialLayout.clusters } } : {}),
          edges: {
            ...(drag.initialLayout.edges ?? {}),
            [String(drag.edgeIndex)]: {
              ...prevEdge,
              route: prevEdge?.route === "elbow" ? ("elbow" as const) : ("curved" as const),
              bend: [Math.round(drag.currentSvg.x), Math.round(drag.currentSvg.y)] as [number, number],
            },
          },
        };
        const nextSource = writeMermaidLayout(source, nextLayout);
        const svg = getActiveSvg();
        if (svg) {
          applyMermaidLayoutToSvg(svg, nextSource);
          setGeometry(extractSvgGeometry(svg, nextSource));
        }
        commitSource(nextSource);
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
    [commitSource, defaultEdgeRoute, flowchart, geometry, getActiveSvg, source, spawnConnectedNodeAt],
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

      const nodeId = target.getAttribute("data-hit-node") ?? target.getAttribute("data-resize-node");
      if (nodeId) {
        e.preventDefault();
        e.stopPropagation();
        if (!selectedNodeIds.includes(nodeId)) {
          setSelectedNodeIds([nodeId]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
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
          setSelectedSubgraphId(null);
          setContextMenu({ kind: "edge", edgeIndex, xPct, yPct });
          return;
        }
      }

      const sgId = target.getAttribute("data-hit-subgraph") ?? target.getAttribute("data-resize-subgraph");
      if (sgId) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedSubgraphId(sgId);
        setSelectedNodeIds([]);
        setSelectedEdgeIndex(null);
        setContextMenu({ kind: "subgraph", subgraphId: sgId, xPct, yPct });
        return;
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
      const resizeNodeId = target.getAttribute("data-resize-node");
      if (resizeNodeId) {
        e.preventDefault();
        e.stopPropagation();
        handleResetNodeSize(resizeNodeId);
        return;
      }
      const resizeSubgraphId = target.getAttribute("data-resize-subgraph");
      if (resizeSubgraphId) {
        e.preventDefault();
        e.stopPropagation();
        handleResetSubgraphSize(resizeSubgraphId);
        return;
      }
      const nodeId = target.getAttribute("data-hit-node");
      if (nodeId) {
        e.preventDefault();
        e.stopPropagation();
        openInlineLabelForNode(nodeId);
        return;
      }
      const edgeAttr = target.getAttribute("data-hit-edge") ?? target.getAttribute("data-bend-edge");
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
      // Ignore double-clicks on ports or edge endpoints so they don't accidentally spawn a node.
      if (target.hasAttribute("data-port-node") || target.hasAttribute("data-endpoint-edge")) {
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
      handleResetNodeSize,
      handleResetSubgraphSize,
      isVisualActive,
      kind.mode,
      openInlineLabelForEdge,
      openInlineLabelForNode,
      openInlineLabelForSubgraph,
    ],
  );

  // Palette HTML5 drag-and-drop onto expanded canvas -> drops at exact cursor coordinate & focuses label
  const handlePaletteDragStart = (item: FlowchartNodeShape | "text" | "group") => (e: ReactDragEvent) => {
    e.dataTransfer.setData("application/x-openidea-mermaid-shape", item);
    e.dataTransfer.effectAllowed = "copy";
  };

  const handleCanvasDrop = (e: ReactDragEvent) => {
    const raw = e.dataTransfer.getData("application/x-openidea-mermaid-shape");
    if (!raw) return;
    const isText = raw === "text";
    const isGroup = raw === "group";
    if (!isText && !isGroup && !FLOWCHART_SHAPES.includes(raw as FlowchartNodeShape)) return;
    e.preventDefault();
    const overlayEl = overlaySvgRef.current;
    const dropPt =
      overlayEl && geometry ? clientToSvgPoint(overlayEl, e.clientX, e.clientY, geometry.viewBox) : undefined;
    if (isGroup) {
      handleAddGroup({ ...(dropPt ? { atPoint: dropPt } : {}), autoEdit: true });
    } else if (isText) {
      handleAddNode("rect", { ...(dropPt ? { atPoint: dropPt } : {}), autoEdit: true, textBox: true });
    } else {
      handleAddNode(raw as FlowchartNodeShape, { ...(dropPt ? { atPoint: dropPt } : {}), autoEdit: true });
    }
  };

  // Selected node / edge / group metadata for contextual inspector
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
  const selectedSubgraph = useMemo(
    () =>
      activeSelectedSubgraphId && flowchart
        ? (flowchart.subgraphs.find((sg) => sg.id === activeSelectedSubgraphId) ?? null)
        : null,
    [activeSelectedSubgraphId, flowchart],
  );

  const applyStyleToNodes = (nodeIds: readonly string[], patch: Partial<FlowchartNodeStyle> | null) => {
    let next = latestSourceRef.current;
    for (const id of nodeIds) {
      next = setFlowchartNodeStyle(next, id, patch);
    }
    commitSource(next);
  };

  const applyStyleToSelectedNodes = (patch: Partial<FlowchartNodeStyle> | null) => {
    applyStyleToNodes(activeSelectedNodeIds, patch);
  };

  const applyShapeToSelectedNodes = (shape: FlowchartNodeShape) => {
    let next = latestSourceRef.current;
    for (const id of activeSelectedNodeIds) {
      next = setFlowchartNodeShape(next, id, shape);
    }
    commitSource(next);
  };

  type TextStyleTarget = { kind: "nodes"; ids: readonly string[] } | { kind: "subgraph"; id: string };

  const applyStyleToTarget = (target: TextStyleTarget, patch: Partial<FlowchartNodeStyle> | null) => {
    if (target.kind === "subgraph") {
      commitSource(setFlowchartSubgraphStyle(latestSourceRef.current, target.id, patch));
      return;
    }
    applyStyleToNodes(target.ids, patch);
  };

  const applyTextFormatAction = (
    target: TextStyleTarget,
    targetStyle: FlowchartNodeStyle | undefined,
    tag: RichLabelTag,
  ) => {
    // When editing a node or group title in-place, apply live WYSIWYG formatting directly inside the rich editor (zero raw HTML tags shown).
    const richEl = richInputRef.current;
    const isRichInline =
      (target.kind === "nodes" && inlineLabel?.kind === "node") ||
      (target.kind === "subgraph" && inlineLabel?.kind === "subgraph" && inlineLabel.id === target.id);
    if (isRichInline && richEl) {
      const currentDraft = inlineLabelActiveRef.current?.draft ?? serializeRichLabelDom(richEl);
      const sel = getPlainTextSelection(richEl) ?? lastRichSelRef.current;

      // Partial substring highlighted -> toggle inline `<b>`/`<i>`/`<u>`/`<s>` on that exact range in WYSIWYG.
      if (sel && sel.end > sel.start && sel.end - sel.start < sel.total) {
        const res = toggleRichLabelRuns(currentDraft, sel.start, sel.end, tag);
        richEl.innerHTML = sanitizeMermaidInlineHtml(res.label);
        setInlineLabelDraft(res.label);
        if (inlineLabelActiveRef.current) inlineLabelActiveRef.current.draft = res.label;
        richEl.focus({ preventScroll: true });
        setPlainTextSelection(richEl, sel.start, sel.end);
        lastRichSelRef.current = sel;
        setInlineSelectionFlags(inspectRichLabelSelection(res.label, sel.start, sel.end));
        return;
      }

      // All text selected or collapsed caret -> keep Mermaid source clean via whole-target `style` and strip conflicting inline tags.
      const total = parseMermaidRichRuns(currentDraft).length;
      const allInlineTagged = total > 0 && inspectRichLabelSelection(currentDraft, 0, total)[tag];
      const stripped = stripRichLabelTag(currentDraft, tag);
      if (stripped !== currentDraft) {
        richEl.innerHTML = sanitizeMermaidInlineHtml(stripped);
        setInlineLabelDraft(stripped);
        if (inlineLabelActiveRef.current) inlineLabelActiveRef.current.draft = stripped;
        richEl.focus({ preventScroll: true });
        const restoreStart = sel ? Math.min(sel.start, total) : 0;
        const restoreEnd = sel ? Math.min(sel.end, total) : total;
        setPlainTextSelection(richEl, restoreStart, restoreEnd);
        lastRichSelRef.current = { start: restoreStart, end: restoreEnd, total };
        setInlineSelectionFlags(inspectRichLabelSelection(stripped, restoreStart, restoreEnd));
      }

      const wholeTargetActive =
        tag === "b"
          ? targetStyle?.fontWeight === "bold"
          : tag === "i"
            ? targetStyle?.fontStyle === "italic"
            : tag === "u"
              ? hasTextDecorationToken(targetStyle?.textDecoration, "underline")
              : hasTextDecorationToken(targetStyle?.textDecoration, "line-through");

      // If the entire text was formatted via inline `<tag>` (e.g. `<b>Auth</b>`) and whole-target style was off, stripping it already toggled it OFF.
      if (!wholeTargetActive && allInlineTagged) {
        return;
      }
    }

    // Toggle whole-node / whole-group Mermaid style property (allowing underline + line-through to combine).
    if (tag === "b") {
      applyStyleToTarget(target, { fontWeight: targetStyle?.fontWeight === "bold" ? undefined : "bold" });
    } else if (tag === "i") {
      applyStyleToTarget(target, { fontStyle: targetStyle?.fontStyle === "italic" ? undefined : "italic" });
    } else if (tag === "u") {
      applyStyleToTarget(target, {
        textDecoration: toggleTextDecorationValue(targetStyle?.textDecoration, "underline"),
      });
    } else {
      applyStyleToTarget(target, {
        textDecoration: toggleTextDecorationValue(targetStyle?.textDecoration, "line-through"),
      });
    }
  };

  const renderTextControls = (target: TextStyleTarget, targetStyle: FlowchartNodeStyle | undefined) => {
    const activeFont = targetStyle?.fontFamily ?? "";
    const activeSize = targetStyle?.fontSize ?? "";
    const activeAlign: FlowchartTextAlign = targetStyle?.textAlign ?? "center";
    const editingRichInline =
      (target.kind === "nodes" && inlineLabel?.kind === "node") ||
      (target.kind === "subgraph" && inlineLabel?.kind === "subgraph" && inlineLabel.id === target.id);
    const isBold = targetStyle?.fontWeight === "bold" || (editingRichInline && inlineSelectionFlags.b);
    const isItalic = targetStyle?.fontStyle === "italic" || (editingRichInline && inlineSelectionFlags.i);
    const isUnderline =
      hasTextDecorationToken(targetStyle?.textDecoration, "underline") || (editingRichInline && inlineSelectionFlags.u);
    const isStrike =
      hasTextDecorationToken(targetStyle?.textDecoration, "line-through") ||
      (editingRichInline && inlineSelectionFlags.s);

    const restoreRichFocus = () => {
      if (!editingRichInline) return;
      requestAnimationFrame(() => {
        const el = richInputRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        if (lastRichSelRef.current) {
          setPlainTextSelection(el, lastRichSelRef.current.start, lastRichSelRef.current.end);
        }
      });
    };

    return (
      <>
        <div className={styles.inspectorSection}>
          {TEXT_COLOR_PRESETS.map((preset) => {
            const active =
              preset.id === "default"
                ? !targetStyle?.color
                : targetStyle?.color?.toLowerCase() === preset.color?.toLowerCase();
            const swatchStyle = (
              preset.color ? { "--swatch-fill": preset.color, "--swatch-stroke": preset.color } : {}
            ) as CSSProperties;
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.swatchBtn}
                style={swatchStyle}
                aria-label={`${tx("Text color")}: ${tx(preset.label)}`}
                title={`${tx("Text color")}: ${tx(preset.label)}`}
                aria-pressed={active}
                onClick={() => applyStyleToTarget(target, { color: preset.color })}
              />
            );
          })}
        </div>

        <span className={styles.toolbarSep} />

        <select
          className={styles.directionSelect}
          aria-label={tx("Font")}
          title={tx("Font")}
          value={activeFont}
          onChange={(e) => {
            applyStyleToTarget(target, { fontFamily: e.target.value || undefined });
            restoreRichFocus();
          }}
        >
          {FONT_FAMILIES.map((f) => (
            <option key={f.id} value={f.value ?? ""}>
              {tx(f.label)}
            </option>
          ))}
        </select>

        <select
          className={styles.directionSelect}
          aria-label={tx("Font size")}
          title={tx("Font size")}
          value={activeSize}
          onChange={(e) => {
            applyStyleToTarget(target, { fontSize: e.target.value || undefined });
            restoreRichFocus();
          }}
        >
          {FONT_SIZES.map((s) => (
            <option key={s.id} value={s.value ?? ""}>
              {s.value ?? tx("Default")}
            </option>
          ))}
        </select>

        <span className={styles.toolbarSep} />

        <div className={styles.inspectorSection}>
          <button
            type="button"
            className={clsx(styles.iconBtn, styles.textFormatBtn, isBold && styles.toolBtnActive)}
            aria-label={tx("Bold")}
            title={tx("Bold")}
            aria-pressed={isBold}
            onClick={() => applyTextFormatAction(target, targetStyle, "b")}
          >
            <strong>B</strong>
          </button>
          <button
            type="button"
            className={clsx(styles.iconBtn, styles.textFormatBtn, isItalic && styles.toolBtnActive)}
            aria-label={tx("Italic")}
            title={tx("Italic")}
            aria-pressed={isItalic}
            onClick={() => applyTextFormatAction(target, targetStyle, "i")}
          >
            <em>I</em>
          </button>
          <button
            type="button"
            className={clsx(styles.iconBtn, styles.textFormatBtn, isUnderline && styles.toolBtnActive)}
            aria-label={tx("Underline")}
            title={tx("Underline")}
            aria-pressed={isUnderline}
            onClick={() => applyTextFormatAction(target, targetStyle, "u")}
          >
            <span className={styles.textUnderlineGlyph}>U</span>
          </button>
          <button
            type="button"
            className={clsx(styles.iconBtn, styles.textFormatBtn, isStrike && styles.toolBtnActive)}
            aria-label={tx("Strikethrough")}
            title={tx("Strikethrough")}
            aria-pressed={isStrike}
            onClick={() => applyTextFormatAction(target, targetStyle, "s")}
          >
            <span className={styles.textStrikeGlyph}>S</span>
          </button>
        </div>

        <span className={styles.toolbarSep} />

        <div className={styles.inspectorSection}>
          {TEXT_ALIGNMENTS.map((al) => (
            <button
              key={al.id}
              type="button"
              className={clsx(styles.iconBtn, activeAlign === al.id && styles.toolBtnActive)}
              aria-label={tx(al.label)}
              title={tx(al.label)}
              aria-pressed={activeAlign === al.id}
              onClick={() => applyStyleToTarget(target, { textAlign: al.id === "center" ? undefined : al.id })}
            >
              <AlignGlyph kind={al.id === "left" ? "left" : al.id === "right" ? "right" : "centerH"} />
            </button>
          ))}
        </div>
      </>
    );
  };

  const renderGridPlacementControls = (
    targetId: string,
    menuKey: "gridAlign" | "groupGridAlign",
    onToggleAlign: (el: HTMLElement) => void,
    popoverPosClass: string | undefined,
  ) => {
    const pl = flowchart?.gridPlacements?.[targetId];
    const updatePlacement = (patch: Partial<GridPlacement>) => {
      const latest = latestSourceRef.current;
      const latestPl = parseFlowchartFrontmatter(latest).gridPlacements?.[targetId];
      commitSource(setFlowchartGridPlacement(latest, targetId, { ...(latestPl ?? {}), ...patch }));
    };
    const hAlign: GridHorizontalAlign = pl?.horizontalAlign ?? "center";
    const vAlign: GridVerticalAlign = pl?.verticalAlign ?? "center";
    return (
      <>
        <span className={styles.toolbarSep} />
        <div className={styles.inspectorSection} data-mermaid-grid-controls="">
          <label className={styles.gridField}>
            <span className={styles.gridFieldLabel}>R</span>
            <input
              type="number"
              min={1}
              step={1}
              className={styles.gridNumInput}
              aria-label={tx("Grid row")}
              placeholder="–"
              value={pl?.row ?? ""}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  updatePlacement({ row: undefined });
                  return;
                }
                const n = Number.parseInt(raw, 10);
                if (Number.isInteger(n) && n >= 1) updatePlacement({ row: n });
              }}
            />
          </label>
          <label className={styles.gridField}>
            <span className={styles.gridFieldLabel}>C</span>
            <input
              type="number"
              min={1}
              step={1}
              className={styles.gridNumInput}
              aria-label={tx("Grid column")}
              placeholder="–"
              value={pl?.column ?? ""}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  updatePlacement({ column: undefined });
                  return;
                }
                const n = Number.parseInt(raw, 10);
                if (Number.isInteger(n) && n >= 1) updatePlacement({ column: n });
              }}
            />
          </label>
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === menuKey && styles.toolBtnActive,
              )}
              aria-label={tx("Grid alignment")}
              title={tx("Grid alignment")}
              aria-expanded={activeInspectorMenu === menuKey}
              aria-haspopup="menu"
              onClick={(e) => onToggleAlign(e.currentTarget)}
            >
              <AlignGlyph kind={hAlign} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === menuKey && (
              <div
                role="menu"
                aria-label={tx("Grid alignment")}
                className={clsx(styles.popoverPanel, styles.gridAlignPopover, popoverPosClass)}
              >
                <div className={styles.gridAlignRow} role="group" aria-label={tx("Horizontal alignment")}>
                  {GRID_H_ALIGNS.map((al) => (
                    <button
                      key={al.id}
                      type="button"
                      className={clsx(styles.toolBtn, hAlign === al.id && styles.toolBtnActive)}
                      aria-pressed={hAlign === al.id}
                      onClick={() => updatePlacement({ horizontalAlign: al.id === "center" ? undefined : al.id })}
                    >
                      {tx(al.label)}
                    </button>
                  ))}
                </div>
                <div className={styles.gridAlignRow} role="group" aria-label={tx("Vertical alignment")}>
                  {GRID_V_ALIGNS.map((al) => (
                    <button
                      key={al.id}
                      type="button"
                      className={clsx(styles.toolBtn, vAlign === al.id && styles.toolBtnActive)}
                      aria-pressed={vAlign === al.id}
                      onClick={() => updatePlacement({ verticalAlign: al.id === "center" ? undefined : al.id })}
                    >
                      {tx(al.label)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          {pl && (
            <button
              type="button"
              className={styles.toolBtn}
              aria-label={tx("Reset grid cell")}
              title={tx("Reset grid cell")}
              onClick={() => commitSource(setFlowchartGridPlacement(latestSourceRef.current, targetId, null))}
            >
              <span>{tx("Auto")}</span>
            </button>
          )}
        </div>
      </>
    );
  };

  const renderInspector = (floating: boolean) => {
    if (!isVisualActive || kind.mode !== "flowchart") return null;

    // Lucidchart Text Toolbar: automatically swaps in whenever editing a node or group title inline!
    if (inlineLabel?.kind === "node") {
      const editingNode = flowchart?.nodes.find((n) => n.id === inlineLabel.id) ?? primaryNode;
      if (editingNode) {
        return (
          <div
            className={clsx(styles.inspector, floating && styles.inspectorFloating)}
            data-mermaid-text-toolbar=""
            role="toolbar"
            aria-label={tx("Text formatting")}
            onMouseDown={(e) => {
              if (!(e.target as HTMLElement).closest("select, input")) e.preventDefault();
            }}
          >
            {renderTextControls({ kind: "nodes", ids: [editingNode.id] }, editingNode.style)}
          </div>
        );
      }
    }

    if (inlineLabel?.kind === "subgraph") {
      const editingSg = flowchart?.subgraphs.find((s) => s.id === inlineLabel.id) ?? selectedSubgraph;
      if (editingSg) {
        return (
          <div
            className={clsx(styles.inspector, floating && styles.inspectorFloating)}
            data-mermaid-text-toolbar=""
            role="toolbar"
            aria-label={tx("Text formatting")}
            onMouseDown={(e) => {
              if (!(e.target as HTMLElement).closest("select, input")) e.preventDefault();
            }}
          >
            {renderTextControls({ kind: "subgraph", id: editingSg.id }, editingSg.style)}
          </div>
        );
      }
    }

    if (primaryNode) {
      const borderMode = primaryNode.style?.strokeDasharray
        ? "dashed"
        : primaryNode.style?.strokeWidth === "3px"
          ? "thick"
          : "solid";
      const fillPreviewStyle = (
        primaryNode.style?.fill && primaryNode.style.fill !== "none"
          ? {
              "--swatch-fill": primaryNode.style.fill,
              "--swatch-stroke": primaryNode.style.stroke ?? "var(--border-strong)",
            }
          : {}
      ) as CSSProperties;
      const borderPreviewStyle = (
        primaryNode.style?.stroke && primaryNode.style.stroke !== "none"
          ? { "--swatch-stroke": primaryNode.style.stroke }
          : {}
      ) as CSSProperties;
      const toggleMenu = (menu: "shape" | "fill" | "border" | "text" | "gridAlign", triggerEl: HTMLElement) => {
        if (activeInspectorMenu === menu) {
          setActiveInspectorMenu(null);
          return;
        }
        if (floating) {
          setInspectorMenuPlacement("down");
        } else {
          const rect = triggerEl.getBoundingClientRect();
          const spaceBelow = window.innerHeight - rect.bottom;
          const spaceAbove = rect.top - 110;
          const minNeeded = menu === "shape" ? 280 : 80;
          setInspectorMenuPlacement(spaceBelow >= minNeeded || spaceBelow >= spaceAbove ? "down" : "up");
        }
        setActiveInspectorMenu(menu);
      };
      const popoverPosClass = floating || inspectorMenuPlacement === "down" ? styles.shapeMenuDown : styles.shapeMenuUp;

      return (
        <div
          className={clsx(styles.inspector, floating && styles.inspectorFloating)}
          data-mermaid-inspector="node"
          role="region"
          aria-label={tx("Node properties")}
        >
          {/* 1. Change shape (grouped Mermaid v12 shapes dropdown) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "shape" && styles.toolBtnActive,
              )}
              aria-label={tx("Change shape")}
              title={tx("Change shape")}
              aria-expanded={activeInspectorMenu === "shape"}
              aria-haspopup="menu"
              onClick={(e) => toggleMenu("shape", e.currentTarget)}
            >
              <ShapeGlyph shape={primaryNode.shape} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "shape" && (
              <div
                role="menu"
                aria-label={tx("Change shape")}
                data-mermaid-shape-menu=""
                className={clsx(styles.shapeMenu, popoverPosClass)}
              >
                {SHAPE_GROUPS.map((group) => (
                  <div key={group.label} className={styles.shapeGroup}>
                    <span className={styles.shapeGroupTitle}>{tx(group.label)}</span>
                    <div className={styles.shapeGrid}>
                      {group.shapes.map((shape) => (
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
                            setActiveInspectorMenu(null);
                          }}
                        >
                          <ShapeGlyph shape={shape} />
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 2. Fill color popover (Lucidchart filled circle swatch) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.swatchTrigger,
                activeInspectorMenu === "fill" && styles.toolBtnActive,
              )}
              aria-label={tx("Fill color")}
              title={tx("Fill color")}
              aria-expanded={activeInspectorMenu === "fill"}
              aria-haspopup="menu"
              onClick={(e) => toggleMenu("fill", e.currentTarget)}
            >
              <span className={styles.fillDotPreview} style={fillPreviewStyle} aria-hidden="true" />
            </button>
            {activeInspectorMenu === "fill" && (
              <div role="menu" aria-label={tx("Fill color")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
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
                        onClick={() => {
                          applyStyleToSelectedNodes(
                            preset.id === "default"
                              ? { fill: undefined, stroke: undefined, color: undefined }
                              : { fill: preset.fill, stroke: preset.stroke, color: preset.color },
                          );
                          setActiveInspectorMenu(null);
                        }}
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
              </div>
            )}
          </div>

          {/* 3. Border style popover (Lucidchart hollow ring swatch) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.swatchTrigger,
                activeInspectorMenu === "border" && styles.toolBtnActive,
              )}
              aria-label={tx("Border style")}
              title={tx("Border style")}
              aria-expanded={activeInspectorMenu === "border"}
              aria-haspopup="menu"
              onClick={(e) => toggleMenu("border", e.currentTarget)}
            >
              <span className={styles.borderRingPreview} style={borderPreviewStyle} aria-hidden="true" />
            </button>
            {activeInspectorMenu === "border" && (
              <div role="menu" aria-label={tx("Border style")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {(["solid", "dashed", "thick"] as const).map((b) => (
                    <button
                      key={b}
                      type="button"
                      className={clsx(styles.toolBtn, borderMode === b && styles.toolBtnActive)}
                      aria-pressed={borderMode === b}
                      onClick={() => {
                        applyStyleToSelectedNodes(
                          b === "dashed"
                            ? { strokeDasharray: "5 5", strokeWidth: undefined }
                            : b === "thick"
                              ? { strokeWidth: "3px", strokeDasharray: undefined }
                              : { strokeWidth: undefined, strokeDasharray: undefined },
                        );
                        setActiveInspectorMenu(null);
                      }}
                    >
                      {b === "solid" ? tx("Solid") : b === "dashed" ? tx("Dashed") : tx("Thick")}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 4. Text formatting popover (Lucidchart `T ▾`) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "text" && styles.toolBtnActive,
              )}
              aria-label={tx("Text formatting")}
              title={tx("Text formatting")}
              aria-expanded={activeInspectorMenu === "text"}
              aria-haspopup="menu"
              onClick={(e) => toggleMenu("text", e.currentTarget)}
            >
              <span className={styles.textTriggerGlyph} aria-hidden="true">
                T
              </span>
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "text" && (
              <div
                role="menu"
                aria-label={tx("Text formatting")}
                className={clsx(styles.popoverPanel, styles.popoverPanelRow, popoverPosClass)}
              >
                {renderTextControls({ kind: "nodes", ids: activeSelectedNodeIds }, primaryNode.style)}
              </div>
            )}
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

          {flowchart?.layout === "grid" &&
            activeSelectedNodeIds.length === 1 &&
            renderGridPlacementControls(
              primaryNode.id,
              "gridAlign",
              (el) => toggleMenu("gridAlign", el),
              popoverPosClass,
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
            <button type="button" className={styles.toolBtn} title={tx("Group")} onClick={() => handleGroupSelection()}>
              <Icon name="layers" size={12} />
              <span>{tx("Group")}</span>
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

    if (selectedSubgraph) {
      const sgId = selectedSubgraph.id;
      const hasCustomSize = Boolean(parseMermaidLayout(source).clusters?.[sgId]);
      const borderMode = selectedSubgraph.style?.strokeDasharray
        ? selectedSubgraph.style.strokeDasharray.startsWith("2")
          ? "dotted"
          : "dashed"
        : selectedSubgraph.style?.stroke === "none"
          ? "none"
          : "solid";
      const toggleGroupMenu = (
        menu: "groupFill" | "groupBorder" | "groupText" | "groupGridAlign",
        triggerEl: HTMLElement,
      ) => {
        if (activeInspectorMenu === menu) {
          setActiveInspectorMenu(null);
          return;
        }
        if (floating) {
          setInspectorMenuPlacement("down");
        } else {
          const rect = triggerEl.getBoundingClientRect();
          const spaceBelow = window.innerHeight - rect.bottom;
          const spaceAbove = rect.top - 110;
          setInspectorMenuPlacement(spaceBelow >= 80 || spaceBelow >= spaceAbove ? "down" : "up");
        }
        setActiveInspectorMenu(menu);
      };
      const popoverPosClass = floating || inspectorMenuPlacement === "down" ? styles.shapeMenuDown : styles.shapeMenuUp;
      const fillPreviewStyle = {
        ...(selectedSubgraph.style?.fill && selectedSubgraph.style.fill !== "none"
          ? { "--swatch-fill": selectedSubgraph.style.fill }
          : {}),
        ...(selectedSubgraph.style?.stroke && selectedSubgraph.style.stroke !== "none"
          ? { "--swatch-stroke": selectedSubgraph.style.stroke }
          : {}),
      } as CSSProperties;
      const borderPreviewStyle = {
        ...(selectedSubgraph.style?.stroke && selectedSubgraph.style.stroke !== "none"
          ? { "--swatch-stroke": selectedSubgraph.style.stroke }
          : {}),
      } as CSSProperties;
      const applyGroupStyle = (patch: Partial<FlowchartNodeStyle> | null) =>
        commitSource(setFlowchartSubgraphStyle(latestSourceRef.current, sgId, patch));

      return (
        <div
          className={clsx(styles.inspector, floating && styles.inspectorFloating)}
          data-mermaid-inspector="subgraph"
          role="region"
          aria-label={tx("Group properties")}
        >
          {/* 1. Group fill tint popover */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.swatchTrigger,
                activeInspectorMenu === "groupFill" && styles.toolBtnActive,
              )}
              aria-label={tx("Fill color")}
              title={tx("Fill color")}
              aria-expanded={activeInspectorMenu === "groupFill"}
              aria-haspopup="menu"
              onClick={(e) => toggleGroupMenu("groupFill", e.currentTarget)}
            >
              <span className={styles.fillDotPreview} style={fillPreviewStyle} aria-hidden="true" />
            </button>
            {activeInspectorMenu === "groupFill" && (
              <div role="menu" aria-label={tx("Fill color")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {GROUP_COLOR_PRESETS.map((preset) => {
                    const isActive =
                      preset.id === "default"
                        ? !selectedSubgraph.style?.fill
                        : selectedSubgraph.style?.fill?.toLowerCase() === preset.fill?.toLowerCase();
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
                        onClick={() => {
                          applyGroupStyle(
                            preset.id === "default"
                              ? { fill: undefined, stroke: undefined, color: undefined }
                              : { fill: preset.fill, stroke: preset.stroke, color: preset.color },
                          );
                          setActiveInspectorMenu(null);
                        }}
                      />
                    );
                  })}
                  <input
                    type="color"
                    className={styles.colorInput}
                    aria-label={tx("Custom fill color")}
                    title={tx("Custom fill color")}
                    value={
                      selectedSubgraph.style?.fill?.startsWith("#") && selectedSubgraph.style.fill.length === 7
                        ? selectedSubgraph.style.fill
                        : "#f0fdf4"
                    }
                    onChange={(e) => applyGroupStyle({ fill: e.target.value })}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 2. Group border style & color popover */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.swatchTrigger,
                activeInspectorMenu === "groupBorder" && styles.toolBtnActive,
              )}
              aria-label={tx("Border style")}
              title={tx("Border style")}
              aria-expanded={activeInspectorMenu === "groupBorder"}
              aria-haspopup="menu"
              onClick={(e) => toggleGroupMenu("groupBorder", e.currentTarget)}
            >
              <span className={styles.borderRingPreview} style={borderPreviewStyle} aria-hidden="true" />
            </button>
            {activeInspectorMenu === "groupBorder" && (
              <div role="menu" aria-label={tx("Border style")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {(["solid", "dashed", "none"] as const).map((b) => (
                    <button
                      key={b}
                      type="button"
                      className={clsx(styles.toolBtn, borderMode === b && styles.toolBtnActive)}
                      aria-pressed={borderMode === b}
                      onClick={() => {
                        applyGroupStyle(
                          b === "dashed"
                            ? {
                                strokeDasharray: "5 5",
                                ...(selectedSubgraph.style?.stroke === "none" ? { stroke: undefined } : {}),
                              }
                            : b === "none"
                              ? { stroke: "none", strokeDasharray: undefined }
                              : {
                                  strokeDasharray: undefined,
                                  ...(selectedSubgraph.style?.stroke === "none" ? { stroke: undefined } : {}),
                                },
                        );
                        setActiveInspectorMenu(null);
                      }}
                    >
                      {b === "solid" ? tx("Solid") : b === "dashed" ? tx("Dashed") : tx("None")}
                    </button>
                  ))}
                  {EDGE_COLOR_PRESETS.map((preset) => {
                    const active =
                      preset.id === "default"
                        ? !selectedSubgraph.style?.stroke
                        : selectedSubgraph.style?.stroke?.toLowerCase() === preset.stroke?.toLowerCase();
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
                        onClick={() => {
                          applyGroupStyle({ stroke: preset.stroke });
                          setActiveInspectorMenu(null);
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 3. Group title text formatting popover (`T ▾`) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "groupText" && styles.toolBtnActive,
              )}
              aria-label={tx("Text formatting")}
              title={tx("Text formatting")}
              aria-expanded={activeInspectorMenu === "groupText"}
              aria-haspopup="menu"
              onClick={(e) => toggleGroupMenu("groupText", e.currentTarget)}
            >
              <span className={styles.textTriggerGlyph} aria-hidden="true">
                T
              </span>
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "groupText" && (
              <div
                role="menu"
                aria-label={tx("Text formatting")}
                className={clsx(styles.popoverPanel, styles.popoverPanelRow, popoverPosClass)}
              >
                {renderTextControls({ kind: "subgraph", id: sgId }, selectedSubgraph.style)}
              </div>
            )}
          </div>

          {flowchart?.layout === "grid" &&
            renderGridPlacementControls(
              sgId,
              "groupGridAlign",
              (el) => toggleGroupMenu("groupGridAlign", el),
              popoverPosClass,
            )}

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <button type="button" className={styles.toolBtn} onClick={() => openInlineLabelForSubgraph(sgId)}>
              <Icon name="edit" size={12} />
              <span>{tx("Rename")}</span>
            </button>
            {hasCustomSize && (
              <button type="button" className={styles.toolBtn} onClick={() => handleResetSubgraphSize(sgId)}>
                <Icon name="refresh" size={12} />
                <span>{tx("Reset size")}</span>
              </button>
            )}
            <button type="button" className={styles.toolBtn} onClick={() => handleUngroupSubgraph(sgId)}>
              <Icon name="layers" size={12} />
              <span>{tx("Ungroup")}</span>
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
      const toggleEdgeMenu = (
        menu: "edgeRoute" | "edgeCurve" | "edgeColor" | "edgeStyle" | "edgeArrow",
        triggerEl: HTMLElement,
      ) => {
        if (activeInspectorMenu === menu) {
          setActiveInspectorMenu(null);
          return;
        }
        if (floating) {
          setInspectorMenuPlacement("down");
        } else {
          const rect = triggerEl.getBoundingClientRect();
          const spaceBelow = window.innerHeight - rect.bottom;
          const spaceAbove = rect.top - 110;
          setInspectorMenuPlacement(spaceBelow >= 80 || spaceBelow >= spaceAbove ? "down" : "up");
        }
        setActiveInspectorMenu(menu);
      };
      const popoverPosClass = floating || inspectorMenuPlacement === "down" ? styles.shapeMenuDown : styles.shapeMenuUp;
      const edgeColorStyle = (
        selectedEdge.linkStyle?.stroke
          ? { "--swatch-fill": selectedEdge.linkStyle.stroke, "--swatch-stroke": selectedEdge.linkStyle.stroke }
          : { "--swatch-fill": "var(--fg-secondary)", "--swatch-stroke": "var(--fg-secondary)" }
      ) as CSSProperties;

      return (
        <div
          className={clsx(styles.inspector, floating && styles.inspectorFloating)}
          data-mermaid-inspector="edge"
          role="region"
          aria-label={tx("Edge properties")}
        >
          {/* 1. Route popover (Elbow / Curved / Straight / Auto) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "edgeRoute" && styles.toolBtnActive,
              )}
              aria-label={tx("Route")}
              title={tx("Route")}
              aria-expanded={activeInspectorMenu === "edgeRoute"}
              aria-haspopup="menu"
              onClick={(e) => toggleEdgeMenu("edgeRoute", e.currentTarget)}
            >
              <RouteGlyph route={activeRoute} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "edgeRoute" && (
              <div role="menu" aria-label={tx("Route")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {EDGE_ROUTE_STYLES.map((rt) => (
                    <button
                      key={rt.id}
                      type="button"
                      className={clsx(styles.toolBtn, activeRoute === rt.id && styles.toolBtnActive)}
                      aria-pressed={activeRoute === rt.id}
                      onClick={() => {
                        applyEdgeRoute(rt.id);
                        setActiveInspectorMenu(null);
                      }}
                    >
                      <RouteGlyph route={rt.id} />
                      <span>{tx(rt.label)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 2. Line color popover */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.swatchTrigger,
                activeInspectorMenu === "edgeColor" && styles.toolBtnActive,
              )}
              aria-label={tx("Line color")}
              title={tx("Line color")}
              aria-expanded={activeInspectorMenu === "edgeColor"}
              aria-haspopup="menu"
              onClick={(e) => toggleEdgeMenu("edgeColor", e.currentTarget)}
            >
              <span className={styles.fillDotPreview} style={edgeColorStyle} aria-hidden="true" />
            </button>
            {activeInspectorMenu === "edgeColor" && (
              <div role="menu" aria-label={tx("Line color")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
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
                        onClick={() => {
                          commitSource(
                            setFlowchartEdgeLinkStyle(source, selectedEdge.index, {
                              stroke: preset.id === "default" ? undefined : preset.stroke,
                            }),
                          );
                          setActiveInspectorMenu(null);
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 2b. Standard Mermaid per-edge curve (`linkStyle <idx> interpolate <curve>`) */}
          {flowchart?.layout !== "grid" && (
            <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
              <button
                type="button"
                className={clsx(
                  styles.toolBtn,
                  styles.shapePickerTrigger,
                  activeInspectorMenu === "edgeCurve" && styles.toolBtnActive,
                )}
                aria-label={tx("Line curve")}
                title={tx("Line curve")}
                aria-expanded={activeInspectorMenu === "edgeCurve"}
                aria-haspopup="menu"
                onClick={(e) => toggleEdgeMenu("edgeCurve", e.currentTarget)}
              >
                <CurveStyleGlyph curve={selectedEdge.linkStyle?.interpolate} />
                <span className={styles.shapeCaret} aria-hidden="true">
                  ▾
                </span>
              </button>
              {activeInspectorMenu === "edgeCurve" && (
                <div role="menu" aria-label={tx("Line curve")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                  <div className={styles.inspectorSection}>
                    <button
                      type="button"
                      className={clsx(styles.toolBtn, !selectedEdge.linkStyle?.interpolate && styles.toolBtnActive)}
                      aria-pressed={!selectedEdge.linkStyle?.interpolate}
                      onClick={() => {
                        commitSource(setFlowchartEdgeCurve(source, selectedEdge.index, null));
                        setActiveInspectorMenu(null);
                      }}
                    >
                      <span>{tx("Auto")}</span>
                    </button>
                    {CURVE_STYLES.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={clsx(
                          styles.toolBtn,
                          selectedEdge.linkStyle?.interpolate === c.id && styles.toolBtnActive,
                        )}
                        aria-pressed={selectedEdge.linkStyle?.interpolate === c.id}
                        onClick={() => {
                          commitSource(setFlowchartEdgeCurve(source, selectedEdge.index, c.id));
                          setActiveInspectorMenu(null);
                        }}
                      >
                        <CurveStyleGlyph curve={c.id} />
                        <span>{tx(c.label)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 3. Line style popover (Solid / Dashed / Thick / Invisible) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "edgeStyle" && styles.toolBtnActive,
              )}
              aria-label={tx("Line style")}
              title={tx("Line style")}
              aria-expanded={activeInspectorMenu === "edgeStyle"}
              aria-haspopup="menu"
              onClick={(e) => toggleEdgeMenu("edgeStyle", e.currentTarget)}
            >
              <LineStyleGlyph style={selectedEdge.lineStyle} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "edgeStyle" && (
              <div role="menu" aria-label={tx("Line style")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {EDGE_LINE_STYLES.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      className={clsx(styles.toolBtn, selectedEdge.lineStyle === st.id && styles.toolBtnActive)}
                      aria-pressed={selectedEdge.lineStyle === st.id}
                      onClick={() => {
                        commitSource(setFlowchartEdgeStyle(source, selectedEdge.index, { lineStyle: st.id }));
                        setActiveInspectorMenu(null);
                      }}
                    >
                      <LineStyleGlyph style={st.id} />
                      <span>{tx(st.label)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 4. Swap / Reverse endpoints (1-click Lucidchart `⇄`) */}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={tx("Reverse")}
            title={tx("Reverse")}
            onClick={() =>
              commitSource(pinCurrentNodePositions(reverseFlowchartEdge(source, selectedEdge.index), geometry))
            }
          >
            <Icon name="swap-panels" size={12} />
          </button>

          {/* 5. Arrowhead popover (Arrow / Both / None / Circle / Cross) */}
          <div className={styles.shapePickerWrap} data-mermaid-inspector-popover="">
            <button
              type="button"
              className={clsx(
                styles.toolBtn,
                styles.shapePickerTrigger,
                activeInspectorMenu === "edgeArrow" && styles.toolBtnActive,
              )}
              aria-label={tx("Arrowhead")}
              title={tx("Arrowhead")}
              aria-expanded={activeInspectorMenu === "edgeArrow"}
              aria-haspopup="menu"
              onClick={(e) => toggleEdgeMenu("edgeArrow", e.currentTarget)}
            >
              <ArrowheadGlyph arrowhead={selectedEdge.arrowhead} />
              <span className={styles.shapeCaret} aria-hidden="true">
                ▾
              </span>
            </button>
            {activeInspectorMenu === "edgeArrow" && (
              <div role="menu" aria-label={tx("Arrowhead")} className={clsx(styles.popoverPanel, popoverPosClass)}>
                <div className={styles.inspectorSection}>
                  {EDGE_ARROWHEADS.map((ar) => (
                    <button
                      key={ar.id}
                      type="button"
                      className={clsx(styles.toolBtn, selectedEdge.arrowhead === ar.id && styles.toolBtnActive)}
                      aria-pressed={selectedEdge.arrowhead === ar.id}
                      onClick={() => {
                        commitSource(setFlowchartEdgeStyle(source, selectedEdge.index, { arrowhead: ar.id }));
                        setActiveInspectorMenu(null);
                      }}
                    >
                      <ArrowheadGlyph arrowhead={ar.id} />
                      <span>{tx(ar.label)}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <span className={styles.toolbarSep} />

          <div className={styles.inspectorSection}>
            <button type="button" className={styles.toolBtn} onClick={() => openInlineLabelForEdge(selectedEdge.index)}>
              <Icon name="edit" size={12} />
              <span>{tx("Label")}</span>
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
              <button
                type="button"
                className={styles.toolBtn}
                aria-label={tx("Add text")}
                title={tx("Add text")}
                onClick={() => handleAddNode("rect", { textBox: true })}
              >
                <span className={styles.textTriggerGlyph} aria-hidden="true">
                  T
                </span>
                <span>{tx("Text")}</span>
              </button>
              <button
                type="button"
                className={styles.toolBtn}
                title={tx("Group")}
                onClick={() => handleGroupSelection({ autoEdit: true })}
              >
                <Icon name="layers" size={12} />
                <span>{tx("Group")}</span>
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
          <select
            className={styles.directionSelect}
            aria-label={tx("Diagram layout")}
            title={tx("Diagram layout")}
            value={flowchart.layout ?? "elk"}
            onChange={(e) => commitSource(setFlowchartLayout(source, e.target.value as FlowchartLayoutEngine))}
          >
            {LAYOUT_ENGINES.map((eng) => (
              <option key={eng.id} value={eng.id}>
                {tx(eng.label)}
              </option>
            ))}
          </select>
          <select
            className={styles.directionSelect}
            aria-label={tx("Line curve")}
            title={tx("Line curve")}
            value={
              flowchart.layout === "grid"
                ? (flowchart.gridCurve ?? "")
                : flowchart.layout === "dagre"
                  ? (flowchart.flowchartCurve ?? "")
                  : ""
            }
            onChange={(e) => {
              const val = e.target.value as FlowchartCurveStyle | "";
              commitSource(setFlowchartCurve(source, val || null));
            }}
          >
            <option value="">{tx("Auto")}</option>
            {CURVE_STYLES.map((c) => (
              <option key={c.id} value={c.id}>
                {tx(c.label)}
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
          <span className={styles.badge}>{tx(MERMAID_DIAGRAM_LABELS[kind.subtype])}</span>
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
          {tx(MERMAID_DIAGRAM_LABELS[kind.subtype])}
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
        </>
      )}
    </div>
  );

  const renderCanvasContent = (hostRef: React.RefObject<HTMLDivElement | null>, inExpanded: boolean) => {
    const showOverlay = isVisualActive && kind.mode === "flowchart" && Boolean(geometry) && Boolean(mermaidMarkup);
    const liveLayoutWidth =
      shouldApplyMermaidLayout(source) && geometry && geometry.viewBox.width > 0
        ? geometry.viewBox.width
        : mermaidWidth;
    const naturalWidth = liveLayoutWidth && liveLayoutWidth > 0 ? Number(liveLayoutWidth.toFixed(2)) : undefined;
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
        onPointerDown={(e) => {
          if (!isVisualActive || kind.mode !== "flowchart" || e.button !== 0 || panMode || spacePanning) return;
          const target = e.target as HTMLElement | null;
          if (
            target?.closest(
              "[data-mermaid-overlay], [data-mermaid-inline-label], [data-mermaid-shape-prompt], [data-mermaid-context-menu]",
            )
          ) {
            return;
          }
          setSelectedNodeIds([]);
          setSelectedEdgeIndex(null);
          setSelectedSubgraphId(null);
        }}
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
                  setHoveredSubgraphId(null);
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

                {/* Subgraph drop highlights, border/header selection hit targets & double-click rename */}
                {geometry.subgraphs.map((sg) => {
                  const isSelectedSg = activeSelectedSubgraphId === sg.id;
                  const isHoveredSg = hoveredSubgraphId === sg.id;
                  const isResizingThisSg = resizePreview?.kind === "subgraph" && resizePreview.id === sg.id;
                  const titleStripH = Math.min(28, Math.max(18, sg.box.height * 0.25));
                  return (
                    <g
                      key={sg.id}
                      data-overlay-subgraph={sg.id}
                      onPointerEnter={() => {
                        if (!activeDragKind) setHoveredSubgraphId(sg.id);
                      }}
                      onPointerLeave={() => setHoveredSubgraphId((prev) => (prev === sg.id ? null : prev))}
                    >
                      {!isResizingThisSg && (
                        <>
                          <rect
                            x={sg.box.x}
                            y={sg.box.y}
                            width={sg.box.width}
                            height={sg.box.height}
                            rx={isSelectedSg ? 1 : 4}
                            className={clsx(
                              hoveredSubgraphDrop === sg.id ? styles.subgraphDropTarget : styles.subgraphOutline,
                              hoveredSubgraphDrop !== sg.id &&
                                isHoveredSg &&
                                !isSelectedSg &&
                                styles.subgraphOutlineHover,
                              hoveredSubgraphDrop !== sg.id && isSelectedSg && styles.subgraphOutlineSelected,
                            )}
                          />
                          <rect
                            x={sg.box.x}
                            y={sg.box.y}
                            width={sg.box.width}
                            height={sg.box.height}
                            rx={4}
                            data-hit-subgraph={sg.id}
                            className={styles.subgraphHit}
                          />
                          <rect
                            x={sg.box.x}
                            y={sg.box.y}
                            width={sg.box.width}
                            height={titleStripH}
                            data-hit-subgraph={sg.id}
                            className={styles.subgraphTitleHit}
                          />
                        </>
                      )}
                    </g>
                  );
                })}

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

                {/* Node hit boxes + Smart/Port snap halo + Lucidchart 8 resize handles + outward N/E/S/W ports */}
                {geometry.nodes.map((node) => {
                  const isSelected = activeSelectedNodeIds.includes(node.id);
                  const isSnapTarget = snapTarget?.nodeId === node.id;
                  const isResizingThis = resizePreview?.kind === "node" && resizePreview.id === node.id;
                  const showResizeHandles =
                    activeDragKind === null && !inlineLabel && isSelected && activeSelectedNodeIds.length === 1;
                  const showPorts =
                    activeDragKind !== "moveNodes" &&
                    activeDragKind !== "moveSubgraph" &&
                    activeDragKind !== "resizeNode" &&
                    activeDragKind !== "resizeSubgraph" &&
                    (isSelected || hoveredNodeId === node.id || isSnapTarget);
                  const portOffset = showResizeHandles ? SELECTED_PORT_DOT_OFFSET : PORT_DOT_OFFSET;
                  const ports: Array<{ side: EdgePortSide; x: number; y: number }> = (
                    ["n", "e", "s", "w"] as const
                  ).map((side) => {
                    const pt = outerPortPoint(node.box, side, portOffset);
                    return { side, x: pt.x, y: pt.y };
                  });
                  const resizeHandles = showResizeHandles ? visibleResizeHandlesForBox(node.box) : [];
                  return (
                    <g
                      key={node.id}
                      data-overlay-node={node.id}
                      onPointerEnter={() => {
                        if (!activeDragKind) setHoveredNodeId(node.id);
                      }}
                      onPointerLeave={() => {
                        setHoveredNodeId((prev) => (prev === node.id ? null : prev));
                        setHoveredPort((prev) => (prev?.nodeId === node.id ? null : prev));
                      }}
                    >
                      {!isResizingThis && (
                        <rect
                          x={node.box.x - 2}
                          y={node.box.y - 2}
                          width={node.box.width + 4}
                          height={node.box.height + 4}
                          rx={showResizeHandles ? 1 : 4}
                          data-hit-node={node.id}
                          className={clsx(
                            styles.nodeHit,
                            isSelected && styles.nodeHitSelected,
                            isSnapTarget && styles.nodeHitConnectTarget,
                          )}
                        />
                      )}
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
                                r={isSnappedPort ? 6 : 4.5}
                                className={clsx(styles.portHandle, isSnappedPort && styles.portHandleSnapped)}
                              />
                              <circle
                                cx={p.x}
                                cy={p.y}
                                r={showResizeHandles ? 7 : 12}
                                className={styles.portHitArea}
                                data-port-node={node.id}
                                data-port-side={p.side}
                              />
                            </g>
                          );
                        })}
                      {resizeHandles.map((handle) => {
                        const hp = resizeHandlePoint(node.box, handle);
                        return (
                          <g key={handle} className={styles.resizeGroup}>
                            <rect
                              x={hp.x - 3.25}
                              y={hp.y - 3.25}
                              width={6.5}
                              height={6.5}
                              rx={1}
                              className={styles.resizeHandle}
                            />
                            <rect
                              x={hp.x - 4}
                              y={hp.y - 4}
                              width={8}
                              height={8}
                              className={clsx(styles.resizeHitArea, styles[`resize_${handle}`])}
                              data-resize-node={node.id}
                              data-resize-handle={handle}
                            />
                          </g>
                        );
                      })}
                    </g>
                  );
                })}

                {/* Selected edge soft halo + hollow endpoint grips + track/bend handle rendered above node ports */}
                {geometry.edges.map((edge) => {
                  if (selectedEdgeIndex !== edge.index || activeDragKind === "bendEdge") return null;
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
                        {edge.route === "elbow" && (edge.elbowAxis === "x" || edge.elbowAxis === "y") ? (
                          <rect
                            x={edge.control.x - (edge.elbowAxis === "y" ? 7 : 3)}
                            y={edge.control.y - (edge.elbowAxis === "y" ? 3 : 7)}
                            width={edge.elbowAxis === "y" ? 14 : 6}
                            height={edge.elbowAxis === "y" ? 6 : 14}
                            rx={3}
                            className={styles.elbowPillHandle}
                          />
                        ) : (
                          <circle cx={edge.control.x} cy={edge.control.y} r={4.5} className={styles.bendHandle} />
                        )}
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

                {/* Selected subgraph Lucidchart 8 resize handles rendered above nodes & edges */}
                {activeSelectedSubgraphId &&
                  activeDragKind === null &&
                  !inlineLabel &&
                  (() => {
                    const sg = geometry.subgraphs.find((s) => s.id === activeSelectedSubgraphId);
                    if (!sg) return null;
                    return (
                      <g data-overlay-subgraph-handles={sg.id}>
                        {visibleResizeHandlesForBox(sg.box).map((handle) => {
                          const hp = resizeHandlePoint(sg.box, handle);
                          return (
                            <g key={handle} className={styles.resizeGroup}>
                              <rect
                                x={hp.x - 3.5}
                                y={hp.y - 3.5}
                                width={7}
                                height={7}
                                rx={1}
                                className={styles.resizeHandle}
                              />
                              <rect
                                x={hp.x - 6}
                                y={hp.y - 6}
                                width={12}
                                height={12}
                                className={clsx(styles.resizeHitArea, styles[`resize_${handle}`])}
                                data-resize-subgraph={sg.id}
                                data-resize-handle={handle}
                              />
                            </g>
                          );
                        })}
                      </g>
                    );
                  })()}

                {/* Live resize outline + Lucidchart equal-size brackets + W × H pill */}
                {resizePreview && (
                  <g data-mermaid-resize-preview="">
                    <rect
                      x={resizePreview.box.x - 1}
                      y={resizePreview.box.y - 1}
                      width={resizePreview.box.width + 2}
                      height={resizePreview.box.height + 2}
                      rx={1}
                      className={styles.resizePreviewBox}
                    />
                    {sizeMatchGuides.map((m) =>
                      m.axis === "w" ? (
                        <g key={`sm-w-${m.value}-${m.matchBox.x}-${m.matchBox.y}`}>
                          {(
                            [
                              ["target", m.targetBox],
                              ["match", m.matchBox],
                            ] as const
                          ).map(([role, b]) => {
                            const y = b.y + b.height + 10;
                            return (
                              <g key={role}>
                                <line x1={b.x} y1={y} x2={b.x + b.width} y2={y} className={styles.sizeMatchLine} />
                                <line x1={b.x} y1={y - 3} x2={b.x} y2={y + 3} className={styles.sizeMatchLine} />
                                <line
                                  x1={b.x + b.width}
                                  y1={y - 3}
                                  x2={b.x + b.width}
                                  y2={y + 3}
                                  className={styles.sizeMatchLine}
                                />
                              </g>
                            );
                          })}
                        </g>
                      ) : (
                        <g key={`sm-h-${m.value}-${m.matchBox.x}-${m.matchBox.y}`}>
                          {(
                            [
                              ["target", m.targetBox],
                              ["match", m.matchBox],
                            ] as const
                          ).map(([role, b]) => {
                            const x = b.x + b.width + 10;
                            return (
                              <g key={role}>
                                <line x1={x} y1={b.y} x2={x} y2={b.y + b.height} className={styles.sizeMatchLine} />
                                <line x1={x - 3} y1={b.y} x2={x + 3} y2={b.y} className={styles.sizeMatchLine} />
                                <line
                                  x1={x - 3}
                                  y1={b.y + b.height}
                                  x2={x + 3}
                                  y2={b.y + b.height}
                                  className={styles.sizeMatchLine}
                                />
                              </g>
                            );
                          })}
                        </g>
                      ),
                    )}
                    <g
                      transform={`translate(${resizePreview.box.cx}, ${resizePreview.box.y + resizePreview.box.height + 24})`}
                    >
                      <rect x={-36} y={-9} width={72} height={18} rx={4} className={styles.resizeBadgeBg} />
                      <text x={0} y={0} className={styles.resizeBadgeText}>
                        {`${resizePreview.size[0]} × ${resizePreview.size[1]}`}
                      </text>
                    </g>
                  </g>
                )}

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
                        handleGroupSelection({ autoEdit: true });
                      }}
                    >
                      <Icon name="layers" size={12} />
                      <span>{tx("Group")}</span>
                    </button>
                    {flowchart?.nodes.find((n) => n.id === contextMenu.nodeId)?.subgraphId && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          const id = contextMenu.nodeId;
                          setContextMenu(null);
                          commitSource(moveNodeToSubgraph(source, id, null));
                        }}
                      >
                        <Icon name="layers" size={12} />
                        <span>{tx("Remove from group")}</span>
                      </button>
                    )}
                    {Boolean(parseMermaidLayout(source).size?.[contextMenu.nodeId]) && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          const id = contextMenu.nodeId;
                          setContextMenu(null);
                          handleResetNodeSize(id);
                        }}
                      >
                        <Icon name="refresh" size={12} />
                        <span>{tx("Reset size")}</span>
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
                ) : contextMenu.kind === "subgraph" ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const sgId = contextMenu.subgraphId;
                        setContextMenu(null);
                        openInlineLabelForSubgraph(sgId);
                      }}
                    >
                      <Icon name="edit" size={12} />
                      <span>{tx("Edit label")}</span>
                    </button>
                    {Boolean(parseMermaidLayout(source).clusters?.[contextMenu.subgraphId]) && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.contextMenuItem}
                        onClick={() => {
                          const sgId = contextMenu.subgraphId;
                          setContextMenu(null);
                          handleResetSubgraphSize(sgId);
                        }}
                      >
                        <Icon name="refresh" size={12} />
                        <span>{tx("Reset size")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const sgId = contextMenu.subgraphId;
                        setContextMenu(null);
                        handleUngroupSubgraph(sgId);
                      }}
                    >
                      <Icon name="layers" size={12} />
                      <span>{tx("Ungroup")}</span>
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
                      <span>{tx("Delete group")}</span>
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
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const pt = contextMenu.svgPt;
                        setContextMenu(null);
                        handleAddNode("rect", { atPoint: pt, autoEdit: true, textBox: true });
                      }}
                    >
                      <span className={styles.textTriggerGlyph} aria-hidden="true">
                        T
                      </span>
                      <span>{tx("Add text")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.contextMenuItem}
                      onClick={() => {
                        const pt = contextMenu.svgPt;
                        setContextMenu(null);
                        handleAddGroup({ atPoint: pt, autoEdit: true });
                      }}
                    >
                      <Icon name="layers" size={12} />
                      <span>{tx("Add group")}</span>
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

            {/* Inline double-click multi-line label editor:
                - For nodes: true in-place WYSIWYG rich editor sized to the live shape (transparent, renders bold/italic/underline/strike/font/size/color/align live with zero raw tags).
                - For edges & subgraphs: compact multi-line pill editor. */}
            {inlineLabel &&
              (() => {
                if (inlineLabel.kind === "node") {
                  const editingNode = flowchart?.nodes.find((n) => n.id === inlineLabel.id);
                  const ng = geometry?.nodes.find((n) => n.id === inlineLabel.id);
                  const vb = geometry?.viewBox;
                  const cxPct =
                    ng && vb && vb.width > 0 ? clampPct(((ng.box.cx - vb.x) / vb.width) * 100) : inlineLabel.xPct;
                  const cyPct =
                    ng && vb && vb.height > 0 ? clampPct(((ng.box.cy - vb.y) / vb.height) * 100) : inlineLabel.yPct;
                  const minWidthPct = ng && vb && vb.width > 0 ? (ng.box.width / vb.width) * 100 : undefined;
                  const minHeightPct = ng && vb && vb.height > 0 ? (ng.box.height / vb.height) * 100 : undefined;
                  const isTextBox = editingNode?.style?.fill === "none" && editingNode?.style?.stroke === "none";
                  const richStyle: CSSProperties = {
                    fontFamily: editingNode?.style?.fontFamily || "var(--font-ui)",
                    fontSize: editingNode?.style?.fontSize || undefined,
                    fontWeight: editingNode?.style?.fontWeight || undefined,
                    fontStyle: editingNode?.style?.fontStyle || undefined,
                    textDecoration: editingNode?.style?.textDecoration || undefined,
                    textAlign: editingNode?.style?.textAlign ?? "center",
                    color: editingNode?.style?.color || undefined,
                  };
                  return (
                    <div
                      data-mermaid-inline-label=""
                      className={clsx(
                        styles.inlineLabelRichWrap,
                        !ng && styles.inlineLabelRichPending,
                        isTextBox && styles.inlineLabelRichTextBox,
                      )}
                      style={{
                        left: `${cxPct}%`,
                        top: `${cyPct}%`,
                        ...(minWidthPct !== undefined ? { minWidth: `${minWidthPct}%` } : {}),
                        ...(minHeightPct !== undefined ? { minHeight: `${minHeightPct}%` } : {}),
                      }}
                    >
                      <div
                        ref={richInputRef}
                        role="textbox"
                        aria-multiline="true"
                        aria-label={tx("Diagram label")}
                        contentEditable
                        suppressContentEditableWarning
                        spellCheck={false}
                        className={styles.inlineLabelRich}
                        style={richStyle}
                        onInput={(e) => {
                          const nextVal = serializeRichLabelDom(e.currentTarget);
                          setInlineLabelDraft(nextVal);
                          if (inlineLabelActiveRef.current) {
                            inlineLabelActiveRef.current.draft = nextVal;
                          }
                          syncRichSelectionState();
                        }}
                        onKeyUp={syncRichSelectionState}
                        onMouseUp={syncRichSelectionState}
                        onPaste={(e) => {
                          e.preventDefault();
                          const plain = e.clipboardData.getData("text/plain");
                          if (!plain) return;
                          const sel = window.getSelection();
                          if (sel && sel.rangeCount > 0) {
                            const range = sel.getRangeAt(0);
                            range.deleteContents();
                            const textNode = document.createTextNode(plain);
                            range.insertNode(textNode);
                            range.setStartAfter(textNode);
                            range.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(range);
                          }
                          const nextVal = serializeRichLabelDom(e.currentTarget);
                          setInlineLabelDraft(nextVal);
                          if (inlineLabelActiveRef.current) {
                            inlineLabelActiveRef.current.draft = nextVal;
                          }
                          syncRichSelectionState();
                        }}
                        onBlur={(e) => {
                          const nextFocused = e.relatedTarget as HTMLElement | null;
                          if (nextFocused?.closest("[data-mermaid-text-toolbar]")) return;
                          commitInlineLabel();
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Escape") {
                            e.preventDefault();
                            cancelInlineLabel();
                            return;
                          }
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            commitInlineLabel();
                            return;
                          }
                          if ((e.metaKey || e.ctrlKey) && !e.altKey && editingNode) {
                            const lower = e.key.toLowerCase();
                            if (lower === "b" || lower === "i" || lower === "u") {
                              e.preventDefault();
                              applyTextFormatAction({ kind: "nodes", ids: [editingNode.id] }, editingNode.style, lower);
                            }
                          }
                        }}
                      />
                    </div>
                  );
                }

                if (inlineLabel.kind === "subgraph") {
                  const editingSg = flowchart?.subgraphs.find((s) => s.id === inlineLabel.id);
                  const sgg = geometry?.subgraphs.find((s) => s.id === inlineLabel.id);
                  const vb = geometry?.viewBox;
                  const foW =
                    Number.parseFloat(
                      sgg?.element.querySelector("g.cluster-label foreignObject")?.getAttribute("width") ?? "0",
                    ) || 0;
                  const targetSvgW =
                    sgg && vb && vb.width > 0
                      ? Math.min(vb.width, Math.max(140, sgg.box.width - 16, foW + 24))
                      : undefined;
                  const widthPct =
                    targetSvgW !== undefined && vb && vb.width > 0
                      ? Math.min(100, (targetSvgW / vb.width) * 100)
                      : undefined;
                  const rawCxPct =
                    sgg && vb && vb.width > 0 ? ((sgg.box.cx - vb.x) / vb.width) * 100 : inlineLabel.xPct;
                  const cxPct =
                    widthPct !== undefined
                      ? Math.max(widthPct / 2, Math.min(100 - widthPct / 2, rawCxPct))
                      : clampPct(rawCxPct);
                  const topPct =
                    sgg && vb && vb.height > 0
                      ? Math.max(0, Math.min(94, ((sgg.box.y + 4 - vb.y) / vb.height) * 100))
                      : inlineLabel.yPct;
                  const groupRichStyle: CSSProperties = {
                    fontFamily: editingSg?.style?.fontFamily || "var(--font-ui)",
                    fontSize: editingSg?.style?.fontSize || undefined,
                    fontWeight: editingSg?.style?.fontWeight || undefined,
                    fontStyle: editingSg?.style?.fontStyle || undefined,
                    textDecoration: editingSg?.style?.textDecoration || undefined,
                    textAlign: editingSg?.style?.textAlign ?? "center",
                    color: editingSg?.style?.color || undefined,
                  };
                  return (
                    <div
                      data-mermaid-inline-label="subgraph"
                      className={styles.inlineLabelGroupForm}
                      style={{
                        left: `${cxPct}%`,
                        top: `${topPct}%`,
                        ...(widthPct !== undefined ? { width: `${widthPct}%` } : { minWidth: "240px" }),
                      }}
                    >
                      <div
                        ref={richInputRef}
                        role="textbox"
                        aria-multiline="true"
                        aria-label={tx("Diagram label")}
                        contentEditable
                        suppressContentEditableWarning
                        spellCheck={false}
                        className={styles.inlineLabelGroupInput}
                        style={groupRichStyle}
                        onInput={(e) => {
                          const nextVal = serializeRichLabelDom(e.currentTarget);
                          setInlineLabelDraft(nextVal);
                          if (inlineLabelActiveRef.current) {
                            inlineLabelActiveRef.current.draft = nextVal;
                          }
                          syncRichSelectionState();
                        }}
                        onKeyUp={syncRichSelectionState}
                        onMouseUp={syncRichSelectionState}
                        onPaste={(e) => {
                          e.preventDefault();
                          const plain = e.clipboardData.getData("text/plain");
                          if (!plain) return;
                          const sel = window.getSelection();
                          if (sel && sel.rangeCount > 0) {
                            const range = sel.getRangeAt(0);
                            range.deleteContents();
                            const textNode = document.createTextNode(plain);
                            range.insertNode(textNode);
                            range.setStartAfter(textNode);
                            range.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(range);
                          }
                          const nextVal = serializeRichLabelDom(e.currentTarget);
                          setInlineLabelDraft(nextVal);
                          if (inlineLabelActiveRef.current) {
                            inlineLabelActiveRef.current.draft = nextVal;
                          }
                          syncRichSelectionState();
                        }}
                        onBlur={(e) => {
                          const nextFocused = e.relatedTarget as HTMLElement | null;
                          if (nextFocused?.closest("[data-mermaid-text-toolbar]")) return;
                          commitInlineLabel();
                        }}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Escape") {
                            e.preventDefault();
                            cancelInlineLabel();
                            return;
                          }
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            commitInlineLabel();
                            return;
                          }
                          if ((e.metaKey || e.ctrlKey) && !e.altKey && editingSg) {
                            const lower = e.key.toLowerCase();
                            if (lower === "b" || lower === "i" || lower === "u") {
                              e.preventDefault();
                              applyTextFormatAction({ kind: "subgraph", id: editingSg.id }, editingSg.style, lower);
                            }
                          }
                        }}
                      />
                    </div>
                  );
                }

                const longestEdgeLine = Math.max(14, ...inlineLabelDraft.split("\n").map((l) => l.length));
                const edgeWidthPx = Math.min(460, Math.max(150, longestEdgeLine * 7.6 + 28));
                return (
                  <form
                    data-mermaid-inline-label="edge"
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
                      style={{ width: `${edgeWidthPx}px` }}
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
                      onBlur={(e) => {
                        const nextFocused = e.relatedTarget as HTMLElement | null;
                        if (nextFocused?.closest("[data-mermaid-text-toolbar]")) return;
                        commitInlineLabel();
                      }}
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
                );
              })()}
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
              ref={expandedDialogRef}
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
                    {/* Lucidchart Shapes flyout (3×3 grid) */}
                    <div className={styles.railItemWrap} data-mermaid-rail-flyout="">
                      <button
                        type="button"
                        className={clsx(styles.railBtn, activeRailFlyout === "shapes" && styles.toolBtnActive)}
                        aria-label={tx("Insert shape")}
                        title={tx("Shapes")}
                        aria-expanded={activeRailFlyout === "shapes"}
                        aria-haspopup="menu"
                        onClick={() => setActiveRailFlyout((f) => (f === "shapes" ? null : "shapes"))}
                      >
                        <ShapesRailGlyph />
                      </button>
                      {activeRailFlyout === "shapes" && (
                        <div
                          role="menu"
                          aria-label={tx("Shapes")}
                          className={clsx(styles.railFlyout, styles.railShapesFlyout)}
                        >
                          {SHAPE_GROUPS.map((group) => (
                            <div key={group.label} className={styles.shapeGroup}>
                              <span className={styles.shapeGroupTitle}>{tx(group.label)}</span>
                              <div className={styles.shapeGrid}>
                                {group.shapes.map((shape) => (
                                  <button
                                    key={shape}
                                    type="button"
                                    draggable
                                    className={styles.shapeBtn}
                                    aria-label={tx(SHAPE_LABELS[shape])}
                                    title={tx(SHAPE_LABELS[shape])}
                                    onDragStart={handlePaletteDragStart(shape)}
                                    onClick={() => {
                                      handleAddNode(shape);
                                      setActiveRailFlyout(null);
                                    }}
                                  >
                                    <ShapeGlyph shape={shape} />
                                  </button>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Text box tool (`T`) */}
                    <button
                      type="button"
                      draggable
                      className={styles.railBtn}
                      aria-label={tx("Add text")}
                      title={tx("Add text")}
                      onDragStart={handlePaletteDragStart("text")}
                      onClick={() => handleAddNode("rect", { textBox: true })}
                    >
                      <span className={styles.textTriggerGlyph} aria-hidden="true">
                        T
                      </span>
                    </button>

                    {/* Default Line route flyout (`↗` Elbow / Curved / Straight) */}
                    <div className={styles.railItemWrap} data-mermaid-rail-flyout="">
                      <button
                        type="button"
                        className={clsx(styles.railBtn, activeRailFlyout === "line" && styles.toolBtnActive)}
                        aria-label={tx("Default line route")}
                        title={tx("Default line route")}
                        aria-expanded={activeRailFlyout === "line"}
                        aria-haspopup="menu"
                        onClick={() => setActiveRailFlyout((f) => (f === "line" ? null : "line"))}
                      >
                        <RouteGlyph route={defaultEdgeRoute} />
                      </button>
                      {activeRailFlyout === "line" && (
                        <div
                          role="menu"
                          aria-label={tx("Default line route")}
                          className={clsx(styles.railFlyout, styles.railMenuList)}
                        >
                          {(["straight", "elbow", "curved"] as const).map((rt) => (
                            <button
                              key={rt}
                              type="button"
                              role="menuitemradio"
                              aria-checked={defaultEdgeRoute === rt}
                              className={clsx(
                                styles.contextMenuItem,
                                defaultEdgeRoute === rt && styles.railMenuItemActive,
                              )}
                              onClick={() => {
                                setDefaultEdgeRoute(rt);
                                setActiveRailFlyout(null);
                              }}
                            >
                              <RouteGlyph route={rt} />
                              <span>{tx(rt === "straight" ? "Straight" : rt === "elbow" ? "Elbow" : "Curved")}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <span className={styles.paletteSep} />

                    {/* Group container (click to group selection or add group; drag onto canvas to drop a group) */}
                    <button
                      type="button"
                      draggable
                      className={styles.railBtn}
                      aria-label={tx("Group")}
                      title={tx("Group")}
                      onDragStart={handlePaletteDragStart("group")}
                      onClick={() => handleGroupSelection({ autoEdit: true })}
                    >
                      <Icon name="layers" size={14} />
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
