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
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Icon } from "@/ui";
import {
  applyMermaidLayoutToSvg,
  computeSnapGuides,
  extractSvgGeometry,
  type SnapGuide,
  type SvgDiagramGeometry,
  type SvgPoint,
} from "../mermaidLayout";
import { consumeMermaidAutoEdit } from "../mermaidTemplates";
import { MermaidTemplatePicker } from "./MermaidTemplatePicker";
import pickerStyles from "./MermaidTemplatePicker.module.css";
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
  moveNodeToSubgraph,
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
  setFlowchartDirection,
  setFlowchartEdgeLinkStyle,
  setFlowchartEdgeStyle,
  setFlowchartNodeShape,
  setFlowchartNodeStyle,
  wrapNodesInSubgraph,
  writeMermaidLayout,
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

type InlineLabelTarget =
  | { kind: "node"; id: string; xPct: number; yPct: number; initial: string }
  | { kind: "edge"; index: number; xPct: number; yPct: number; initial: string }
  | { kind: "subgraph"; id: string; xPct: number; yPct: number; initial: string };

type DragSession =
  | {
      kind: "moveNodes";
      nodeIds: string[];
      startSvg: SvgPoint;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
      baseGeometry: SvgDiagramGeometry;
      moved: boolean;
      lastDx: number;
      lastDy: number;
    }
  | {
      kind: "connect";
      fromId: string;
      startSvg: SvgPoint;
      currentSvg: SvgPoint;
    }
  | {
      kind: "bendEdge";
      edgeIndex: number;
      initialLayout: ReturnType<typeof parseMermaidLayout>;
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

export function MermaidVisualEditor({
  source,
  mermaidSvg,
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

  const [inlineEditing, setInlineEditing] = useState(() => editable && consumeMermaidAutoEdit(source));
  const [expanded, setExpanded] = useState(false);
  const [showExpandedSource, setShowExpandedSource] = useState(false);
  const [showExpandedTemplates, setShowExpandedTemplates] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<SvgPoint>({ x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);

  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIndex, setSelectedEdgeIndex] = useState<number | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredSubgraphDrop, setHoveredSubgraphDrop] = useState<string | null>(null);
  const [inlineLabel, setInlineLabel] = useState<InlineLabelTarget | null>(null);
  const [inlineLabelDraft, setInlineLabelDraft] = useState("");
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [connectPreview, setConnectPreview] = useState<{ from: SvgPoint; to: SvgPoint } | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  // Structured / fallback selected item editing
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [itemEditDraft, setItemEditDraft] = useState("");
  const [editingItem, setEditingItem] = useState(false);

  const [geometry, setGeometry] = useState<SvgDiagramGeometry | null>(null);
  const inlineSvgHostRef = useRef<HTMLDivElement>(null);
  const expandedSvgHostRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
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
    if (inlineLabel) {
      inlineInputRef.current?.focus();
      inlineInputRef.current?.select();
    }
  }, [inlineLabel]);

  const commitSource = useCallback(
    (next: string) => {
      if (next !== source) onChangeSource(next);
    },
    [onChangeSource, source],
  );

  const openInlineLabelForNode = useCallback(
    (nodeId: string, geom?: SvgDiagramGeometry | null) => {
      const model = parseFlowchart(source);
      const node = model?.nodes.find((n) => n.id === nodeId);
      const g = geom ?? geometry;
      const ng = g?.nodes.find((n) => n.id === nodeId);
      const xPct = ng && g && g.viewBox.width > 0 ? ((ng.box.cx - g.viewBox.x) / g.viewBox.width) * 100 : 50;
      const yPct = ng && g && g.viewBox.height > 0 ? ((ng.box.cy - g.viewBox.y) / g.viewBox.height) * 100 : 50;
      const initial = node?.label ?? nodeId;
      setInlineLabel({ kind: "node", id: nodeId, xPct, yPct, initial });
      setInlineLabelDraft(initial);
    },
    [geometry, source],
  );

  const openInlineLabelForEdge = useCallback(
    (edgeIndex: number) => {
      const edge = flowchart?.edges[edgeIndex];
      const eg = geometry?.edges.find((e) => e.index === edgeIndex);
      const xPct =
        eg && geometry && geometry.viewBox.width > 0
          ? ((eg.mid.x - geometry.viewBox.x) / geometry.viewBox.width) * 100
          : 50;
      const yPct =
        eg && geometry && geometry.viewBox.height > 0
          ? ((eg.mid.y - geometry.viewBox.y) / geometry.viewBox.height) * 100
          : 50;
      const initial = edge?.label ?? "";
      setInlineLabel({ kind: "edge", index: edgeIndex, xPct, yPct, initial });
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
      const initial = sg?.title ?? subgraphId;
      setInlineLabel({ kind: "subgraph", id: subgraphId, xPct, yPct, initial });
      setInlineLabelDraft(initial);
    },
    [flowchart, geometry],
  );

  const commitInlineLabel = useCallback(() => {
    if (!inlineLabel) return;
    if (inlineLabel.kind === "node") {
      commitSource(renameFlowchartNode(source, inlineLabel.id, inlineLabelDraft));
    } else if (inlineLabel.kind === "edge") {
      commitSource(renameFlowchartEdge(source, inlineLabel.index, inlineLabelDraft));
    } else {
      commitSource(renameFlowchartSubgraph(source, inlineLabel.id, inlineLabelDraft));
    }
    setInlineLabel(null);
  }, [commitSource, inlineLabel, inlineLabelDraft, source]);

  const handleAddNode = useCallback(
    (shape: FlowchartNodeShape = "rect", dropOffset?: [number, number]) => {
      const { source: next, nodeId } = addFlowchartNode(source, { shape });
      let finalSource = next;
      if (dropOffset && (dropOffset[0] !== 0 || dropOffset[1] !== 0)) {
        const layout = parseMermaidLayout(next);
        layout.nodes[nodeId] = dropOffset;
        finalSource = writeMermaidLayout(next, layout);
      }
      commitSource(finalSource);
      setSelectedNodeIds([nodeId]);
      setSelectedEdgeIndex(null);
    },
    [commitSource, source],
  );

  const handleDeleteSelection = useCallback(() => {
    if (kind.mode === "flowchart") {
      if (activeSelectedNodeIds.length > 0) {
        commitSource(deleteFlowchartNodes(source, activeSelectedNodeIds));
        setSelectedNodeIds([]);
      } else if (activeSelectedEdgeIndex !== null) {
        commitSource(deleteFlowchartEdge(source, activeSelectedEdgeIndex));
        setSelectedEdgeIndex(null);
      }
    } else if (kind.mode === "structured" && selectedItemId) {
      commitSource(deleteStructuredItem(source, selectedItemId));
      setSelectedItemId(null);
      setEditingItem(false);
    }
  }, [activeSelectedEdgeIndex, activeSelectedNodeIds, commitSource, kind.mode, selectedItemId, source]);

  const handleDuplicateSelection = useCallback(() => {
    if (kind.mode !== "flowchart" || activeSelectedNodeIds.length === 0) return;
    const { source: next, newIds } = duplicateFlowchartNodes(source, activeSelectedNodeIds);
    commitSource(next);
    setSelectedNodeIds(newIds);
  }, [activeSelectedNodeIds, commitSource, kind.mode, source]);

  const handleWrapSubgraph = useCallback(() => {
    if (kind.mode !== "flowchart" || !flowchart) return;
    const ids = activeSelectedNodeIds.length > 0 ? activeSelectedNodeIds : flowchart.nodes.slice(0, 1).map((n) => n.id);
    if (ids.length === 0) return;
    commitSource(wrapNodesInSubgraph(source, ids, tx("Group")));
  }, [activeSelectedNodeIds, commitSource, flowchart, kind.mode, source]);

  const handleResetAutoLayout = useCallback(() => {
    commitSource(clearMermaidLayout(source));
  }, [commitSource, source]);

  // Unified keyboard handler: forwards Cmd/Ctrl+Z/Shift+Z to TipTap history, Delete, Cmd+D, Escape.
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
        if (lower === "d" && isVisualActive && kind.mode === "flowchart" && selectedNodeIds.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          handleDuplicateSelection();
          return;
        }
      }

      if (inTextInput) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (inlineLabel) {
          setInlineLabel(null);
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

      if ((e.key === "Backspace" || e.key === "Delete") && isVisualActive) {
        if (selectedNodeIds.length > 0 || selectedEdgeIndex !== null || selectedItemId) {
          e.preventDefault();
          e.stopPropagation();
          handleDeleteSelection();
        }
      }
    },
    [
      expanded,
      handleDeleteSelection,
      handleDuplicateSelection,
      inlineEditing,
      inlineLabel,
      isVisualActive,
      kind.mode,
      onRedo,
      onUndo,
      selectedEdgeIndex,
      selectedItemId,
      selectedNodeIds.length,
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

  // Direct SVG overlay pointer handlers (node drag, connect port, edge bend, marquee, pan)
  const handleOverlayPointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (!isVisualActive || kind.mode !== "flowchart" || !geometry) return;
      const svg = getActiveSvg();
      if (!svg) return;

      if (panMode || e.button === 1) {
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

      // 1. Port handle drag -> create edge
      const portFrom = target.getAttribute("data-port-node");
      if (portFrom) {
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragRef.current = { kind: "connect", fromId: portFrom, startSvg: pt, currentSvg: pt };
        setConnectPreview({ from: pt, to: pt });
        return;
      }

      // 2. Edge bend handle drag
      const bendAttr = target.getAttribute("data-bend-edge");
      if (bendAttr !== null) {
        const edgeIndex = Number.parseInt(bendAttr, 10);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.setPointerCapture?.(e.pointerId);
          dragRef.current = {
            kind: "bendEdge",
            edgeIndex,
            initialLayout: parseMermaidLayout(source),
            currentSvg: pt,
            moved: false,
          };
          return;
        }
      }

      // 3. Node click / drag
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
        setInlineLabel(null);
        dragRef.current = {
          kind: "moveNodes",
          nodeIds: nextSelection.length > 0 ? nextSelection : [nodeId],
          startSvg: pt,
          initialLayout: parseMermaidLayout(source),
          baseGeometry: geometry,
          moved: false,
          lastDx: 0,
          lastDy: 0,
        };
        return;
      }

      // 4. Edge click
      const edgeAttr = target.getAttribute("data-hit-edge");
      if (edgeAttr !== null) {
        const edgeIndex = Number.parseInt(edgeAttr, 10);
        if (!Number.isNaN(edgeIndex)) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedEdgeIndex(edgeIndex);
          setSelectedNodeIds([]);
          setInlineLabel(null);
          return;
        }
      }

      // 5. Empty background -> start marquee selection
      setSelectedNodeIds([]);
      setSelectedEdgeIndex(null);
      setInlineLabel(null);
      dragRef.current = { kind: "marquee", startSvg: pt, currentSvg: pt, captured: false };
    },
    [geometry, getActiveSvg, isVisualActive, kind.mode, pan.x, pan.y, panMode, selectedNodeIds, source],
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

        // Live 60fps DOM preview without re-running Mermaid.
        if (svg) {
          const previewLayout = {
            nodes: { ...drag.initialLayout.nodes },
            ...(drag.initialLayout.edges ? { edges: { ...drag.initialLayout.edges } } : {}),
          };
          for (const id of drag.nodeIds) {
            const prev = drag.initialLayout.nodes[id] ?? [0, 0];
            previewLayout.nodes[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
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
        setConnectPreview({ from: drag.startSvg, to: pt });
        return;
      }

      if (drag.kind === "bendEdge") {
        drag.currentSvg = pt;
        drag.moved = true;
        if (svg) {
          const previewLayout = {
            nodes: { ...drag.initialLayout.nodes },
            edges: {
              ...(drag.initialLayout.edges ?? {}),
              [String(drag.edgeIndex)]: [Math.round(pt.x), Math.round(pt.y)] as [number, number],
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
      setMarqueeRect(null);
      setHoveredSubgraphDrop(null);
      if (!drag || !geometry) return;

      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);

      if (drag.kind === "moveNodes" && drag.moved) {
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
        const nextLayout = {
          nodes: { ...drag.initialLayout.nodes },
          ...(drag.initialLayout.edges ? { edges: { ...drag.initialLayout.edges } } : {}),
        };
        for (const id of drag.nodeIds) {
          const prev = drag.initialLayout.nodes[id] ?? [0, 0];
          nextLayout.nodes[id] = [prev[0] + drag.lastDx, prev[1] + drag.lastDy];
        }
        commitSource(writeMermaidLayout(source, nextLayout));
        return;
      }

      if (drag.kind === "connect") {
        const dist = Math.hypot(pt.x - drag.startSvg.x, pt.y - drag.startSvg.y);
        if (dist < 8) return;
        const targetNode = geometry.nodes.find((n) => n.id !== drag.fromId && pointInBox(pt, n.box));
        if (targetNode) {
          commitSource(addFlowchartEdge(source, drag.fromId, targetNode.id));
        } else {
          // Drop on empty canvas -> spawn connected child node.
          const { source: withNode, nodeId } = addFlowchartNode(source, { label: tx("New node") });
          const withEdge = addFlowchartEdge(withNode, drag.fromId, nodeId);
          commitSource(withEdge);
          setSelectedNodeIds([nodeId]);
          setSelectedEdgeIndex(null);
        }
        return;
      }

      if (drag.kind === "bendEdge" && drag.moved) {
        const nextLayout = {
          nodes: { ...drag.initialLayout.nodes },
          edges: {
            ...(drag.initialLayout.edges ?? {}),
            [String(drag.edgeIndex)]: [Math.round(drag.currentSvg.x), Math.round(drag.currentSvg.y)] as [
              number,
              number,
            ],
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
    [commitSource, flowchart, geometry, source],
  );

  const handleOverlayDoubleClick = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      if (!isVisualActive || kind.mode !== "flowchart" || !geometry) return;
      const target = e.target as Element;
      const pt = clientToSvgPoint(e.currentTarget, e.clientX, e.clientY, geometry.viewBox);
      const nodeId =
        target.getAttribute("data-hit-node") ?? geometry.nodes.find((n) => pointInBox(pt, n.box))?.id ?? null;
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
      // Double-click empty canvas -> create a new node.
      e.preventDefault();
      e.stopPropagation();
      handleAddNode("rect");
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

  // Palette HTML5 drag-and-drop onto expanded canvas
  const handlePaletteDragStart = (shape: FlowchartNodeShape) => (e: ReactDragEvent) => {
    e.dataTransfer.setData("application/x-openidea-mermaid-shape", shape);
    e.dataTransfer.effectAllowed = "copy";
  };

  const handleCanvasDrop = (e: ReactDragEvent) => {
    const shape = e.dataTransfer.getData("application/x-openidea-mermaid-shape") as FlowchartNodeShape;
    if (!shape || !FLOWCHART_SHAPES.includes(shape)) return;
    e.preventDefault();
    handleAddNode(shape);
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

  const renderInspector = () => {
    if (!isVisualActive || kind.mode !== "flowchart") return null;

    if (primaryNode) {
      const borderMode = primaryNode.style?.strokeDasharray
        ? "dashed"
        : primaryNode.style?.strokeWidth === "3px"
          ? "thick"
          : "solid";
      return (
        <div
          className={styles.inspector}
          data-mermaid-inspector="node"
          role="region"
          aria-label={tx("Node properties")}
        >
          <div className={styles.inspectorSection}>
            <span className={styles.inspectorLabel}>{tx("Shape")}</span>
            {FLOWCHART_SHAPES.map((shape) => (
              <button
                key={shape}
                type="button"
                className={styles.shapeBtn}
                aria-label={tx(SHAPE_LABELS[shape])}
                title={tx(SHAPE_LABELS[shape])}
                aria-pressed={primaryNode.shape === shape}
                onClick={() => applyShapeToSelectedNodes(shape)}
              >
                <ShapeGlyph shape={shape} />
              </button>
            ))}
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
      const hasCustomBend = Boolean(parseMermaidLayout(source).edges?.[String(selectedEdge.index)]);
      return (
        <div
          className={styles.inspector}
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
            {hasCustomBend && (
              <button
                type="button"
                className={styles.toolBtn}
                onClick={() => {
                  const layout = parseMermaidLayout(source);
                  if (layout.edges) delete layout.edges[String(selectedEdge.index)];
                  commitSource(writeMermaidLayout(source, layout));
                }}
              >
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

  const renderToolbar = (inExpanded: boolean) => (
    <div className={styles.toolbar} role="toolbar" aria-label={tx("Diagram editor")}>
      {kind.mode === "flowchart" && flowchart && (
        <>
          <button type="button" className={styles.toolBtn} onClick={() => handleAddNode("rect")}>
            <Icon name="plus" size={12} />
            <span>{tx("Add node")}</span>
          </button>
          <button type="button" className={styles.toolBtn} onClick={handleWrapSubgraph}>
            <Icon name="layers" size={12} />
            <span>{tx("Subgraph")}</span>
          </button>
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

      {inExpanded && (
        <button
          type="button"
          className={clsx(styles.toolBtn, panMode && styles.toolBtnActive)}
          aria-pressed={panMode}
          onClick={() => setPanMode((v) => !v)}
        >
          <span>{tx("Pan")}</span>
        </button>
      )}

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

      {inExpanded ? (
        <>
          {editable && (
            <div className={pickerStyles.starterPopoverAnchor}>
              <button
                type="button"
                className={clsx(styles.toolBtn, showExpandedTemplates && styles.toolBtnActive)}
                aria-expanded={showExpandedTemplates}
                onClick={() => setShowExpandedTemplates((v) => !v)}
              >
                <Icon name="hierarchy" size={12} />
                <span>{tx("Templates")}</span>
              </button>
              {showExpandedTemplates && (
                <div className={pickerStyles.floatingPickerRight}>
                  <MermaidTemplatePicker
                    ariaLabel={tx("Choose diagram template")}
                    onSelect={(tpl) => {
                      commitSource(tpl.source);
                      setSelectedNodeIds([]);
                      setSelectedEdgeIndex(null);
                      setSelectedItemId(null);
                      setInlineLabel(null);
                      setShowExpandedTemplates(false);
                    }}
                    onClose={() => setShowExpandedTemplates(false)}
                  />
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            className={clsx(styles.toolBtn, showExpandedSource && styles.toolBtnActive)}
            aria-pressed={showExpandedSource}
            onClick={() => setShowExpandedSource((v) => !v)}
          >
            <Icon name="edit" size={12} />
            <span>{tx("Code")}</span>
          </button>
          <button
            type="button"
            className={clsx(styles.toolBtn, styles.toolBtnPrimary)}
            onClick={() => {
              setShowExpandedTemplates(false);
              setExpanded(false);
              expandedCloseFocusRef.current?.focus();
            }}
          >
            <span>{tx("Done")}</span>
          </button>
        </>
      ) : (
        <>
          <button type="button" className={styles.toolBtn} onClick={onToggleSource}>
            <Icon name="edit" size={12} />
            <span>{editingSource ? tx("Hide source") : tx("Code")}</span>
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={tx("Expand diagram")}
            title={tx("Expand diagram")}
            onClick={() => setExpanded(true)}
          >
            <Icon name="fullscreen" size={12} />
          </button>
          <button
            type="button"
            className={clsx(styles.toolBtn, styles.toolBtnPrimary)}
            onClick={() => {
              setInlineEditing(false);
              setSelectedNodeIds([]);
              setSelectedEdgeIndex(null);
              setInlineLabel(null);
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
    const stageTransform =
      zoom !== 1 || pan.x !== 0 || pan.y !== 0
        ? { transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }
        : undefined;

    return (
      <div
        data-mermaid-viewport=""
        className={clsx(
          styles.viewport,
          (inExpanded || isVisualActive) && styles.viewportGrid,
          inExpanded && styles.expandedViewport,
          panMode && styles.viewportPanning,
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
          <div className={styles.stageWrap} style={stageTransform}>
            <div
              ref={hostRef}
              data-md-mermaid-preview=""
              className={clsx(styles.svgHost, mermaidError && styles.svgHostDimmed)}
              dangerouslySetInnerHTML={mermaidMarkup}
            />
            {showOverlay && geometry && (
              <svg
                className={styles.overlaySvg}
                viewBox={`${geometry.viewBox.x} ${geometry.viewBox.y} ${geometry.viewBox.width} ${geometry.viewBox.height}`}
                data-mermaid-overlay=""
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                onDoubleClick={handleOverlayDoubleClick}
              >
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

                {/* Edge hit targets + selection highlight + bend handle */}
                {geometry.edges.map((edge) => {
                  const d = `M ${edge.start.x} ${edge.start.y} Q ${edge.control.x} ${edge.control.y} ${edge.end.x} ${edge.end.y}`;
                  const isSelected = selectedEdgeIndex === edge.index;
                  return (
                    <g key={edge.index}>
                      <path d={d} className={styles.edgeHit} data-hit-edge={String(edge.index)} />
                      {isSelected && (
                        <>
                          <path d={d} className={styles.edgeSelectedPath} />
                          <circle
                            cx={edge.control.x}
                            cy={edge.control.y}
                            r={6}
                            className={styles.bendHandle}
                            data-bend-edge={String(edge.index)}
                          />
                        </>
                      )}
                    </g>
                  );
                })}

                {/* Node hit boxes + 4 port handles on hover/selection */}
                {geometry.nodes.map((node) => {
                  const isSelected = activeSelectedNodeIds.includes(node.id);
                  const showPorts = isSelected || hoveredNodeId === node.id;
                  const ports: Array<{ side: string; x: number; y: number }> = [
                    { side: "n", x: node.box.cx, y: node.box.y },
                    { side: "e", x: node.box.x + node.box.width, y: node.box.cy },
                    { side: "s", x: node.box.cx, y: node.box.y + node.box.height },
                    { side: "w", x: node.box.x, y: node.box.cy },
                  ];
                  return (
                    <g
                      key={node.id}
                      onPointerEnter={() => setHoveredNodeId(node.id)}
                      onPointerLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                    >
                      <rect
                        x={node.box.x - 2}
                        y={node.box.y - 2}
                        width={node.box.width + 4}
                        height={node.box.height + 4}
                        rx={4}
                        data-hit-node={node.id}
                        className={clsx(styles.nodeHit, isSelected && styles.nodeHitSelected)}
                      />
                      {showPorts &&
                        ports.map((p) => (
                          <circle
                            key={p.side}
                            cx={p.x}
                            cy={p.y}
                            r={4.5}
                            className={styles.portHandle}
                            data-port-node={node.id}
                          />
                        ))}
                    </g>
                  );
                })}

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

                {/* Live connect preview */}
                {connectPreview && (
                  <line
                    x1={connectPreview.from.x}
                    y1={connectPreview.from.y}
                    x2={connectPreview.to.x}
                    y2={connectPreview.to.y}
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

            {/* Inline double-click label editor */}
            {inlineLabel && (
              <form
                className={styles.inlineLabelForm}
                style={{ left: `${inlineLabel.xPct}%`, top: `${inlineLabel.yPct}%` }}
                onSubmit={(e) => {
                  e.preventDefault();
                  commitInlineLabel();
                }}
              >
                <input
                  ref={inlineInputRef}
                  type="text"
                  className={styles.inlineLabelInput}
                  aria-label={tx("Diagram label")}
                  value={inlineLabelDraft}
                  onChange={(e) => setInlineLabelDraft(e.target.value)}
                  onBlur={commitInlineLabel}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setInlineLabel(null);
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
          <button type="button" className={styles.toolBtn} onClick={onToggleSource}>
            <span>{editingSource ? tx("Hide source") : tx("Code")}</span>
          </button>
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
      {!expanded && renderInspector()}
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
                  </div>
                )}

                <div className={styles.expandedCanvasWrap}>
                  {renderCanvasContent(expandedSvgHostRef, true)}
                  {mermaidError && (
                    <div className={styles.errorBanner} role="alert">
                      {mermaidError}
                    </div>
                  )}
                  {renderInspector()}
                  {renderStructuredOrFallbackStrip()}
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
