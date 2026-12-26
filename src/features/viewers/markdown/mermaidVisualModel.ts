/**
 * Pure parser, surgical source rewriter, and trailing `%% openidea-layout:` codec
 * for visual Mermaid diagram editing in Markdown Live Preview.
 *
 * Design rules:
 * - Never re-serialize untouched lines, comments, directives, or `classDef`s.
 * - No regex lookbehind assertions (Safari 15.4 WebKit compatibility).
 * - All mutations return clean, valid Mermaid text under standard GFM fences.
 */

export type MermaidDiagramMode = "flowchart" | "structured" | "fallback";

export type MermaidDiagramSubtype =
  | "flowchart"
  | "sequence"
  | "state"
  | "class"
  | "er"
  | "pie"
  | "gantt"
  | "timeline"
  | "journey"
  | "other";

export interface MermaidDiagramKind {
  mode: MermaidDiagramMode;
  subtype: MermaidDiagramSubtype;
  supportsItemLabels: boolean;
}

export type FlowchartDirection = "TD" | "TB" | "LR" | "RL" | "BT";

export type FlowchartNodeShape =
  | "rect"
  | "rounded"
  | "stadium"
  | "diamond"
  | "cylinder"
  | "hexagon"
  | "circle"
  | "subroutine"
  | "parallelogram";

export type FlowchartEdgeLineStyle = "solid" | "dashed" | "thick" | "invisible";

export type FlowchartEdgeArrowhead = "arrow" | "bidirectional" | "open" | "circle" | "cross";

export interface FlowchartNodeStyle {
  fill?: string;
  stroke?: string;
  color?: string;
  strokeWidth?: string;
  strokeDasharray?: string;
}

export interface FlowchartEdgeLinkStyle {
  stroke?: string;
  strokeWidth?: string;
}

export interface FlowchartNode {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  explicitShape: boolean;
  lineIndex: number;
  startCol: number;
  endCol: number;
  subgraphId: string | null;
  style?: FlowchartNodeStyle;
  styleLineIndex?: number;
}

export interface FlowchartEdge {
  index: number;
  from: string;
  to: string;
  label: string;
  lineStyle: FlowchartEdgeLineStyle;
  arrowhead: FlowchartEdgeArrowhead;
  lineIndex: number;
  opStartCol: number;
  opEndCol: number;
  linkStyle?: FlowchartEdgeLinkStyle;
  linkStyleLineIndex?: number;
}

export interface FlowchartSubgraph {
  id: string;
  title: string;
  startLine: number;
  endLine: number;
  parentId: string | null;
  nodeIds: string[];
}

export interface FlowchartModel {
  keyword: "flowchart" | "graph";
  direction: FlowchartDirection;
  headerLineIndex: number;
  nodes: FlowchartNode[];
  edges: FlowchartEdge[];
  subgraphs: FlowchartSubgraph[];
}

export type EdgePortSide = "n" | "e" | "s" | "w";

export type EdgeRouteStyle = "auto" | "straight" | "curved" | "elbow";

export interface MermaidEdgeLayout {
  route?: Exclude<EdgeRouteStyle, "auto">;
  bend?: [number, number];
  fromPort?: EdgePortSide;
  toPort?: EdgePortSide;
}

export type MermaidEdgeLayoutEntry = [number, number] | MermaidEdgeLayout;

export interface MermaidLayoutData {
  nodes: Record<string, [number, number]>;
  /** Absolute SVG-root center coordinates pinning nodes across topology changes (connect, rewire, reverse, edge delete). */
  pos?: Record<string, [number, number]>;
  edges?: Record<string, MermaidEdgeLayoutEntry>;
}

export interface StructuredItem {
  id: string;
  kind: "participant" | "message" | "state" | "transition" | "class" | "entity" | "relation";
  label: string;
  from?: string;
  to?: string;
  lineIndex: number;
  messageIndex?: number;
}

export interface FallbackLabelItem {
  id: string;
  kind: "title" | "item";
  label: string;
  lineIndex: number;
}

export const LAYOUT_COMMENT_PREFIX = "%% openidea-layout:";

const SHAPE_DELIMITERS: Record<FlowchartNodeShape, [string, string]> = {
  rect: ["[", "]"],
  rounded: ["(", ")"],
  stadium: ["([", "])"],
  diamond: ["{", "}"],
  cylinder: ["[(", ")]"],
  hexagon: ["{{", "}}"],
  circle: ["((", "))"],
  subroutine: ["[[", "]]"],
  parallelogram: ["[/", "/]"],
};

/** Ordered longest-first so two-character delimiters match before single-character ones. */
const SHAPE_MATCH_ORDER: ReadonlyArray<{ shape: FlowchartNodeShape; open: string; close: string }> = [
  { shape: "stadium", open: "([", close: "])" },
  { shape: "cylinder", open: "[(", close: ")]" },
  { shape: "hexagon", open: "{{", close: "}}" },
  { shape: "circle", open: "((", close: "))" },
  { shape: "subroutine", open: "[[", close: "]]" },
  { shape: "parallelogram", open: "[/", close: "/]" },
  { shape: "rect", open: "[", close: "]" },
  { shape: "rounded", open: "(", close: ")" },
  { shape: "diamond", open: "{", close: "}" },
];

export const FLOWCHART_SHAPES: readonly FlowchartNodeShape[] = [
  "rect",
  "rounded",
  "stadium",
  "diamond",
  "cylinder",
  "hexagon",
  "circle",
  "subroutine",
  "parallelogram",
];

// ---------------------------------------------------------------------------
// Diagram kind detection
// ---------------------------------------------------------------------------

function firstDirectiveLine(source: string): { line: string; index: number } | null {
  const lines = source.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  // Skip optional YAML front matter (`--- ... ---`).
  if (i < lines.length && lines[i]!.trim() === "---") {
    i++;
    while (i < lines.length && lines[i]!.trim() !== "---") i++;
    if (i < lines.length) i++;
  }
  for (; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;
    return { line: trimmed, index: i };
  }
  return null;
}

export function detectMermaidDiagramKind(source: string): MermaidDiagramKind {
  const first = firstDirectiveLine(source);
  if (!first) return { mode: "fallback", subtype: "other", supportsItemLabels: false };
  const token = first.line.split(/\s+/)[0] ?? "";
  if (token === "flowchart" || token === "graph") {
    return { mode: "flowchart", subtype: "flowchart", supportsItemLabels: true };
  }
  if (token === "sequenceDiagram") {
    return { mode: "structured", subtype: "sequence", supportsItemLabels: true };
  }
  if (token === "stateDiagram" || token === "stateDiagram-v2") {
    return { mode: "structured", subtype: "state", supportsItemLabels: true };
  }
  if (token === "classDiagram" || token === "classDiagram-v2") {
    return { mode: "structured", subtype: "class", supportsItemLabels: true };
  }
  if (token === "erDiagram") {
    return { mode: "structured", subtype: "er", supportsItemLabels: true };
  }
  if (token === "pie") {
    return { mode: "fallback", subtype: "pie", supportsItemLabels: true };
  }
  if (token === "gantt") {
    return { mode: "fallback", subtype: "gantt", supportsItemLabels: true };
  }
  if (token === "timeline") {
    return { mode: "fallback", subtype: "timeline", supportsItemLabels: true };
  }
  if (token === "journey") {
    return { mode: "fallback", subtype: "journey", supportsItemLabels: true };
  }
  return { mode: "fallback", subtype: "other", supportsItemLabels: false };
}

// ---------------------------------------------------------------------------
// `%% openidea-layout:` comment codec
// ---------------------------------------------------------------------------

function normalizePoint(raw: unknown): [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const x = Number(raw[0]);
  const y = Number(raw[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [Math.round(x), Math.round(y)];
}

function isPortSide(raw: unknown): raw is EdgePortSide {
  return raw === "n" || raw === "e" || raw === "s" || raw === "w";
}

function isCustomRoute(raw: unknown): raw is Exclude<EdgeRouteStyle, "auto"> {
  return raw === "straight" || raw === "curved" || raw === "elbow";
}

export function normalizeEdgeLayout(raw: unknown): MermaidEdgeLayout | null {
  const legacyPt = normalizePoint(raw);
  if (legacyPt) return { route: "curved", bend: legacyPt };
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const out: MermaidEdgeLayout = {};
  if (isCustomRoute(obj.route)) out.route = obj.route;
  const bend = normalizePoint(obj.bend);
  if (bend) out.bend = bend;
  if (isPortSide(obj.fromPort)) out.fromPort = obj.fromPort;
  if (isPortSide(obj.toPort)) out.toPort = obj.toPort;
  if (!out.route && !out.bend && !out.fromPort && !out.toPort) return null;
  return out;
}

function serializeEdgeLayout(raw: MermaidEdgeLayoutEntry): MermaidEdgeLayoutEntry | null {
  const norm = normalizeEdgeLayout(raw);
  if (!norm) return null;
  // Compact tuple form when only a curved bend point is set (preserves legacy layout format).
  if (norm.bend && !norm.fromPort && !norm.toPort && (!norm.route || norm.route === "curved")) {
    return norm.bend;
  }
  const compact: MermaidEdgeLayout = {};
  if (norm.route) compact.route = norm.route;
  if (norm.bend) compact.bend = norm.bend;
  if (norm.fromPort) compact.fromPort = norm.fromPort;
  if (norm.toPort) compact.toPort = norm.toPort;
  return compact;
}

export function parseMermaidLayout(source: string): MermaidLayoutData {
  const lines = source.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith(LAYOUT_COMMENT_PREFIX)) continue;
    const jsonPart = trimmed.slice(LAYOUT_COMMENT_PREFIX.length).trim();
    try {
      const parsed = JSON.parse(jsonPart) as {
        nodes?: Record<string, unknown>;
        pos?: Record<string, unknown>;
        edges?: Record<string, unknown>;
      };
      const nodes: Record<string, [number, number]> = {};
      if (parsed && typeof parsed.nodes === "object" && parsed.nodes !== null) {
        for (const [k, v] of Object.entries(parsed.nodes)) {
          const pt = normalizePoint(v);
          if (pt && (pt[0] !== 0 || pt[1] !== 0)) nodes[k] = pt;
        }
      }
      const pos: Record<string, [number, number]> = {};
      if (parsed && typeof parsed.pos === "object" && parsed.pos !== null) {
        for (const [k, v] of Object.entries(parsed.pos)) {
          const pt = normalizePoint(v);
          if (pt) pos[k] = pt;
        }
      }
      const edges: Record<string, MermaidEdgeLayoutEntry> = {};
      if (parsed && typeof parsed.edges === "object" && parsed.edges !== null) {
        for (const [k, v] of Object.entries(parsed.edges)) {
          const entry = serializeEdgeLayout(v as MermaidEdgeLayoutEntry);
          if (entry) edges[k] = entry;
        }
      }
      return {
        nodes,
        ...(Object.keys(pos).length > 0 ? { pos } : {}),
        ...(Object.keys(edges).length > 0 ? { edges } : {}),
      };
    } catch {
      return { nodes: {} };
    }
  }
  return { nodes: {} };
}

export function hasMermaidLayout(source: string): boolean {
  const layout = parseMermaidLayout(source);
  return (
    Object.keys(layout.nodes).length > 0 ||
    (layout.pos ? Object.keys(layout.pos).length > 0 : false) ||
    (layout.edges ? Object.keys(layout.edges).length > 0 : false)
  );
}

export function clearMermaidLayout(source: string): string {
  const lines = source.split("\n");
  const filtered = lines.filter((line) => !line.trim().startsWith(LAYOUT_COMMENT_PREFIX));
  return filtered.join("\n");
}

export function writeMermaidLayout(source: string, layout: MermaidLayoutData): string {
  const nodes: Record<string, [number, number]> = {};
  for (const [id, pt] of Object.entries(layout.nodes)) {
    const clean = normalizePoint(pt);
    if (clean && (clean[0] !== 0 || clean[1] !== 0)) nodes[id] = clean;
  }
  const pos: Record<string, [number, number]> = {};
  if (layout.pos) {
    for (const [id, pt] of Object.entries(layout.pos)) {
      const clean = normalizePoint(pt);
      if (clean) pos[id] = clean;
    }
  }
  const edges: Record<string, MermaidEdgeLayoutEntry> = {};
  if (layout.edges) {
    for (const [idx, raw] of Object.entries(layout.edges)) {
      const clean = serializeEdgeLayout(raw);
      if (clean) edges[idx] = clean;
    }
  }
  const hasNodes = Object.keys(nodes).length > 0;
  const hasPos = Object.keys(pos).length > 0;
  const hasEdges = Object.keys(edges).length > 0;
  if (!hasNodes && !hasPos && !hasEdges) return clearMermaidLayout(source);

  const payload: MermaidLayoutData = {
    nodes,
    ...(hasPos ? { pos } : {}),
    ...(hasEdges ? { edges } : {}),
  };
  const commentLine = `${LAYOUT_COMMENT_PREFIX} ${JSON.stringify(payload)}`;
  const lines = source.split("\n");
  const existingIdx = lines.findIndex((line) => line.trim().startsWith(LAYOUT_COMMENT_PREFIX));
  if (existingIdx !== -1) {
    const indentMatch = lines[existingIdx]!.match(/^(\s*)/);
    lines[existingIdx] = `${indentMatch ? indentMatch[1] : ""}${commentLine}`;
    return lines.join("\n");
  }
  const cleaned = lines.filter((line) => !line.trim().startsWith(LAYOUT_COMMENT_PREFIX));
  // Keep a clean newline if source ended with blank line.
  const trailingBlank = cleaned.length > 0 && cleaned[cleaned.length - 1] === "";
  if (trailingBlank) {
    cleaned.splice(cleaned.length - 1, 0, commentLine);
  } else {
    cleaned.push(commentLine);
  }
  return cleaned.join("\n");
}

// ---------------------------------------------------------------------------
// Flowchart parser helpers
// ---------------------------------------------------------------------------

function isIdentStart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch);
}

function stripOptionalQuotes(label: string): string {
  const t = label.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"');
  }
  return t;
}

export function mermaidLabelToEditableText(label: string): string {
  return label
    .replace(/\r\n?/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/\\n/g, "\n");
}

export function editableTextToMermaidLabel(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => line.trimEnd())
    .join("<br/>");
}

export function formatFlowchartLabel(label: string, shape: FlowchartNodeShape): string {
  const trimmed = editableTextToMermaidLabel(label);
  const [open, close] = SHAPE_DELIMITERS[shape];
  // Quote labels containing delimiters, arrows, pipes, or leading/trailing syntax chars.
  const needsQuotes =
    trimmed === "" ||
    /[[\](){}|<>";#]/.test(trimmed) ||
    trimmed.includes("--") ||
    trimmed.includes("==") ||
    trimmed.includes("-.") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/");
  const safe = needsQuotes ? `"${trimmed.replace(/"/g, '\\"')}"` : trimmed;
  return `${open}${safe}${close}`;
}

export function formatFlowchartNodeToken(id: string, label: string, shape: FlowchartNodeShape): string {
  return `${id}${formatFlowchartLabel(label, shape)}`;
}

interface ParsedNodeToken {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  explicitShape: boolean;
  startCol: number;
  endCol: number;
}

function readNodeTokenAt(line: string, start: number): ParsedNodeToken | null {
  let i = start;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= line.length || !isIdentStart(line[i]!)) return null;
  const idStart = i;
  while (i < line.length && isIdentChar(line[i]!)) {
    // Stop before edge operator dashes (`--`, `-.`, `->`).
    if (line[i] === "-") {
      const next = line[i + 1];
      if (next === "-" || next === "." || next === ">") break;
    }
    i++;
  }
  const id = line.slice(idStart, i);
  if (!id) return null;

  // Check for shape delimiter immediately following the identifier.
  for (const entry of SHAPE_MATCH_ORDER) {
    if (!line.startsWith(entry.open, i)) continue;
    const bodyStart = i + entry.open.length;
    let j = bodyStart;
    let inQuotes = false;
    while (j < line.length) {
      const ch = line[j]!;
      if (ch === '"' && line[j - 1] !== "\\") {
        inQuotes = !inQuotes;
        j++;
        continue;
      }
      if (!inQuotes && line.startsWith(entry.close, j)) {
        const rawLabel = line.slice(bodyStart, j);
        const endCol = j + entry.close.length;
        // Skip optional `:::className` suffix attached to the node token.
        return {
          id,
          label: stripOptionalQuotes(rawLabel),
          shape: entry.shape,
          explicitShape: true,
          startCol: idStart,
          endCol,
        };
      }
      j++;
    }
  }

  return {
    id,
    label: id,
    shape: "rect",
    explicitShape: false,
    startCol: idStart,
    endCol: i,
  };
}

interface ParsedEdgeOperator {
  lineStyle: FlowchartEdgeLineStyle;
  arrowhead: FlowchartEdgeArrowhead;
  label: string;
  startCol: number;
  endCol: number;
}

function classifyEdgeToken(rawOp: string): {
  lineStyle: FlowchartEdgeLineStyle;
  arrowhead: FlowchartEdgeArrowhead;
} | null {
  const op = rawOp.trim();
  if (/^~{3,}$/.test(op)) return { lineStyle: "invisible", arrowhead: "open" };
  // Dashed
  if (/^<-\.+-+>$/.test(op) || /^<-\.+>$/.test(op)) return { lineStyle: "dashed", arrowhead: "bidirectional" };
  if (/^-\.+-+>$/.test(op) || /^-\.+>$/.test(op)) return { lineStyle: "dashed", arrowhead: "arrow" };
  if (/^-\.+-*o$/.test(op)) return { lineStyle: "dashed", arrowhead: "circle" };
  if (/^-\.+-*x$/.test(op)) return { lineStyle: "dashed", arrowhead: "cross" };
  if (/^-\.+-*$/.test(op)) return { lineStyle: "dashed", arrowhead: "open" };
  // Thick
  if (/^<=+>$/.test(op)) return { lineStyle: "thick", arrowhead: "bidirectional" };
  if (/^==+>$/.test(op)) return { lineStyle: "thick", arrowhead: "arrow" };
  if (/^==+o$/.test(op)) return { lineStyle: "thick", arrowhead: "circle" };
  if (/^==+x$/.test(op)) return { lineStyle: "thick", arrowhead: "cross" };
  if (/^===+$/.test(op)) return { lineStyle: "thick", arrowhead: "open" };
  // Solid
  if (/^<--+>$/.test(op)) return { lineStyle: "solid", arrowhead: "bidirectional" };
  if (/^--+>$/.test(op)) return { lineStyle: "solid", arrowhead: "arrow" };
  if (/^--+o$/.test(op)) return { lineStyle: "solid", arrowhead: "circle" };
  if (/^--+x$/.test(op)) return { lineStyle: "solid", arrowhead: "cross" };
  if (/^---+$/.test(op)) return { lineStyle: "solid", arrowhead: "open" };
  return null;
}

export function formatFlowchartEdgeOperator(
  lineStyle: FlowchartEdgeLineStyle,
  arrowhead: FlowchartEdgeArrowhead,
  label: string,
): string {
  let op: string;
  if (lineStyle === "invisible") {
    op = "~~~";
  } else if (lineStyle === "dashed") {
    switch (arrowhead) {
      case "bidirectional":
        op = "<-.->";
        break;
      case "open":
        op = "-.-";
        break;
      case "circle":
        op = "-.o";
        break;
      case "cross":
        op = "-.x";
        break;
      default:
        op = "-.->";
    }
  } else if (lineStyle === "thick") {
    switch (arrowhead) {
      case "bidirectional":
        op = "<==>";
        break;
      case "open":
        op = "===";
        break;
      case "circle":
        op = "==o";
        break;
      case "cross":
        op = "==x";
        break;
      default:
        op = "==>";
    }
  } else {
    switch (arrowhead) {
      case "bidirectional":
        op = "<-->";
        break;
      case "open":
        op = "---";
        break;
      case "circle":
        op = "--o";
        break;
      case "cross":
        op = "--x";
        break;
      default:
        op = "-->";
    }
  }
  const trimmed = editableTextToMermaidLabel(label);
  if (!trimmed || lineStyle === "invisible") return op;
  const safe = trimmed.includes("|") ? `"${trimmed.replace(/"/g, '\\"')}"` : trimmed;
  return `${op}|${safe}|`;
}

function readEdgeOperatorAt(line: string, start: number): ParsedEdgeOperator | null {
  let i = start;
  // Skip optional `:::className` before edge operator.
  if (line.startsWith(":::", i)) {
    i += 3;
    while (i < line.length && /[A-Za-z0-9_-]/.test(line[i]!)) i++;
  }
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  const opStart = i;
  if (opStart >= line.length) return null;

  const rest = line.slice(opStart);

  // 1. Inline-labeled edges: `-- text -->`, `-. text .->`, `== text ==>`
  const inlineSolid = rest.match(/^--\s+([^|\n]+?)\s+(-->|<-->|---|--o|--x)(?=\s|$)/);
  if (inlineSolid) {
    const kind = classifyEdgeToken(inlineSolid[2]!);
    if (kind) {
      return {
        ...kind,
        label: stripOptionalQuotes(inlineSolid[1]!),
        startCol: opStart,
        endCol: opStart + inlineSolid[0].length,
      };
    }
  }
  const inlineDashed = rest.match(/^-\.\s+([^|\n]+?)\s+(\.->|\.-|\.o|\.x)(?=\s|$)/);
  if (inlineDashed) {
    const arrow =
      inlineDashed[2] === ".->"
        ? "arrow"
        : inlineDashed[2] === ".o"
          ? "circle"
          : inlineDashed[2] === ".x"
            ? "cross"
            : "open";
    return {
      lineStyle: "dashed",
      arrowhead: arrow,
      label: stripOptionalQuotes(inlineDashed[1]!),
      startCol: opStart,
      endCol: opStart + inlineDashed[0].length,
    };
  }
  const inlineThick = rest.match(/^==\s+([^|\n]+?)\s+(==>|===|==o|==x)(?=\s|$)/);
  if (inlineThick) {
    const kind = classifyEdgeToken(inlineThick[2]!);
    if (kind) {
      return {
        ...kind,
        label: stripOptionalQuotes(inlineThick[1]!),
        startCol: opStart,
        endCol: opStart + inlineThick[0].length,
      };
    }
  }

  // 2. Standard operator with optional `|label|`
  const tokenMatch = rest.match(
    /^(<-?\.+-+>|<-?\.+>|-\.+-+[>ox]?|-\.+[>ox]?|<=+>|==+[>ox]|===+|<--+>|--+[>ox]|---+|<->|~{3,})/,
  );
  if (!tokenMatch) return null;
  const kind = classifyEdgeToken(tokenMatch[1]!);
  if (!kind) return null;
  let end = opStart + tokenMatch[0].length;
  let label = "";

  // Check for optional `|label|` right after the operator (allowing optional spaces before `|`).
  let k = end;
  while (k < line.length && line[k] === " ") k++;
  if (line[k] === "|") {
    const closePipe = line.indexOf("|", k + 1);
    if (closePipe !== -1) {
      label = stripOptionalQuotes(line.slice(k + 1, closePipe));
      end = closePipe + 1;
    }
  }
  return {
    ...kind,
    label,
    startCol: opStart,
    endCol: end,
  };
}

function parseStyleProps(raw: string): FlowchartNodeStyle {
  const out: FlowchartNodeStyle = {};
  for (const part of raw.split(",")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!val) continue;
    if (key === "fill") out.fill = val;
    else if (key === "stroke") out.stroke = val;
    else if (key === "color") out.color = val;
    else if (key === "stroke-width") out.strokeWidth = val;
    else if (key === "stroke-dasharray") out.strokeDasharray = val;
  }
  return out;
}

function serializeStyleProps(style: FlowchartNodeStyle): string {
  const parts: string[] = [];
  if (style.fill) parts.push(`fill:${style.fill}`);
  if (style.stroke) parts.push(`stroke:${style.stroke}`);
  if (style.color) parts.push(`color:${style.color}`);
  if (style.strokeWidth) parts.push(`stroke-width:${style.strokeWidth}`);
  if (style.strokeDasharray) parts.push(`stroke-dasharray:${style.strokeDasharray}`);
  return parts.join(",");
}

function parseLinkStyleProps(raw: string): FlowchartEdgeLinkStyle {
  const out: FlowchartEdgeLinkStyle = {};
  for (const part of raw.split(",")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!val) continue;
    if (key === "stroke") out.stroke = val;
    else if (key === "stroke-width") out.strokeWidth = val;
  }
  return out;
}

function serializeLinkStyleProps(style: FlowchartEdgeLinkStyle): string {
  const parts: string[] = [];
  if (style.stroke) parts.push(`stroke:${style.stroke}`);
  if (style.strokeWidth) parts.push(`stroke-width:${style.strokeWidth}`);
  return parts.join(",");
}

const RESERVED_FLOWCHART_KEYWORDS = new Set([
  "flowchart",
  "graph",
  "subgraph",
  "end",
  "direction",
  "style",
  "classDef",
  "class",
  "click",
  "linkStyle",
  "accTitle",
  "accDescr",
]);

function stripInlineComment(line: string): string {
  let inQuotes = false;
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") inQuotes = !inQuotes;
    if (!inQuotes && ch === "%" && line[i + 1] === "%") return line.slice(0, i);
  }
  return line;
}

export function parseFlowchart(source: string): FlowchartModel | null {
  const first = firstDirectiveLine(source);
  if (!first) return null;
  const headerMatch = first.line.match(/^(flowchart|graph)(?:\s+(TD|TB|LR|RL|BT))?\b/i);
  if (!headerMatch) return null;

  const keyword = headerMatch[1]!.toLowerCase() as "flowchart" | "graph";
  const direction = ((headerMatch[2] ?? "TD").toUpperCase() as FlowchartDirection) || "TD";
  const lines = source.split("\n");

  const nodeMap = new Map<string, FlowchartNode>();
  const nodeOrder: string[] = [];
  const edges: FlowchartEdge[] = [];
  const subgraphs: FlowchartSubgraph[] = [];
  const subgraphStack: FlowchartSubgraph[] = [];

  const registerNode = (tok: ParsedNodeToken, lineIndex: number, subgraphId: string | null) => {
    if (RESERVED_FLOWCHART_KEYWORDS.has(tok.id)) return;
    const existing = nodeMap.get(tok.id);
    if (!existing) {
      nodeMap.set(tok.id, {
        id: tok.id,
        label: tok.label,
        shape: tok.shape,
        explicitShape: tok.explicitShape,
        lineIndex,
        startCol: tok.startCol,
        endCol: tok.endCol,
        subgraphId,
      });
      nodeOrder.push(tok.id);
    } else {
      // Upgrade bare reference to explicit shape/label if declared later.
      if (!existing.explicitShape && tok.explicitShape) {
        existing.label = tok.label;
        existing.shape = tok.shape;
        existing.explicitShape = true;
        existing.lineIndex = lineIndex;
        existing.startCol = tok.startCol;
        existing.endCol = tok.endCol;
      }
      if (!existing.subgraphId && subgraphId) {
        existing.subgraphId = subgraphId;
      }
    }
    if (subgraphId) {
      const sg = subgraphs.find((s) => s.id === subgraphId);
      if (sg && !sg.nodeIds.includes(tok.id)) sg.nodeIds.push(tok.id);
    }
  };

  for (let lineIndex = first.index + 1; lineIndex < lines.length; lineIndex++) {
    const rawLine = lines[lineIndex]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;
    const line = stripInlineComment(rawLine).replace(/;\s*$/, "");
    const t = line.trim();
    if (!t) continue;

    // Subgraph start
    const sgMatch = t.match(/^subgraph\s+(.+)$/i);
    if (sgMatch) {
      const rest = sgMatch[1]!.trim();
      let id = `sg${subgraphs.length + 1}`;
      let title = rest;
      const bracketMatch = rest.match(/^([A-Za-z0-9_-]+)\s*\[(.+)\]$/);
      if (bracketMatch) {
        id = bracketMatch[1]!;
        title = stripOptionalQuotes(bracketMatch[2]!);
      } else if (rest.startsWith('"') && rest.endsWith('"')) {
        title = stripOptionalQuotes(rest);
        id = title.replace(/[^A-Za-z0-9_]+/g, "_") || id;
      } else {
        id = rest.split(/\s+/)[0]!;
        title = rest;
      }
      const parent = subgraphStack.length > 0 ? subgraphStack[subgraphStack.length - 1]!.id : null;
      const sg: FlowchartSubgraph = {
        id,
        title,
        startLine: lineIndex,
        endLine: lines.length - 1,
        parentId: parent,
        nodeIds: [],
      };
      subgraphs.push(sg);
      subgraphStack.push(sg);
      continue;
    }

    if (t === "end") {
      const top = subgraphStack.pop();
      if (top) top.endLine = lineIndex;
      continue;
    }

    // Node style: `style A fill:#...,stroke:#...`
    const styleMatch = t.match(/^style\s+([A-Za-z0-9_-]+)\s+(.+)$/);
    if (styleMatch) {
      const targetId = styleMatch[1]!;
      const props = parseStyleProps(styleMatch[2]!);
      const node = nodeMap.get(targetId);
      if (node) {
        node.style = { ...node.style, ...props };
        node.styleLineIndex = lineIndex;
      }
      continue;
    }

    // Link style: `linkStyle 0 stroke:#...,stroke-width:2px`
    const linkStyleMatch = t.match(/^linkStyle\s+(\d+)\s+(.+)$/);
    if (linkStyleMatch) {
      const idx = Number.parseInt(linkStyleMatch[1]!, 10);
      const props = parseLinkStyleProps(linkStyleMatch[2]!);
      const edge = edges[idx];
      if (edge) {
        edge.linkStyle = { ...edge.linkStyle, ...props };
        edge.linkStyleLineIndex = lineIndex;
      }
      continue;
    }

    // Skip directives we don't turn into nodes.
    const firstWord = t.split(/\s+/)[0] ?? "";
    if (RESERVED_FLOWCHART_KEYWORDS.has(firstWord)) continue;

    const currentSubgraph = subgraphStack.length > 0 ? subgraphStack[subgraphStack.length - 1]!.id : null;

    // Parse node (and any chained edges) on this line.
    const firstNode = readNodeTokenAt(line, 0);
    if (!firstNode) continue;
    registerNode(firstNode, lineIndex, currentSubgraph);

    let prev = firstNode;
    let cursor = firstNode.endCol;
    while (cursor < line.length) {
      const op = readEdgeOperatorAt(line, cursor);
      if (!op) break;
      const next = readNodeTokenAt(line, op.endCol);
      if (!next) break;
      registerNode(next, lineIndex, currentSubgraph);
      edges.push({
        index: edges.length,
        from: prev.id,
        to: next.id,
        label: op.label,
        lineStyle: op.lineStyle,
        arrowhead: op.arrowhead,
        lineIndex,
        opStartCol: op.startCol,
        opEndCol: op.endCol,
      });
      prev = next;
      cursor = next.endCol;
    }
  }

  // Second pass: link any `style` / `linkStyle` lines that appeared before declarations.
  for (let lineIndex = first.index + 1; lineIndex < lines.length; lineIndex++) {
    const t = stripInlineComment(lines[lineIndex]!).replace(/;\s*$/, "").trim();
    const styleMatch = t.match(/^style\s+([A-Za-z0-9_-]+)\s+(.+)$/);
    if (styleMatch) {
      const node = nodeMap.get(styleMatch[1]!);
      if (node && node.styleLineIndex === undefined) {
        node.style = { ...node.style, ...parseStyleProps(styleMatch[2]!) };
        node.styleLineIndex = lineIndex;
      }
      continue;
    }
    const linkStyleMatch = t.match(/^linkStyle\s+(\d+)\s+(.+)$/);
    if (linkStyleMatch) {
      const idx = Number.parseInt(linkStyleMatch[1]!, 10);
      const edge = edges[idx];
      if (edge && edge.linkStyleLineIndex === undefined) {
        edge.linkStyle = { ...edge.linkStyle, ...parseLinkStyleProps(linkStyleMatch[2]!) };
        edge.linkStyleLineIndex = lineIndex;
      }
    }
  }

  return {
    keyword,
    direction,
    headerLineIndex: first.index,
    nodes: nodeOrder.map((id) => nodeMap.get(id)!),
    edges,
    subgraphs,
  };
}

// ---------------------------------------------------------------------------
// Flowchart surgical mutations
// ---------------------------------------------------------------------------

function detectIndent(lines: string[], startAfter: number): string {
  for (let i = startAfter + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("%%")) continue;
    const m = line.match(/^(\s+)/);
    if (m) return m[1]!;
  }
  return "  ";
}

function insertBeforeFooter(lines: string[], newLines: string[]): string[] {
  const out = [...lines];
  let insertAt = out.length;
  // Insert before trailing blank lines and before `%% openidea-layout:`.
  while (insertAt > 0 && out[insertAt - 1]!.trim() === "") insertAt--;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]!.trim().startsWith(LAYOUT_COMMENT_PREFIX)) {
      insertAt = Math.min(insertAt, i);
      break;
    }
  }
  out.splice(insertAt, 0, ...newLines);
  return out;
}

function nextNodeId(existing: ReadonlySet<string>): string {
  // Prefer single uppercase letters when existing diagram uses A, B, C...
  const usesSingleLetters = existing.size > 0 && [...existing].every((id) => /^[A-Z]$/.test(id));
  if (usesSingleLetters) {
    for (let code = 65; code <= 90; code++) {
      const ch = String.fromCharCode(code);
      if (!existing.has(ch)) return ch;
    }
  }
  let n = 1;
  while (existing.has(`N${n}`)) n++;
  return `N${n}`;
}

export function setFlowchartDirection(source: string, direction: FlowchartDirection): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const lines = source.split("\n");
  const line = lines[model.headerLineIndex]!;
  const replaced = line.replace(/^(\s*(?:flowchart|graph))(?:\s+(?:TD|TB|LR|RL|BT))?\b/i, `$1 ${direction}`);
  lines[model.headerLineIndex] = replaced;
  const next = lines.join("\n");
  // Drop pinned absolute positions when the user explicitly changes diagram orientation so Dagre re-orients nodes.
  const layout = parseMermaidLayout(next);
  if (layout.pos && Object.keys(layout.pos).length > 0) {
    return writeMermaidLayout(next, { nodes: layout.nodes, ...(layout.edges ? { edges: layout.edges } : {}) });
  }
  return next;
}

export function addFlowchartNode(
  source: string,
  options: {
    label?: string;
    shape?: FlowchartNodeShape;
    subgraphId?: string | null;
    style?: FlowchartNodeStyle;
  } = {},
): { source: string; nodeId: string } {
  const model = parseFlowchart(source);
  if (!model) return { source, nodeId: "" };
  const existingIds = new Set(model.nodes.map((n) => n.id));
  const nodeId = nextNodeId(existingIds);
  const shape = options.shape ?? "rect";
  const label = options.label?.trim() || "New node";
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);
  const decl = `${indent}${formatFlowchartNodeToken(nodeId, label, shape)}`;

  let updatedLines: string[];
  if (options.subgraphId) {
    const sg = model.subgraphs.find((s) => s.id === options.subgraphId);
    if (sg) {
      const sgIndentMatch = lines[sg.startLine]!.match(/^(\s*)/);
      const sgIndent = `${sgIndentMatch ? sgIndentMatch[1] : indent}  `;
      updatedLines = [...lines];
      updatedLines.splice(sg.endLine, 0, `${sgIndent}${formatFlowchartNodeToken(nodeId, label, shape)}`);
    } else {
      updatedLines = insertBeforeFooter(lines, [decl]);
    }
  } else {
    updatedLines = insertBeforeFooter(lines, [decl]);
  }

  let nextSource = updatedLines.join("\n");
  if (options.style) {
    nextSource = setFlowchartNodeStyle(nextSource, nodeId, options.style);
  }
  return { source: nextSource, nodeId };
}

export function addFlowchartEdge(
  source: string,
  fromId: string,
  toId: string,
  options: {
    lineStyle?: FlowchartEdgeLineStyle;
    arrowhead?: FlowchartEdgeArrowhead;
    label?: string;
  } = {},
): string {
  const model = parseFlowchart(source);
  if (!model || !fromId || !toId) return source;
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);
  const op = formatFlowchartEdgeOperator(
    options.lineStyle ?? "solid",
    options.arrowhead ?? "arrow",
    options.label ?? "",
  );
  const edgeLine = `${indent}${fromId} ${op} ${toId}`;
  return insertBeforeFooter(lines, [edgeLine]).join("\n");
}

export function renameFlowchartNode(source: string, nodeId: string, newLabel: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node) return source;
  const lines = source.split("\n");
  const line = lines[node.lineIndex]!;
  const replacement = formatFlowchartNodeToken(node.id, newLabel, node.shape);
  lines[node.lineIndex] = line.slice(0, node.startCol) + replacement + line.slice(node.endCol);
  return lines.join("\n");
}

export function setFlowchartNodeShape(source: string, nodeId: string, shape: FlowchartNodeShape): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node) return source;
  const lines = source.split("\n");
  const line = lines[node.lineIndex]!;
  const replacement = formatFlowchartNodeToken(node.id, node.label, shape);
  lines[node.lineIndex] = line.slice(0, node.startCol) + replacement + line.slice(node.endCol);
  return lines.join("\n");
}

export function setFlowchartNodeStyle(
  source: string,
  nodeId: string,
  stylePatch: Partial<FlowchartNodeStyle> | null,
): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node) return source;
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);

  if (stylePatch === null) {
    if (node.styleLineIndex !== undefined) {
      lines.splice(node.styleLineIndex, 1);
    }
    return lines.join("\n");
  }

  const merged: FlowchartNodeStyle = { ...(node.style ?? {}) };
  for (const [k, v] of Object.entries(stylePatch) as Array<[keyof FlowchartNodeStyle, string | undefined]>) {
    if (!v) delete merged[k];
    else merged[k] = v;
  }
  const serialized = serializeStyleProps(merged);
  if (!serialized) {
    if (node.styleLineIndex !== undefined) lines.splice(node.styleLineIndex, 1);
    return lines.join("\n");
  }

  const styleLine = `${indent}style ${nodeId} ${serialized}`;
  if (node.styleLineIndex !== undefined) {
    const lead = lines[node.styleLineIndex]!.match(/^(\s*)/)?.[1] ?? indent;
    lines[node.styleLineIndex] = `${lead}style ${nodeId} ${serialized}`;
    return lines.join("\n");
  }
  return insertBeforeFooter(lines, [styleLine]).join("\n");
}

export function renameFlowchartEdge(source: string, edgeIndex: number, newLabel: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;
  const lines = source.split("\n");
  const line = lines[edge.lineIndex]!;
  const replacement = formatFlowchartEdgeOperator(edge.lineStyle, edge.arrowhead, newLabel);
  lines[edge.lineIndex] = line.slice(0, edge.opStartCol) + replacement + line.slice(edge.opEndCol);
  return lines.join("\n");
}

export function setFlowchartEdgeStyle(
  source: string,
  edgeIndex: number,
  patch: { lineStyle?: FlowchartEdgeLineStyle; arrowhead?: FlowchartEdgeArrowhead },
): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;
  const lines = source.split("\n");
  const line = lines[edge.lineIndex]!;
  const nextStyle = patch.lineStyle ?? edge.lineStyle;
  const nextArrow = patch.arrowhead ?? edge.arrowhead;
  const replacement = formatFlowchartEdgeOperator(nextStyle, nextArrow, edge.label);
  lines[edge.lineIndex] = line.slice(0, edge.opStartCol) + replacement + line.slice(edge.opEndCol);
  return lines.join("\n");
}

export function setFlowchartEdgeLinkStyle(
  source: string,
  edgeIndex: number,
  patch: Partial<FlowchartEdgeLinkStyle> | null,
): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);

  if (patch === null) {
    if (edge.linkStyleLineIndex !== undefined) lines.splice(edge.linkStyleLineIndex, 1);
    return lines.join("\n");
  }

  const merged: FlowchartEdgeLinkStyle = { ...(edge.linkStyle ?? {}) };
  for (const [k, v] of Object.entries(patch) as Array<[keyof FlowchartEdgeLinkStyle, string | undefined]>) {
    if (!v) delete merged[k];
    else merged[k] = v;
  }
  const serialized = serializeLinkStyleProps(merged);
  if (!serialized) {
    if (edge.linkStyleLineIndex !== undefined) lines.splice(edge.linkStyleLineIndex, 1);
    return lines.join("\n");
  }

  if (edge.linkStyleLineIndex !== undefined) {
    const lead = lines[edge.linkStyleLineIndex]!.match(/^(\s*)/)?.[1] ?? indent;
    lines[edge.linkStyleLineIndex] = `${lead}linkStyle ${edgeIndex} ${serialized}`;
    return lines.join("\n");
  }
  return insertBeforeFooter(lines, [`${indent}linkStyle ${edgeIndex} ${serialized}`]).join("\n");
}

function remapLinkStyleIndices(lines: string[], removedEdgeIndices: ReadonlySet<number>): string[] {
  if (removedEdgeIndices.size === 0) return lines;
  const out: string[] = [];
  for (const line of lines) {
    const m = line.match(/^(\s*linkStyle\s+)(\d+)(\s+.+)$/);
    if (!m) {
      out.push(line);
      continue;
    }
    const oldIdx = Number.parseInt(m[2]!, 10);
    if (removedEdgeIndices.has(oldIdx)) continue;
    let shift = 0;
    for (const removed of removedEdgeIndices) {
      if (removed < oldIdx) shift++;
    }
    out.push(`${m[1]}${oldIdx - shift}${m[3]}`);
  }
  return out;
}

function remapLayoutEdges(layout: MermaidLayoutData, removedEdgeIndices: ReadonlySet<number>): MermaidLayoutData {
  if (!layout.edges || removedEdgeIndices.size === 0) return layout;
  const nextEdges: Record<string, MermaidEdgeLayoutEntry> = {};
  for (const [k, entry] of Object.entries(layout.edges)) {
    const oldIdx = Number.parseInt(k, 10);
    if (Number.isNaN(oldIdx) || removedEdgeIndices.has(oldIdx)) continue;
    let shift = 0;
    for (const removed of removedEdgeIndices) {
      if (removed < oldIdx) shift++;
    }
    nextEdges[String(oldIdx - shift)] = entry;
  }
  return {
    nodes: layout.nodes,
    ...(layout.pos ? { pos: layout.pos } : {}),
    ...(Object.keys(nextEdges).length > 0 ? { edges: nextEdges } : {}),
  };
}

export function rewireFlowchartEdge(source: string, edgeIndex: number, patch: { from?: string; to?: string }): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;
  const nextFrom = patch.from ?? edge.from;
  const nextTo = patch.to ?? edge.to;
  if (!nextFrom || !nextTo) return source;
  if (nextFrom === edge.from && nextTo === edge.to) return source;

  const lines = source.split("\n");
  const rawLine = lines[edge.lineIndex]!;
  const indent = rawLine.match(/^(\s*)/)?.[1] ?? detectIndent(lines, model.headerLineIndex);
  const sameLineEdges = model.edges.filter((e) => e.lineIndex === edge.lineIndex);

  // Preserve explicit shape/label declarations for any node originally declared on this edge line.
  const hoistedDecls: string[] = [];
  const emittedDecl = new Set<string>();
  const hoistIfDeclaredHere = (nodeId: string) => {
    if (emittedDecl.has(nodeId)) return;
    const node = model.nodes.find((n) => n.id === nodeId);
    if (!node || node.lineIndex !== edge.lineIndex || !node.explicitShape) return;
    emittedDecl.add(nodeId);
    hoistedDecls.push(`${indent}${formatFlowchartNodeToken(node.id, node.label, node.shape)}`);
  };

  for (const e of sameLineEdges) {
    hoistIfDeclaredHere(e.from);
    hoistIfDeclaredHere(e.to);
  }

  const rebuiltEdges = sameLineEdges.map((e) => {
    const f = e.index === edgeIndex ? nextFrom : e.from;
    const t = e.index === edgeIndex ? nextTo : e.to;
    const op = formatFlowchartEdgeOperator(e.lineStyle, e.arrowhead, e.label);
    return `${indent}${f} ${op} ${t}`;
  });

  lines.splice(edge.lineIndex, 1, ...hoistedDecls, ...rebuiltEdges);
  return lines.join("\n");
}

export function reverseFlowchartEdge(source: string, edgeIndex: number): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge || edge.from === edge.to) return source;

  let next = rewireFlowchartEdge(source, edgeIndex, { from: edge.to, to: edge.from });
  const layout = parseMermaidLayout(next);
  const existing = layout.edges?.[String(edgeIndex)];
  if (existing) {
    const norm = normalizeEdgeLayout(existing);
    if (norm && (norm.fromPort || norm.toPort)) {
      layout.edges![String(edgeIndex)] = {
        ...norm,
        fromPort: norm.toPort,
        toPort: norm.fromPort,
      };
      next = writeMermaidLayout(next, layout);
    }
  }
  return next;
}

export function deleteFlowchartEdge(source: string, edgeIndex: number): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;

  const lines = source.split("\n");
  const line = lines[edge.lineIndex]!;
  const sameLineEdges = model.edges.filter((e) => e.lineIndex === edge.lineIndex);
  const indent = line.match(/^(\s*)/)?.[1] ?? detectIndent(lines, model.headerLineIndex);

  // Preserve explicit node declarations that only lived on this edge line.
  const preserveDecl = (nodeId: string): string | null => {
    const n = model.nodes.find((item) => item.id === nodeId);
    if (!n || n.lineIndex !== edge.lineIndex || !n.explicitShape) return null;
    // Only preserve if the node isn't referenced with explicit shape elsewhere.
    return `${indent}${formatFlowchartNodeToken(n.id, n.label, n.shape)}`;
  };

  if (sameLineEdges.length === 1) {
    const kept: string[] = [];
    const fromDecl = preserveDecl(edge.from);
    const toDecl = preserveDecl(edge.to);
    if (fromDecl) kept.push(fromDecl);
    if (toDecl) kept.push(toDecl);
    lines.splice(edge.lineIndex, 1, ...kept);
  } else {
    // Chained line like `A --> B --> C`: split into remaining edges on separate lines.
    const replacements: string[] = [];
    const fromDecl = preserveDecl(edge.from);
    const toDecl = preserveDecl(edge.to);
    if (fromDecl) replacements.push(fromDecl);
    if (toDecl) replacements.push(toDecl);
    for (const e of sameLineEdges) {
      if (e.index === edgeIndex) continue;
      const op = formatFlowchartEdgeOperator(e.lineStyle, e.arrowhead, e.label);
      replacements.push(`${indent}${e.from} ${op} ${e.to}`);
    }
    lines.splice(edge.lineIndex, 1, ...replacements);
  }

  const removedSet = new Set([edgeIndex]);
  const remapped = remapLinkStyleIndices(lines, removedSet).join("\n");
  const layout = remapLayoutEdges(parseMermaidLayout(remapped), removedSet);
  return writeMermaidLayout(remapped, layout);
}

export function deleteFlowchartNodes(source: string, nodeIds: readonly string[]): string {
  const model = parseFlowchart(source);
  if (!model || nodeIds.length === 0) return source;
  const targetSet = new Set(nodeIds);
  const removedEdges = new Set<number>();
  for (const edge of model.edges) {
    if (targetSet.has(edge.from) || targetSet.has(edge.to)) removedEdges.add(edge.index);
  }

  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);
  const nextLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = stripInlineComment(raw).replace(/;\s*$/, "").trim();

    // Drop `style <deletedId> ...`
    const styleMatch = trimmed.match(/^style\s+([A-Za-z0-9_-]+)\s+/);
    if (styleMatch && targetSet.has(styleMatch[1]!)) continue;

    // Check if this line has edges.
    const lineEdges = model.edges.filter((e) => e.lineIndex === i);
    if (lineEdges.length > 0) {
      const survivingEdges = lineEdges.filter((e) => !removedEdges.has(e.index));
      if (survivingEdges.length === lineEdges.length) {
        nextLines.push(raw);
      } else {
        const lineIndent = raw.match(/^(\s*)/)?.[1] ?? indent;
        // Preserve declarations for surviving nodes that were declared on this line.
        const touchedSurvivors = new Set<string>();
        for (const e of lineEdges) {
          if (!targetSet.has(e.from)) touchedSurvivors.add(e.from);
          if (!targetSet.has(e.to)) touchedSurvivors.add(e.to);
        }
        for (const id of touchedSurvivors) {
          const n = model.nodes.find((item) => item.id === id);
          if (n && n.lineIndex === i && n.explicitShape) {
            nextLines.push(`${lineIndent}${formatFlowchartNodeToken(n.id, n.label, n.shape)}`);
          }
        }
        for (const e of survivingEdges) {
          const op = formatFlowchartEdgeOperator(e.lineStyle, e.arrowhead, e.label);
          nextLines.push(`${lineIndent}${e.from} ${op} ${e.to}`);
        }
      }
      continue;
    }

    // Standalone node declaration line (`  A[Start]`)
    const standalone = readNodeTokenAt(trimmed, 0);
    if (standalone && targetSet.has(standalone.id) && trimmed.slice(standalone.endCol).trim() === "") {
      continue;
    }

    nextLines.push(raw);
  }

  const remapped = remapLinkStyleIndices(nextLines, removedEdges).join("\n");
  const prevLayout = parseMermaidLayout(remapped);
  const nextNodesLayout: Record<string, [number, number]> = {};
  for (const [id, pt] of Object.entries(prevLayout.nodes)) {
    if (!targetSet.has(id)) nextNodesLayout[id] = pt;
  }
  let nextPosLayout: Record<string, [number, number]> | undefined;
  if (prevLayout.pos) {
    const filteredPos: Record<string, [number, number]> = {};
    for (const [id, pt] of Object.entries(prevLayout.pos)) {
      if (!targetSet.has(id)) filteredPos[id] = pt;
    }
    if (Object.keys(filteredPos).length > 0) nextPosLayout = filteredPos;
  }
  const nextLayout = remapLayoutEdges(
    {
      nodes: nextNodesLayout,
      ...(nextPosLayout ? { pos: nextPosLayout } : {}),
      ...(prevLayout.edges ? { edges: prevLayout.edges } : {}),
    },
    removedEdges,
  );
  return writeMermaidLayout(remapped, nextLayout);
}

export function duplicateFlowchartNodes(
  source: string,
  nodeIds: readonly string[],
): { source: string; newIds: string[] } {
  const model = parseFlowchart(source);
  if (!model || nodeIds.length === 0) return { source, newIds: [] };
  const selected = model.nodes.filter((n) => nodeIds.includes(n.id));
  if (selected.length === 0) return { source, newIds: [] };

  let current = source;
  const idMap = new Map<string, string>();
  const newIds: string[] = [];

  for (const node of selected) {
    const res = addFlowchartNode(current, {
      label: node.label,
      shape: node.shape,
      subgraphId: node.subgraphId,
      style: node.style,
    });
    current = res.source;
    idMap.set(node.id, res.nodeId);
    newIds.push(res.nodeId);
  }

  // Clone edges connecting two duplicated nodes.
  for (const edge of model.edges) {
    const fromCopy = idMap.get(edge.from);
    const toCopy = idMap.get(edge.to);
    if (fromCopy && toCopy) {
      current = addFlowchartEdge(current, fromCopy, toCopy, {
        lineStyle: edge.lineStyle,
        arrowhead: edge.arrowhead,
        label: edge.label,
      });
    }
  }

  // Offset duplicated nodes slightly if layout offsets exist.
  const layout = parseMermaidLayout(current);
  let touchedLayout = false;
  for (const [origId, copyId] of idMap) {
    const pt = layout.nodes[origId];
    if (pt) {
      layout.nodes[copyId] = [pt[0] + 32, pt[1] + 32];
      touchedLayout = true;
    }
  }
  if (touchedLayout) {
    current = writeMermaidLayout(current, layout);
  }
  return { source: current, newIds };
}

export function wrapNodesInSubgraph(source: string, nodeIds: readonly string[], title = "Group"): string {
  const model = parseFlowchart(source);
  if (!model || nodeIds.length === 0) return source;
  const existingSgIds = new Set(model.subgraphs.map((s) => s.id));
  let n = 1;
  while (existingSgIds.has(`sg${n}`)) n++;
  const sgId = `sg${n}`;
  const safeTitle = title.trim() || "Group";
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);
  const members = nodeIds.filter((id) => model.nodes.some((node) => node.id === id));
  if (members.length === 0) return source;

  const block = [
    `${indent}subgraph ${sgId} ["${safeTitle.replace(/"/g, '\\"')}"]`,
    ...members.map((id) => `${indent}  ${id}`),
    `${indent}end`,
  ];
  return insertBeforeFooter(lines, block).join("\n");
}

export function moveNodeToSubgraph(source: string, nodeId: string, targetSubgraphId: string | null): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node || node.subgraphId === targetSubgraphId) return source;

  const lines = source.split("\n");
  // Remove any standalone membership reference inside the old subgraph.
  if (node.subgraphId) {
    const oldSg = model.subgraphs.find((s) => s.id === node.subgraphId);
    if (oldSg) {
      for (let i = oldSg.startLine + 1; i < oldSg.endLine; i++) {
        const trimmed = stripInlineComment(lines[i]!).replace(/;\s*$/, "").trim();
        const tok = readNodeTokenAt(trimmed, 0);
        if (tok && tok.id === nodeId && trimmed.slice(tok.endCol).trim() === "") {
          // If it held the explicit label/shape, hoist it outside before removing.
          const hoisted = tok.explicitShape ? formatFlowchartNodeToken(node.id, node.label, node.shape) : null;
          lines.splice(i, 1);
          if (hoisted && targetSubgraphId === null) {
            const indent = detectIndent(lines, model.headerLineIndex);
            return insertBeforeFooter(lines, [`${indent}${hoisted}`]).join("\n");
          }
          break;
        }
      }
    }
  }

  if (targetSubgraphId === null) return lines.join("\n");

  const reParsed = parseFlowchart(lines.join("\n"));
  const targetSg = reParsed?.subgraphs.find((s) => s.id === targetSubgraphId);
  if (!targetSg) return lines.join("\n");
  const sgIndent = `${lines[targetSg.startLine]!.match(/^(\s*)/)?.[1] ?? "  "}  `;
  const token =
    node.subgraphId && !lines.some((l) => l.includes(formatFlowchartNodeToken(node.id, node.label, node.shape)))
      ? formatFlowchartNodeToken(node.id, node.label, node.shape)
      : node.id;
  lines.splice(targetSg.endLine, 0, `${sgIndent}${token}`);
  return lines.join("\n");
}

export function renameFlowchartSubgraph(source: string, subgraphId: string, newTitle: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const sg = model.subgraphs.find((s) => s.id === subgraphId);
  if (!sg) return source;
  const lines = source.split("\n");
  const lead = lines[sg.startLine]!.match(/^(\s*)/)?.[1] ?? "  ";
  const safeTitle = editableTextToMermaidLabel(newTitle) || sg.id;
  lines[sg.startLine] = `${lead}subgraph ${sg.id} ["${safeTitle.replace(/"/g, '\\"')}"]`;
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Structured diagrams (sequence, state, class, ER)
// ---------------------------------------------------------------------------

export function parseStructuredDiagram(source: string): StructuredItem[] {
  const kind = detectMermaidDiagramKind(source);
  if (kind.mode !== "structured") return [];
  const lines = source.split("\n");
  const items: StructuredItem[] = [];
  let messageCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;

    if (kind.subtype === "sequence") {
      const partMatch = trimmed.match(/^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/);
      if (partMatch) {
        items.push({
          id: `participant:${partMatch[1]}`,
          kind: "participant",
          label: (partMatch[2] ?? partMatch[1]!).trim(),
          lineIndex: i,
        });
        continue;
      }
      const msgMatch = trimmed.match(/^([^:\s-]+)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([^:\s]+)\s*:\s*(.*)$/);
      if (msgMatch) {
        items.push({
          id: `message:${messageCount}`,
          kind: "message",
          from: msgMatch[1]!.trim(),
          to: msgMatch[3]!.trim(),
          label: msgMatch[4]!.trim(),
          lineIndex: i,
          messageIndex: messageCount,
        });
        messageCount++;
      }
    } else if (kind.subtype === "state") {
      const stateAlias = trimmed.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_]+)$/);
      if (stateAlias) {
        items.push({ id: `state:${stateAlias[2]}`, kind: "state", label: stateAlias[1]!, lineIndex: i });
        continue;
      }
      const transMatch = trimmed.match(/^(\[\*\]|[A-Za-z0-9_]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_]+)(?:\s*:\s*(.*))?$/);
      if (transMatch) {
        items.push({
          id: `transition:${items.length}`,
          kind: "transition",
          from: transMatch[1]!,
          to: transMatch[2]!,
          label: (transMatch[3] ?? "").trim(),
          lineIndex: i,
        });
      }
    } else if (kind.subtype === "class") {
      const clsMatch = trimmed.match(/^class\s+([A-Za-z0-9_]+)/);
      if (clsMatch) {
        items.push({ id: `class:${clsMatch[1]}`, kind: "class", label: clsMatch[1]!, lineIndex: i });
        continue;
      }
      const relMatch = trimmed.match(
        /^([A-Za-z0-9_]+)\s*(?:<\|--|--\|>|\*--|--\*|o--|--o|<--|-->|\.\.>|\.\.\|>|--|\.\.)\s*([A-Za-z0-9_]+)(?:\s*:\s*(.*))?$/,
      );
      if (relMatch) {
        items.push({
          id: `relation:${items.length}`,
          kind: "relation",
          from: relMatch[1]!,
          to: relMatch[2]!,
          label: (relMatch[3] ?? "").trim(),
          lineIndex: i,
        });
      }
    } else if (kind.subtype === "er") {
      const relMatch = trimmed.match(
        /^([A-Za-z0-9_-]+)\s+([|o}{]+--[|o}{]+|[|o}{]+\.\.[|o}{]+)\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/,
      );
      if (relMatch) {
        items.push({
          id: `relation:${items.length}`,
          kind: "relation",
          from: relMatch[1]!,
          to: relMatch[3]!,
          label: stripOptionalQuotes(relMatch[4]!),
          lineIndex: i,
        });
      }
    }
  }
  return items;
}

export function renameStructuredItem(source: string, itemId: string, newLabel: string): string {
  const items = parseStructuredDiagram(source);
  const item = items.find((it) => it.id === itemId);
  if (!item) return source;
  const lines = source.split("\n");
  const line = lines[item.lineIndex]!;
  const safe = newLabel.trim();

  if (item.kind === "participant") {
    const m = line.match(/^(\s*(?:participant|actor)\s+[^\s]+)(?:\s+as\s+.+)?$/);
    if (m) lines[item.lineIndex] = safe ? `${m[1]} as ${safe}` : m[1]!;
  } else if (item.kind === "message") {
    const colon = line.indexOf(":");
    if (colon !== -1) lines[item.lineIndex] = `${line.slice(0, colon + 1)} ${safe}`;
  } else if (item.kind === "state") {
    lines[item.lineIndex] = line.replace(/"[^"]+"/, `"${safe.replace(/"/g, '\\"')}"`);
  } else if (item.kind === "transition" || item.kind === "relation") {
    const colon = line.indexOf(":");
    if (colon !== -1) {
      lines[item.lineIndex] = safe ? `${line.slice(0, colon + 1)} ${safe}` : line.slice(0, colon).trimEnd();
    } else if (safe) {
      lines[item.lineIndex] = `${line.trimEnd()} : ${safe}`;
    }
  } else if (item.kind === "class") {
    if (safe && /^[A-Za-z0-9_]+$/.test(safe)) {
      lines[item.lineIndex] = line.replace(/^(\s*class\s+)[A-Za-z0-9_]+/, `$1${safe}`);
    }
  }
  return lines.join("\n");
}

export function reorderSequenceMessage(source: string, messageIndex: number, direction: "up" | "down"): string {
  const messages = parseStructuredDiagram(source).filter((it) => it.kind === "message");
  const targetIdx = direction === "up" ? messageIndex - 1 : messageIndex + 1;
  if (messageIndex < 0 || messageIndex >= messages.length || targetIdx < 0 || targetIdx >= messages.length) {
    return source;
  }
  const lines = source.split("\n");
  const lineA = messages[messageIndex]!.lineIndex;
  const lineB = messages[targetIdx]!.lineIndex;
  const tmp = lines[lineA]!;
  lines[lineA] = lines[lineB]!;
  lines[lineB] = tmp;
  return lines.join("\n");
}

export function addStructuredItem(
  source: string,
  subtype: "sequence" | "state" | "class" | "er",
  label: string,
): string {
  const lines = source.split("\n");
  const first = firstDirectiveLine(source);
  const indent = detectIndent(lines, first?.index ?? 0);
  const items = parseStructuredDiagram(source);
  const safe = label.trim() || "New item";

  let line: string;
  if (subtype === "sequence") {
    const participants = items
      .filter((it) => it.kind === "participant")
      .map((it) => it.id.slice("participant:".length));
    const messages = items.filter((it) => it.kind === "message");
    const from = participants[0] ?? messages[0]?.from ?? "Client";
    const to = participants[1] ?? messages[0]?.to ?? "Server";
    line = `${indent}${from}->>${to}: ${safe}`;
  } else if (subtype === "state") {
    const id = `State${items.length + 1}`;
    const prev = items.find((it) => it.kind === "transition")?.to ?? "[*]";
    line = `${indent}${prev === "[*]" ? "Idle" : prev} --> ${id} : ${safe}`;
  } else if (subtype === "class") {
    const cleanName = safe.replace(/[^A-Za-z0-9_]/g, "") || `Class${items.length + 1}`;
    line = `${indent}class ${cleanName}`;
  } else {
    const firstRel = items.find((it) => it.kind === "relation");
    const from = firstRel?.from ?? "USER";
    const to = safe.toUpperCase().replace(/[^A-Z0-9_]/g, "_") || `ENTITY_${items.length + 1}`;
    line = `${indent}${from} ||--o{ ${to} : relates`;
  }
  return insertBeforeFooter(lines, [line]).join("\n");
}

export function deleteStructuredItem(source: string, itemId: string): string {
  const items = parseStructuredDiagram(source);
  const item = items.find((it) => it.id === itemId);
  if (!item) return source;
  const lines = source.split("\n");
  lines.splice(item.lineIndex, 1);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Graceful fallback item label editing (pie, gantt, timeline, journey)
// ---------------------------------------------------------------------------

export function parseFallbackItems(source: string): FallbackLabelItem[] {
  const kind = detectMermaidDiagramKind(source);
  if (kind.mode !== "fallback" || !kind.supportsItemLabels) return [];
  const lines = source.split("\n");
  const items: FallbackLabelItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("%%")) continue;

    // `title ...` (gantt, timeline, journey, pie)
    const titleMatch = trimmed.match(/^(?:pie\s+showData\s+)?title\s+(.+)$/i);
    if (titleMatch) {
      items.push({ id: `title:${i}`, kind: "title", label: titleMatch[1]!.trim(), lineIndex: i });
      continue;
    }

    if (kind.subtype === "pie") {
      const pieTitle = trimmed.match(/^pie(?:\s+showData)?\s+title\s+(.+)$/i);
      if (pieTitle) {
        items.push({ id: `title:${i}`, kind: "title", label: pieTitle[1]!.trim(), lineIndex: i });
        continue;
      }
      const slice = trimmed.match(/^"([^"]+)"\s*:\s*[\d.]+$/);
      if (slice) {
        items.push({ id: `item:${i}`, kind: "item", label: slice[1]!, lineIndex: i });
      }
    } else if (kind.subtype === "gantt") {
      if (/^(?:gantt|dateFormat|axisFormat|excludes|section|todayMarker)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({ id: `item:${i}`, kind: "item", label: trimmed.slice(0, colon).trim(), lineIndex: i });
      }
    } else if (kind.subtype === "journey") {
      if (/^(?:journey|section)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({ id: `item:${i}`, kind: "item", label: trimmed.slice(0, colon).trim(), lineIndex: i });
      }
    } else if (kind.subtype === "timeline") {
      if (/^(?:timeline|section)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({ id: `item:${i}`, kind: "item", label: trimmed.slice(colon + 1).trim(), lineIndex: i });
      }
    }
  }
  return items;
}

export function renameFallbackItem(source: string, lineIndex: number, newLabel: string): string {
  const kind = detectMermaidDiagramKind(source);
  if (kind.mode !== "fallback" || !kind.supportsItemLabels) return source;
  const lines = source.split("\n");
  if (lineIndex < 0 || lineIndex >= lines.length) return source;
  const line = lines[lineIndex]!;
  const safe = newLabel.trim();
  if (!safe) return source;

  const titleMatch = line.match(/^(\s*(?:pie(?:\s+showData)?\s+)?title\s+).+$/i);
  if (titleMatch) {
    lines[lineIndex] = `${titleMatch[1]}${safe}`;
    return lines.join("\n");
  }

  if (kind.subtype === "pie") {
    lines[lineIndex] = line.replace(/"[^"]+"/, `"${safe.replace(/"/g, '\\"')}"`);
    return lines.join("\n");
  }

  if (kind.subtype === "gantt" || kind.subtype === "journey") {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const lead = line.match(/^(\s*)/)?.[1] ?? "";
      lines[lineIndex] = `${lead}${safe} ${line.slice(colon)}`;
    }
    return lines.join("\n");
  }

  if (kind.subtype === "timeline") {
    const colon = line.indexOf(":");
    if (colon > 0) {
      lines[lineIndex] = `${line.slice(0, colon + 1)} ${safe}`;
    }
    return lines.join("\n");
  }

  return source;
}
