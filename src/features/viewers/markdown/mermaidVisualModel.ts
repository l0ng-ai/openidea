/**
 * Pure parser and surgical source rewriter for visual Mermaid 12.4.1 diagram
 * editing in Markdown Live Preview.
 *
 * Design rules:
 * - Never re-serialize untouched lines, comments, directives, or `classDef`s.
 * - Emit strictly standard Mermaid 12.4.1 syntax (zero custom layout comments).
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
  | "mindmap"
  | "journey"
  | "gitGraph"
  | "requirement"
  | "pie"
  | "gantt"
  | "timeline"
  | "kanban"
  | "xychart"
  | "quadrantChart"
  | "sankey"
  | "treemap"
  | "radar"
  | "venn"
  | "ishikawa"
  | "block"
  | "architecture"
  | "c4"
  | "packet"
  | "swimlane"
  | "agentflow"
  | "usecase"
  | "treeView"
  | "eventmodeling"
  | "wardley"
  | "cynefin"
  | "railroad"
  | "other";

export const MERMAID_DIAGRAM_LABELS: Record<MermaidDiagramSubtype, string> = {
  flowchart: "Flowchart",
  sequence: "Sequence diagram",
  state: "State diagram",
  class: "Class diagram",
  er: "ER diagram",
  mindmap: "Mindmap",
  journey: "User journey",
  gitGraph: "Git graph",
  requirement: "Requirement diagram",
  pie: "Pie chart",
  gantt: "Gantt chart",
  timeline: "Timeline",
  kanban: "Kanban",
  xychart: "XY chart",
  quadrantChart: "Quadrant chart",
  sankey: "Sankey",
  treemap: "Treemap",
  radar: "Radar chart",
  venn: "Venn diagram",
  ishikawa: "Ishikawa diagram",
  block: "Block diagram",
  architecture: "Architecture diagram",
  c4: "C4 diagram",
  packet: "Packet diagram",
  swimlane: "Swimlane",
  agentflow: "Agent flow",
  usecase: "Use case diagram",
  treeView: "Tree view",
  eventmodeling: "Event modeling",
  wardley: "Wardley map",
  cynefin: "Cynefin",
  railroad: "Railroad diagram",
  other: "Diagram",
};

export interface MermaidDiagramKind {
  mode: MermaidDiagramMode;
  subtype: MermaidDiagramSubtype;
  supportsItemLabels: boolean;
}

export type FlowchartDirection = "TD" | "TB" | "LR" | "RL" | "BT";

export type BasicFlowchartNodeShape =
  | "rect"
  | "rounded"
  | "stadium"
  | "diamond"
  | "cylinder"
  | "hexagon"
  | "circle"
  | "subroutine"
  | "parallelogram";

export type ExtendedFlowchartNodeShape =
  | "doc"
  | "docs"
  | "lin-doc"
  | "tag-doc"
  | "st-rect"
  | "lin-rect"
  | "div-rect"
  | "tag-rect"
  | "sl-rect"
  | "h-cyl"
  | "win-pane"
  | "flag"
  | "lean-l"
  | "trap-t"
  | "trap-b"
  | "delay"
  | "bow-rect"
  | "tri"
  | "flip-tri"
  | "cross-circ"
  | "curv-trap"
  | "notch-rect"
  | "notch-pent"
  | "hourglass"
  | "fork"
  | "odd"
  | "brace"
  | "brace-r"
  | "braces";

export type SystemFlowchartNodeShape =
  | "cloud"
  | "person"
  | "folder"
  | "browser"
  | "console"
  | "bolt"
  | "bucket"
  | "datastore"
  | "lin-cyl";

export type SymbolFlowchartNodeShape = "sm-circ" | "fr-circ" | "dbl-circ" | "f-circ" | "bang";

export type FlowchartNodeShape =
  | BasicFlowchartNodeShape
  | ExtendedFlowchartNodeShape
  | SystemFlowchartNodeShape
  | SymbolFlowchartNodeShape
  | "text";

export type FlowchartEdgeLineStyle = "solid" | "dashed" | "thick" | "invisible";

export type FlowchartEdgeArrowhead = "arrow" | "bidirectional" | "open" | "circle" | "cross";

export type FlowchartTextAlign = "left" | "center" | "right";

export type FlowchartLayoutEngine = "elk" | "dagre" | "grid";

export type FlowchartCurveStyle = "basis" | "linear" | "step" | "stepBefore" | "stepAfter" | "rounded" | "natural";

export type GridHorizontalAlign = "left" | "center" | "right";

export type GridVerticalAlign = "top" | "center" | "bottom";

export interface GridPlacement {
  row?: number;
  column?: number;
  horizontalAlign?: GridHorizontalAlign;
  verticalAlign?: GridVerticalAlign;
}

export interface FlowchartFrontmatterConfig {
  layout?: FlowchartLayoutEngine;
  flowchartCurve?: FlowchartCurveStyle;
  gridCurve?: FlowchartCurveStyle;
  gridPlacements?: Record<string, GridPlacement>;
}

export interface FlowchartNodeStyle {
  fill?: string;
  stroke?: string;
  color?: string;
  strokeWidth?: string;
  strokeDasharray?: string;
  fontFamily?: string;
  fontSize?: string;
  fontWeight?: string;
  fontStyle?: string;
  textDecoration?: string;
  textAlign?: FlowchartTextAlign;
}

export interface FlowchartEdgeLinkStyle {
  stroke?: string;
  strokeWidth?: string;
  interpolate?: FlowchartCurveStyle;
}

export interface FlowchartNode {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  /** Preserves an unrecognized Mermaid v12 `@{ shape: ... }` name on label edits. */
  rawShape?: string;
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
  /** Optional Mermaid 11+/12.4.1 named edge identifier (e.g. `e1` from `A e1@--> B`). */
  edgeId?: string;
  /** True when this edge was expanded from an `&` multi-node expression (e.g. `A & B --> C`). */
  expandedFromAmpersand?: boolean;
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
  style?: FlowchartNodeStyle;
  styleLineIndex?: number;
}

export interface FlowchartModel {
  keyword: "flowchart" | "graph";
  direction: FlowchartDirection;
  headerLineIndex: number;
  layout?: FlowchartLayoutEngine;
  flowchartCurve?: FlowchartCurveStyle;
  gridCurve?: FlowchartCurveStyle;
  gridPlacements?: Record<string, GridPlacement>;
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
  /** Custom node dimensions `[width, height]` in SVG user units. */
  size?: Record<string, [number, number]>;
  /** Custom subgraph outer-box bounds `[x, y, width, height]` in SVG root coordinates. */
  clusters?: Record<string, [number, number, number, number]>;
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

/** All 14 flowchart shapes that have classic pre-v11.3 Mermaid bracket delimiters. */
type ClassicFlowchartNodeShape = BasicFlowchartNodeShape | "dbl-circ" | "lean-l" | "trap-b" | "trap-t" | "odd";

const SHAPE_DELIMITERS: Record<ClassicFlowchartNodeShape, [string, string]> = {
  rect: ["[", "]"],
  rounded: ["(", ")"],
  stadium: ["([", "])"],
  diamond: ["{", "}"],
  cylinder: ["[(", ")]"],
  hexagon: ["{{", "}}"],
  circle: ["((", "))"],
  subroutine: ["[[", "]]"],
  parallelogram: ["[/", "/]"],
  "dbl-circ": ["(((", ")))"],
  "lean-l": ["[\\", "\\]"],
  "trap-b": ["[/", "\\]"],
  "trap-t": ["[\\", "/]"],
  odd: [">", "]"],
};

/** Ordered longest-first so three- and two-character delimiters match before single-character ones. */
const SHAPE_MATCH_ORDER: ReadonlyArray<{ shape: FlowchartNodeShape; open: string; close: string }> = [
  { shape: "dbl-circ", open: "(((", close: ")))" },
  { shape: "stadium", open: "([", close: "])" },
  { shape: "cylinder", open: "[(", close: ")]" },
  { shape: "hexagon", open: "{{", close: "}}" },
  { shape: "circle", open: "((", close: "))" },
  { shape: "subroutine", open: "[[", close: "]]" },
  { shape: "trap-b", open: "[/", close: "\\]" },
  { shape: "trap-t", open: "[\\", close: "/]" },
  { shape: "lean-l", open: "[\\", close: "\\]" },
  { shape: "parallelogram", open: "[/", close: "/]" },
  { shape: "rect", open: "[", close: "]" },
  { shape: "rounded", open: "(", close: ")" },
  { shape: "diamond", open: "{", close: "}" },
  { shape: "odd", open: ">", close: "]" },
];

export const BASIC_FLOWCHART_SHAPES: readonly BasicFlowchartNodeShape[] = [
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

export const EXTENDED_FLOWCHART_SHAPES: readonly ExtendedFlowchartNodeShape[] = [
  "doc",
  "docs",
  "lin-doc",
  "tag-doc",
  "st-rect",
  "lin-rect",
  "div-rect",
  "tag-rect",
  "sl-rect",
  "h-cyl",
  "win-pane",
  "flag",
  "lean-l",
  "trap-t",
  "trap-b",
  "delay",
  "bow-rect",
  "tri",
  "flip-tri",
  "cross-circ",
  "curv-trap",
  "notch-rect",
  "notch-pent",
  "hourglass",
  "fork",
  "odd",
  "brace",
  "brace-r",
  "braces",
];

export const SYSTEM_FLOWCHART_SHAPES: readonly SystemFlowchartNodeShape[] = [
  "cloud",
  "person",
  "folder",
  "browser",
  "console",
  "bolt",
  "bucket",
  "datastore",
  "lin-cyl",
];

export const SYMBOL_FLOWCHART_SHAPES: readonly SymbolFlowchartNodeShape[] = [
  "sm-circ",
  "fr-circ",
  "dbl-circ",
  "f-circ",
  "bang",
];

export const FLOWCHART_SHAPES: readonly FlowchartNodeShape[] = [
  ...BASIC_FLOWCHART_SHAPES,
  ...EXTENDED_FLOWCHART_SHAPES,
  ...SYSTEM_FLOWCHART_SHAPES,
  ...SYMBOL_FLOWCHART_SHAPES,
];

export interface MermaidStarterTemplate {
  id: string;
  label: string;
  source: string;
}

export interface MermaidStarterGroup {
  label: string;
  items: readonly MermaidStarterTemplate[];
}

export const MERMAID_STARTER_GROUPS: readonly MermaidStarterGroup[] = [
  {
    label: "Diagrams",
    items: [
      {
        id: "flowchart",
        label: "Flowchart",
        source: "flowchart LR\n  A[Start] --> B[End]",
      },
      {
        id: "sequence",
        label: "Sequence diagram",
        source:
          "sequenceDiagram\n  participant A as Client\n  participant B as Server\n  A->>B: Request\n  B-->>A: Response",
      },
      {
        id: "state",
        label: "State diagram",
        source: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running: Start\n  Running --> [*]",
      },
      {
        id: "class",
        label: "Class diagram",
        source:
          "classDiagram\n  class Service {\n    +run()\n  }\n  class Store {\n    +save()\n  }\n  Service --> Store",
      },
      {
        id: "er",
        label: "ER diagram",
        source: "erDiagram\n  USER ||--o{ ORDER : places",
      },
      {
        id: "mindmap",
        label: "Mindmap",
        source: "mindmap\n  root((Topic))\n    Branch A\n      Detail 1\n    Branch B\n      Detail 2",
      },
      {
        id: "journey",
        label: "User journey",
        source:
          "journey\n  title Onboarding\n  section Sign Up\n    Create account: 5: User\n    Verify email: 4: User",
      },
      {
        id: "gitGraph",
        label: "Git graph",
        source: "gitGraph\n  commit\n  branch feature\n  checkout feature\n  commit\n  checkout main\n  merge feature",
      },
      {
        id: "requirement",
        label: "Requirement diagram",
        source:
          "requirementDiagram\n  requirement auth_req {\n    id: 1\n    text: Authenticate users\n    risk: medium\n    verifymethod: test\n  }\n  element auth_svc {\n    type: service\n  }\n  auth_svc - satisfies -> auth_req",
      },
    ],
  },
  {
    label: "Charts & Planning",
    items: [
      {
        id: "pie",
        label: "Pie chart",
        source: 'pie title Distribution\n  "Part A" : 60\n  "Part B" : 40',
      },
      {
        id: "gantt",
        label: "Gantt chart",
        source:
          "gantt\n  title Schedule\n  dateFormat YYYY-MM-DD\n  section Phase 1\n    Task A :a1, 2026-01-01, 5d\n    Task B :after a1, 4d",
      },
      {
        id: "timeline",
        label: "Timeline",
        source: "timeline\n  title Roadmap\n  Q1 : Design : Prototype\n  Q2 : Launch : Iterate",
      },
      {
        id: "kanban",
        label: "Kanban",
        source:
          "kanban\n  Todo\n    id1[Design spec]\n  In Progress\n    id2[Build prototype]\n  Done\n    id3[Kickoff]",
      },
      {
        id: "xychart",
        label: "XY chart",
        source:
          'xychart\n  title "Monthly Metrics"\n  x-axis [Jan, Feb, Mar, Apr]\n  y-axis "Count" 0 --> 100\n  bar [30, 55, 70, 90]\n  line [25, 50, 65, 85]',
      },
      {
        id: "quadrantChart",
        label: "Quadrant chart",
        source:
          "quadrantChart\n  title Priority Matrix\n  x-axis Low Effort --> High Effort\n  y-axis Low Impact --> High Impact\n  quadrant-1 Plan\n  quadrant-2 Quick Wins\n  quadrant-3 Fill-ins\n  quadrant-4 Defer\n  Feature A: [0.3, 0.8]\n  Feature B: [0.7, 0.6]",
      },
      {
        id: "sankey",
        label: "Sankey",
        source: "sankey\n  Traffic,Signup,60\n  Traffic,Bounce,40\n  Signup,Active,45\n  Signup,Churn,15",
      },
      {
        id: "treemap",
        label: "Treemap",
        source: 'treemap-beta\n"Platform"\n  "Frontend": 40\n  "Backend": 60',
      },
      {
        id: "radar",
        label: "Radar chart",
        source:
          'radar-beta\n  title Capabilities\n  axis a["Speed"], b["Quality"], c["Scale"]\n  curve team["Team A"]{4, 5, 3}',
      },
      {
        id: "venn",
        label: "Venn diagram",
        source: 'venn-beta\n  set A["Frontend"]:10\n  set B["Backend"]:10\n  union A,B["Fullstack"]:4',
      },
      {
        id: "ishikawa",
        label: "Ishikawa diagram",
        source: "ishikawa-beta\n  Slow Latency\n    Network\n      DNS Lookup\n    Database\n      Missing Index",
      },
    ],
  },
  {
    label: "Architecture & Systems",
    items: [
      {
        id: "block",
        label: "Block diagram",
        source: 'block\n  columns 3\n  Client["Client"] space API["API"]\n  Client --> API',
      },
      {
        id: "architecture",
        label: "Architecture diagram",
        source:
          "architecture-beta\n  group api(cloud)[API]\n  service server(server)[Server] in api\n  service db(database)[Database] in api\n  server:R -- L:db",
      },
      {
        id: "c4",
        label: "C4 diagram",
        source:
          'C4Context\n  Person(user, "User", "Uses the application")\n  System(app, "Web App", "Delivers features")\n  Rel(user, app, "Uses")',
      },
      {
        id: "packet",
        label: "Packet diagram",
        source: 'packet\n0-15: "Source Port"\n16-31: "Destination Port"\n32-63: "Sequence Number"',
      },
      {
        id: "swimlane",
        label: "Swimlane",
        source:
          "swimlane-beta\n  subgraph Client\n    A[Submit]\n  end\n  subgraph Server\n    B[Process]\n  end\n  A --> B",
      },
      {
        id: "agentflow",
        label: "Agent flow",
        source: "agentflow\n  A[User] --> B[Agent]\n  B --> C[Tool]",
      },
      {
        id: "usecase",
        label: "Use case diagram",
        source:
          "usecase-beta\n  actor User\n  systemBoundary App\n    U1(Sign In)\n    U2(View Dashboard)\n  end\n  User --> U1\n  User --> U2",
      },
      {
        id: "treeView",
        label: "Tree view",
        source: 'treeView-beta\n  "src"\n    "index.ts"\n    "utils.ts"',
      },
      {
        id: "eventmodeling",
        label: "Event modeling",
        source: "eventmodeling\n  tf 01 ui OrderForm\n  tf 02 cmd CreateOrder ->> 01\n  tf 03 evt OrderCreated ->> 02",
      },
      {
        id: "wardley",
        label: "Wardley map",
        source:
          "wardley-beta\n  title Value Chain\n  anchor User [0.95, 0.50]\n  component App [0.70, 0.55]\n  component Database [0.30, 0.80]\n  User -> App\n  App -> Database",
      },
      {
        id: "cynefin",
        label: "Cynefin",
        source:
          'cynefin-beta\n  clear\n    "Known SOP"\n  complicated\n    "Architecture Review"\n  complex\n    "New Product"\n  chaotic\n    "Outage Response"',
      },
      {
        id: "railroad",
        label: "Railroad diagram",
        source: 'railroad-beta\n  expr = sequence(terminal("id"), optional(terminal("=")));',
      },
    ],
  },
];

const QUICK_STARTER_IDS = new Set(["flowchart", "sequence", "state", "class", "er", "pie", "gantt"]);

export const MERMAID_QUICK_STARTERS: readonly MermaidStarterTemplate[] = MERMAID_STARTER_GROUPS.flatMap(
  (g) => g.items,
).filter((t) => QUICK_STARTER_IDS.has(t.id));

const MERMAID_SHAPE_ALIASES: Record<string, FlowchartNodeShape> = {
  // Basic 9 shapes & their Mermaid v12 aliases
  rect: "rect",
  proc: "rect",
  process: "rect",
  rectangle: "rect",
  rounded: "rounded",
  event: "rounded",
  stadium: "stadium",
  terminal: "stadium",
  pill: "stadium",
  diam: "diamond",
  diamond: "diamond",
  decision: "diamond",
  question: "diamond",
  cyl: "cylinder",
  db: "cylinder",
  database: "cylinder",
  cylinder: "cylinder",
  hex: "hexagon",
  hexagon: "hexagon",
  prepare: "hexagon",
  circle: "circle",
  circ: "circle",
  "fr-rect": "subroutine",
  subprocess: "subroutine",
  subproc: "subroutine",
  "framed-rectangle": "subroutine",
  subroutine: "subroutine",
  "lean-r": "parallelogram",
  "lean-right": "parallelogram",
  "in-out": "parallelogram",
  // Flowchart extended shapes (Mermaid v11.3+ / v12 `@{ shape: ... }`)
  doc: "doc",
  document: "doc",
  docs: "docs",
  documents: "docs",
  "st-doc": "docs",
  "stacked-document": "docs",
  "lin-doc": "lin-doc",
  "lined-document": "lin-doc",
  "tag-doc": "tag-doc",
  "tagged-document": "tag-doc",
  "st-rect": "st-rect",
  procs: "st-rect",
  processes: "st-rect",
  "stacked-rectangle": "st-rect",
  "lin-rect": "lin-rect",
  "lined-rectangle": "lin-rect",
  "lined-process": "lin-rect",
  "lin-proc": "lin-rect",
  "shaded-process": "lin-rect",
  "div-rect": "div-rect",
  "div-proc": "div-rect",
  "divided-rectangle": "div-rect",
  "divided-process": "div-rect",
  "tag-rect": "tag-rect",
  "tagged-rectangle": "tag-rect",
  "tag-proc": "tag-rect",
  "tagged-process": "tag-rect",
  "sl-rect": "sl-rect",
  "manual-input": "sl-rect",
  "sloped-rectangle": "sl-rect",
  "h-cyl": "h-cyl",
  das: "h-cyl",
  "horizontal-cylinder": "h-cyl",
  "win-pane": "win-pane",
  "internal-storage": "win-pane",
  "window-pane": "win-pane",
  flag: "flag",
  "paper-tape": "flag",
  "lean-l": "lean-l",
  "lean-left": "lean-l",
  "out-in": "lean-l",
  lean_left: "lean-l",
  "trap-t": "trap-t",
  manual: "trap-t",
  "trapezoid-top": "trap-t",
  "inv-trapezoid": "trap-t",
  "trap-b": "trap-b",
  priority: "trap-b",
  "trapezoid-bottom": "trap-b",
  trapezoid: "trap-b",
  delay: "delay",
  "half-rounded-rectangle": "delay",
  "bow-rect": "bow-rect",
  "stored-data": "bow-rect",
  "bow-tie-rectangle": "bow-rect",
  tri: "tri",
  extract: "tri",
  triangle: "tri",
  "flip-tri": "flip-tri",
  "manual-file": "flip-tri",
  "flipped-triangle": "flip-tri",
  "cross-circ": "cross-circ",
  summary: "cross-circ",
  "crossed-circle": "cross-circ",
  "curv-trap": "curv-trap",
  "curved-trapezoid": "curv-trap",
  display: "curv-trap",
  "notch-rect": "notch-rect",
  card: "notch-rect",
  "notched-rectangle": "notch-rect",
  "notch-pent": "notch-pent",
  "loop-limit": "notch-pent",
  "notched-pentagon": "notch-pent",
  hourglass: "hourglass",
  collate: "hourglass",
  fork: "fork",
  join: "fork",
  odd: "odd",
  brace: "brace",
  comment: "brace",
  "brace-l": "brace",
  "brace-r": "brace-r",
  braces: "braces",
  // System & storage shapes
  cloud: "cloud",
  person: "person",
  folder: "folder",
  directory: "folder",
  browser: "browser",
  console: "console",
  bolt: "bolt",
  "com-link": "bolt",
  "lightning-bolt": "bolt",
  bucket: "bucket",
  datastore: "datastore",
  "data-store": "datastore",
  "lin-cyl": "lin-cyl",
  disk: "lin-cyl",
  "lined-cylinder": "lin-cyl",
  // State & symbol shapes
  "sm-circ": "sm-circ",
  start: "sm-circ",
  "small-circle": "sm-circ",
  "fr-circ": "fr-circ",
  stop: "fr-circ",
  "framed-circle": "fr-circ",
  "dbl-circ": "dbl-circ",
  "double-circle": "dbl-circ",
  doublecircle: "dbl-circ",
  "f-circ": "f-circ",
  junction: "f-circ",
  "filled-circle": "f-circ",
  bang: "bang",
  // Native text block
  text: "text",
};

function isClassicDelimiterShape(shape: FlowchartNodeShape): shape is ClassicFlowchartNodeShape {
  return Object.prototype.hasOwnProperty.call(SHAPE_DELIMITERS, shape);
}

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
  const rawToken = first.line.split(/\s+/)[0] ?? "";
  const token = rawToken.replace(/:$/, "");
  const lower = token.toLowerCase();

  if (token === "flowchart" || token === "flowchart-v2" || token === "flowchart-elk" || token === "graph") {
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
  if (token === "mindmap") return { mode: "fallback", subtype: "mindmap", supportsItemLabels: false };
  if (token === "gitGraph") return { mode: "fallback", subtype: "gitGraph", supportsItemLabels: false };
  if (token === "requirementDiagram" || token === "requirement") {
    return { mode: "fallback", subtype: "requirement", supportsItemLabels: false };
  }
  if (token === "kanban") return { mode: "fallback", subtype: "kanban", supportsItemLabels: false };
  if (token === "xychart" || token === "xychart-beta") {
    return { mode: "fallback", subtype: "xychart", supportsItemLabels: false };
  }
  if (token === "quadrantChart") return { mode: "fallback", subtype: "quadrantChart", supportsItemLabels: false };
  if (token === "sankey" || token === "sankey-beta") {
    return { mode: "fallback", subtype: "sankey", supportsItemLabels: false };
  }
  if (token === "treemap" || token === "treemap-beta") {
    return { mode: "fallback", subtype: "treemap", supportsItemLabels: false };
  }
  if (token === "radar" || token === "radar-beta") {
    return { mode: "fallback", subtype: "radar", supportsItemLabels: false };
  }
  if (token === "venn" || token === "venn-beta") {
    return { mode: "fallback", subtype: "venn", supportsItemLabels: false };
  }
  if (lower === "ishikawa" || lower === "ishikawa-beta") {
    return { mode: "fallback", subtype: "ishikawa", supportsItemLabels: false };
  }
  if (token === "block" || token === "block-beta") {
    return { mode: "fallback", subtype: "block", supportsItemLabels: false };
  }
  if (token === "architecture" || token === "architecture-beta") {
    return { mode: "fallback", subtype: "architecture", supportsItemLabels: false };
  }
  if (
    token === "C4Context" ||
    token === "C4Container" ||
    token === "C4Component" ||
    token === "C4Dynamic" ||
    token === "C4Deployment"
  ) {
    return { mode: "fallback", subtype: "c4", supportsItemLabels: false };
  }
  if (token === "packet" || token === "packet-beta") {
    return { mode: "fallback", subtype: "packet", supportsItemLabels: false };
  }
  if (token === "swimlane" || token === "swimlane-beta") {
    return { mode: "fallback", subtype: "swimlane", supportsItemLabels: false };
  }
  if (token === "agentflow" || token === "agentflow-beta") {
    return { mode: "fallback", subtype: "agentflow", supportsItemLabels: false };
  }
  if (token === "usecase" || token === "usecase-beta") {
    return { mode: "fallback", subtype: "usecase", supportsItemLabels: false };
  }
  if (token === "treeView" || token === "treeView-beta") {
    return { mode: "fallback", subtype: "treeView", supportsItemLabels: false };
  }
  if (token === "eventmodeling") return { mode: "fallback", subtype: "eventmodeling", supportsItemLabels: false };
  if (lower === "wardley" || lower === "wardley-beta") {
    return { mode: "fallback", subtype: "wardley", supportsItemLabels: false };
  }
  if (lower === "cynefin" || lower === "cynefin-beta") {
    return { mode: "fallback", subtype: "cynefin", supportsItemLabels: false };
  }
  if (
    lower === "railroad" ||
    lower === "railroad-beta" ||
    lower === "railroad-ebnf-beta" ||
    lower === "railroad-abnf-beta" ||
    lower === "railroad-peg-beta"
  ) {
    return { mode: "fallback", subtype: "railroad", supportsItemLabels: false };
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

function normalizeSize(raw: unknown): [number, number] | null {
  const pt = normalizePoint(raw);
  if (!pt || pt[0] < 24 || pt[1] < 16) return null;
  return pt;
}

function normalizeRectTuple(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map(Number);
  if (!nums.every(Number.isFinite)) return null;
  const [x, y, w, h] = nums as [number, number, number, number];
  if (w < 48 || h < 36) return null;
  return [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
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
        size?: Record<string, unknown>;
        clusters?: Record<string, unknown>;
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
      const size: Record<string, [number, number]> = {};
      if (parsed && typeof parsed.size === "object" && parsed.size !== null) {
        for (const [k, v] of Object.entries(parsed.size)) {
          const sz = normalizeSize(v);
          if (sz) size[k] = sz;
        }
      }
      const clusters: Record<string, [number, number, number, number]> = {};
      if (parsed && typeof parsed.clusters === "object" && parsed.clusters !== null) {
        for (const [k, v] of Object.entries(parsed.clusters)) {
          const rect = normalizeRectTuple(v);
          if (rect) clusters[k] = rect;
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
        ...(Object.keys(size).length > 0 ? { size } : {}),
        ...(Object.keys(clusters).length > 0 ? { clusters } : {}),
        ...(Object.keys(edges).length > 0 ? { edges } : {}),
      };
    } catch {
      continue;
    }
  }
  return { nodes: {} };
}

export function hasMermaidLayout(source: string): boolean {
  const layout = parseMermaidLayout(source);
  return (
    Object.keys(layout.nodes).length > 0 ||
    (layout.pos ? Object.keys(layout.pos).length > 0 : false) ||
    (layout.size ? Object.keys(layout.size).length > 0 : false) ||
    (layout.clusters ? Object.keys(layout.clusters).length > 0 : false) ||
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
  const size: Record<string, [number, number]> = {};
  if (layout.size) {
    for (const [id, sz] of Object.entries(layout.size)) {
      const clean = normalizeSize(sz);
      if (clean) size[id] = clean;
    }
  }
  const clusters: Record<string, [number, number, number, number]> = {};
  if (layout.clusters) {
    for (const [id, rect] of Object.entries(layout.clusters)) {
      const clean = normalizeRectTuple(rect);
      if (clean) clusters[id] = clean;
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
  const hasSize = Object.keys(size).length > 0;
  const hasClusters = Object.keys(clusters).length > 0;
  const hasEdges = Object.keys(edges).length > 0;
  if (!hasNodes && !hasPos && !hasSize && !hasClusters && !hasEdges) return clearMermaidLayout(source);

  const payload: MermaidLayoutData = {
    nodes,
    ...(hasPos ? { pos } : {}),
    ...(hasSize ? { size } : {}),
    ...(hasClusters ? { clusters } : {}),
    ...(hasEdges ? { edges } : {}),
  };
  const commentLine = `${LAYOUT_COMMENT_PREFIX} ${JSON.stringify(payload)}`;
  const lines = source.split("\n");
  const cleaned: string[] = [];
  let preservedIndent = "";
  for (const line of lines) {
    if (line.trim().startsWith(LAYOUT_COMMENT_PREFIX)) {
      const indentMatch = line.match(/^(\s*)/);
      preservedIndent = indentMatch ? indentMatch[1]! : "";
      continue;
    }
    cleaned.push(line);
  }
  const formattedComment = `${preservedIndent}${commentLine}`;
  // Keep a single canonical trailing `%% openidea-layout:` comment (before any trailing blank line).
  const trailingBlank = cleaned.length > 0 && cleaned[cleaned.length - 1] === "";
  if (trailingBlank) {
    cleaned.splice(cleaned.length - 1, 0, formattedComment);
  } else {
    cleaned.push(formattedComment);
  }
  return cleaned.join("\n");
}

// ---------------------------------------------------------------------------
// Flowchart parser helpers
// ---------------------------------------------------------------------------

function isIdentStart(ch: string): boolean {
  return /^[\p{L}\p{N}_]$/u.test(ch);
}

function isIdentChar(ch: string): boolean {
  return /^[\p{L}\p{N}_-]$/u.test(ch);
}

/** Escapes literal `#word;` / `#123;` sequences so Mermaid does not misinterpret them as entity codes. */
function neutralizeMermaidEntities(text: string): string {
  return text.replace(/#(?=[A-Za-z0-9]+;)/g, "#35;");
}

/** Escapes text for Mermaid double-quoted strings (`"..."`), using Mermaid's `#quot;` entity instead of invalid `\"`. */
function escapeMermaidQuotedText(text: string): string {
  return neutralizeMermaidEntities(text).replace(/"/g, "#quot;");
}

/** Decodes Mermaid's standard `#entity;` escapes back to plain characters for lossless round-trip editing. */
function unescapeMermaidEntities(text: string): string {
  return text
    .replace(/#quot;/gi, '"')
    .replace(/#124;/g, "|")
    .replace(/#59;/g, ";")
    .replace(/#58;/g, ":")
    .replace(/#43;/g, "+")
    .replace(/#45;/g, "-")
    .replace(/#123;/g, "{")
    .replace(/#35;/g, "#");
}

function stripOptionalQuotes(label: string): string {
  const t = label.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return unescapeMermaidEntities(t.slice(1, -1).replace(/\\"/g, '"'));
  }
  return unescapeMermaidEntities(t);
}

export function mermaidLabelToEditableText(label: string): string {
  return unescapeMermaidEntities(label)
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

export function formatFlowchartLabel(label: string, shape: FlowchartNodeShape, rawShape?: string): string {
  const trimmed = editableTextToMermaidLabel(label);
  if (rawShape || !isClassicDelimiterShape(shape)) {
    const shapeName = rawShape || shape;
    // Mermaid `@{ label: "..." }` rejects empty `""` in some versions; use a single space fallback.
    const body = trimmed ? escapeMermaidQuotedText(trimmed).replace(/\\/g, "\\\\") : " ";
    return `@{ shape: ${shapeName}, label: "${body}" }`;
  }
  const [open, close] = SHAPE_DELIMITERS[shape];
  if (trimmed === "") {
    // Empty `A[""]` is a Mermaid parse error; `A[" "]` renders an empty node validly per spec.
    return `${open}" "${close}`;
  }
  // Quote labels containing delimiters, arrows, pipes, quotes, entity-like `#`, or leading/trailing slashes/backslashes.
  const needsQuotes =
    /[[\](){}|<>";#:\\]/.test(trimmed) ||
    trimmed.includes("--") ||
    trimmed.includes("==") ||
    trimmed.includes("-.") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/");
  const safe = needsQuotes ? `"${escapeMermaidQuotedText(trimmed)}"` : trimmed;
  return `${open}${safe}${close}`;
}

export function formatFlowchartNodeToken(
  id: string,
  label: string,
  shape: FlowchartNodeShape,
  rawShape?: string,
): string {
  return `${id}${formatFlowchartLabel(label, shape, rawShape)}`;
}

interface ParsedNodeToken {
  id: string;
  label: string;
  shape: FlowchartNodeShape;
  rawShape?: string;
  explicitShape: boolean;
  startCol: number;
  endCol: number;
}

function unquoteMetaValue(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    const quote = t[0]!;
    const inner = t.slice(1, -1);
    const unescaped = quote === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/\\'/g, "'");
    return unescapeMermaidEntities(unescaped);
  }
  return unescapeMermaidEntities(t);
}

function parseMermaidShapeMeta(body: string): { shapeName?: string; label?: string } {
  const entries: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && body[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      entries.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) entries.push(cur);

  let shapeName: string | undefined;
  let label: string | undefined;
  for (const entry of entries) {
    const colon = entry.indexOf(":");
    if (colon === -1) continue;
    const key = entry.slice(0, colon).trim().toLowerCase();
    const val = unquoteMetaValue(entry.slice(colon + 1));
    if (key === "shape" && val) shapeName = val.toLowerCase();
    else if (key === "label") label = val;
  }
  return { shapeName, label };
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

  // Check for Mermaid v11.3+ / v12 `@{ shape: ..., label: "..." }` node metadata syntax.
  if (line.startsWith("@{", i)) {
    let j = i + 2;
    let quote: '"' | "'" | null = null;
    while (j < line.length) {
      const ch = line[j]!;
      if (quote) {
        if (ch === quote && line[j - 1] !== "\\") quote = null;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j++;
        continue;
      }
      if (ch === "}") {
        const meta = parseMermaidShapeMeta(line.slice(i + 2, j));
        const mapped = meta.shapeName ? MERMAID_SHAPE_ALIASES[meta.shapeName] : undefined;
        return {
          id,
          label: meta.label !== undefined ? meta.label : id,
          shape: mapped ?? "rect",
          ...(meta.shapeName && !mapped ? { rawShape: meta.shapeName } : {}),
          explicitShape: true,
          startCol: idStart,
          endCol: j + 1,
        };
      }
      j++;
    }
  }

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
  edgeId?: string;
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
  edgeId?: string,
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
        op = "-.-o";
        break;
      case "cross":
        op = "-.-x";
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
  const prefixedOp = edgeId ? `${edgeId}@${op}` : op;
  const trimmed = editableTextToMermaidLabel(label);
  if (!trimmed || lineStyle === "invisible") return prefixedOp;
  // Flowchart `|...|` labels fail to parse on unquoted brackets, parens, braces, quotes, pipes, or `#...;`.
  const needsQuotes = /[[\](){}|";#:]/.test(trimmed);
  const safe = needsQuotes
    ? `"${escapeMermaidQuotedText(trimmed).replace(/\|/g, "#124;")}"`
    : neutralizeMermaidEntities(trimmed);
  return `${prefixedOp}|${safe}|`;
}

function skipClassSuffix(line: string, start: number): number {
  let i = start;
  if (line.startsWith(":::", i)) {
    i += 3;
    while (i < line.length && isIdentChar(line[i]!)) i++;
  }
  return i;
}

function readNodeGroupAt(line: string, start: number): { nodes: ParsedNodeToken[]; endCol: number } | null {
  const first = readNodeTokenAt(line, start);
  if (!first) return null;
  const nodes: ParsedNodeToken[] = [first];
  let cursor = skipClassSuffix(line, first.endCol);
  while (cursor < line.length) {
    let probe = cursor;
    while (probe < line.length && (line[probe] === " " || line[probe] === "\t")) probe++;
    if (line[probe] !== "&") break;
    const next = readNodeTokenAt(line, probe + 1);
    if (!next) break;
    nodes.push(next);
    cursor = skipClassSuffix(line, next.endCol);
  }
  return { nodes, endCol: cursor };
}

function readEdgeOperatorAt(line: string, start: number): ParsedEdgeOperator | null {
  let i = skipClassSuffix(line, start);
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  const opStart = i;
  if (opStart >= line.length) return null;

  let rest = line.slice(opStart);
  let edgeId: string | undefined;
  let bodyOffset = opStart;
  // Support Mermaid 11+/12.4.1 named edge IDs (`A e1@--> B`, `A e1@-->|label| B`).
  const edgeIdMatch = rest.match(/^([\p{L}\p{N}_-]+)@/u);
  if (edgeIdMatch) {
    edgeId = edgeIdMatch[1]!;
    bodyOffset = opStart + edgeIdMatch[0].length;
    rest = line.slice(bodyOffset);
  }

  // 1. Inline-labeled edges: `-- text -->`, `-. text .->`, `== text ==>`
  const inlineSolid = rest.match(/^--\s+([^|\n]+?)\s+(-->|<-->|---|--o|--x)(?=\s|$)/);
  if (inlineSolid) {
    const kind = classifyEdgeToken(inlineSolid[2]!);
    if (kind) {
      return {
        ...kind,
        ...(edgeId ? { edgeId } : {}),
        label: stripOptionalQuotes(inlineSolid[1]!),
        startCol: opStart,
        endCol: bodyOffset + inlineSolid[0].length,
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
      ...(edgeId ? { edgeId } : {}),
      label: stripOptionalQuotes(inlineDashed[1]!),
      startCol: opStart,
      endCol: bodyOffset + inlineDashed[0].length,
    };
  }
  const inlineThick = rest.match(/^==\s+([^|\n]+?)\s+(==>|===|==o|==x)(?=\s|$)/);
  if (inlineThick) {
    const kind = classifyEdgeToken(inlineThick[2]!);
    if (kind) {
      return {
        ...kind,
        ...(edgeId ? { edgeId } : {}),
        label: stripOptionalQuotes(inlineThick[1]!),
        startCol: opStart,
        endCol: bodyOffset + inlineThick[0].length,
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
  let end = bodyOffset + tokenMatch[0].length;
  let label = "";

  // Check for optional `|label|` right after the operator (allowing optional spaces before `|`).
  let k = end;
  while (k < line.length && line[k] === " ") k++;
  if (line[k] === "|") {
    let closePipe = -1;
    let inQuotes = false;
    for (let j = k + 1; j < line.length; j++) {
      const ch = line[j]!;
      if (ch === '"' && line[j - 1] !== "\\") {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes && ch === "|") {
        closePipe = j;
        break;
      }
    }
    if (closePipe !== -1) {
      label = stripOptionalQuotes(line.slice(k + 1, closePipe));
      end = closePipe + 1;
    }
  }
  return {
    ...kind,
    ...(edgeId ? { edgeId } : {}),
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
    else if (key === "font-family") out.fontFamily = val;
    else if (key === "font-size") out.fontSize = val;
    else if (key === "font-weight") out.fontWeight = val;
    else if (key === "font-style") out.fontStyle = val;
    else if (key === "text-decoration") out.textDecoration = val;
    else if (key === "text-align") {
      const lower = val.toLowerCase();
      if (lower === "left" || lower === "center" || lower === "right") out.textAlign = lower;
    }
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
  if (style.fontFamily) parts.push(`font-family:${style.fontFamily}`);
  if (style.fontSize) parts.push(`font-size:${style.fontSize}`);
  if (style.fontWeight) parts.push(`font-weight:${style.fontWeight}`);
  if (style.fontStyle) parts.push(`font-style:${style.fontStyle}`);
  if (style.textDecoration) parts.push(`text-decoration:${style.textDecoration}`);
  if (style.textAlign) parts.push(`text-align:${style.textAlign}`);
  return parts.join(",");
}

const VALID_CURVE_STYLES = new Set<FlowchartCurveStyle>([
  "basis",
  "linear",
  "step",
  "stepBefore",
  "stepAfter",
  "rounded",
  "natural",
]);

function normalizeCurveStyle(raw: string | undefined): FlowchartCurveStyle | undefined {
  if (!raw) return undefined;
  const cleaned = stripOptionalQuotes(raw.trim());
  return VALID_CURVE_STYLES.has(cleaned as FlowchartCurveStyle) ? (cleaned as FlowchartCurveStyle) : undefined;
}

function normalizeLayoutEngine(raw: string | undefined): FlowchartLayoutEngine | undefined {
  if (!raw) return undefined;
  const cleaned = stripOptionalQuotes(raw.trim()).toLowerCase();
  if (cleaned === "elk" || cleaned === "dagre" || cleaned === "grid") return cleaned;
  return undefined;
}

function normalizeGridHAlign(raw: string | undefined): GridHorizontalAlign | undefined {
  if (!raw) return undefined;
  const cleaned = stripOptionalQuotes(raw.trim()).toLowerCase();
  if (cleaned === "left" || cleaned === "center" || cleaned === "right") return cleaned;
  return undefined;
}

function normalizeGridVAlign(raw: string | undefined): GridVerticalAlign | undefined {
  if (!raw) return undefined;
  const cleaned = stripOptionalQuotes(raw.trim()).toLowerCase();
  if (cleaned === "top" || cleaned === "center" || cleaned === "bottom") return cleaned;
  return undefined;
}

function normalizeGridPlacement(raw: GridPlacement | null | undefined): GridPlacement | null {
  if (!raw) return null;
  const out: GridPlacement = {};
  if (raw.row !== undefined && Number.isInteger(raw.row)) out.row = raw.row;
  if (raw.column !== undefined && Number.isInteger(raw.column)) out.column = raw.column;
  if (raw.horizontalAlign && raw.horizontalAlign !== "center") out.horizontalAlign = raw.horizontalAlign;
  else if (raw.horizontalAlign === "center" && (out.row !== undefined || out.column !== undefined)) {
    // Keep explicit center only when specified alongside coordinates if desired; omit default to stay concise.
  }
  if (raw.verticalAlign && raw.verticalAlign !== "center") out.verticalAlign = raw.verticalAlign;
  if (
    out.row === undefined &&
    out.column === undefined &&
    out.horizontalAlign === undefined &&
    out.verticalAlign === undefined
  ) {
    return null;
  }
  return out;
}

function parseFlowPlacementObject(raw: string): GridPlacement | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return null;
  const out: GridPlacement = {};
  for (const part of inner.split(",")) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const key = stripOptionalQuotes(part.slice(0, colon).trim());
    const val = stripOptionalQuotes(part.slice(colon + 1).trim());
    if (key === "row") {
      const n = Number(val);
      if (Number.isInteger(n)) out.row = n;
    } else if (key === "column") {
      const n = Number(val);
      if (Number.isInteger(n)) out.column = n;
    } else if (key === "horizontalAlign") {
      const a = normalizeGridHAlign(val);
      if (a) out.horizontalAlign = a;
    } else if (key === "verticalAlign") {
      const a = normalizeGridVAlign(val);
      if (a) out.verticalAlign = a;
    }
  }
  return out.row !== undefined || out.column !== undefined || out.horizontalAlign || out.verticalAlign ? out : null;
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !/^(?:true|false|null|yes|no|on|off|~)$/i.test(key)) {
    return key;
  }
  return `"${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatGridPlacementFlow(placement: GridPlacement): string {
  const parts: string[] = [];
  if (placement.row !== undefined) parts.push(`row: ${placement.row}`);
  if (placement.column !== undefined) parts.push(`column: ${placement.column}`);
  if (placement.horizontalAlign) parts.push(`horizontalAlign: ${placement.horizontalAlign}`);
  if (placement.verticalAlign) parts.push(`verticalAlign: ${placement.verticalAlign}`);
  return `{ ${parts.join(", ")} }`;
}

interface FrontmatterSpan {
  startLine: number;
  endLine: number;
  bodyLines: string[];
}

function extractFrontmatterSpan(lines: string[]): FrontmatterSpan | null {
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  if (i >= lines.length || lines[i]!.trim() !== "---") return null;
  const startLine = i;
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j]!.trim() === "---") {
      return { startLine, endLine: j, bodyLines: lines.slice(startLine + 1, j) };
    }
  }
  return null;
}

function lineIndent(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

function findYamlBlockRange(
  lines: string[],
  startIdx: number,
  endIdx: number,
  expectedIndent: number,
  keyName: string,
): { keyLine: number; blockEnd: number } | null {
  for (let i = startIdx; i < endIdx; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const ind = lineIndent(raw);
    if (ind < expectedIndent) break;
    if (ind !== expectedIndent) continue;
    const m = trimmed.match(/^([^:#]+):(?:\s*(.*))?$/);
    if (!m) continue;
    if (stripOptionalQuotes(m[1]!.trim()) === keyName) {
      let blockEnd = i + 1;
      while (blockEnd < endIdx) {
        const nextTrim = lines[blockEnd]!.trim();
        if (!nextTrim || nextTrim.startsWith("#")) {
          blockEnd++;
          continue;
        }
        if (lineIndent(lines[blockEnd]!) <= expectedIndent) break;
        blockEnd++;
      }
      // Trim trailing blank lines belonging to outer scope.
      while (blockEnd > i + 1 && lines[blockEnd - 1]!.trim() === "") blockEnd--;
      return { keyLine: i, blockEnd };
    }
  }
  return null;
}

/** Reads standard Mermaid 12.4.1 YAML frontmatter config (`layout`, `flowchart.curve`, `grid.curve`, `grid.placements`). */
export function parseFlowchartFrontmatter(source: string): FlowchartFrontmatterConfig {
  const lines = source.split("\n");
  const span = extractFrontmatterSpan(lines);
  if (!span) return {};
  const fm = span.bodyLines;
  const configRange = findYamlBlockRange(fm, 0, fm.length, 0, "config");
  if (!configRange) return {};

  const out: FlowchartFrontmatterConfig = {};
  // Detect indent of children under `config:`
  let childIndent = -1;
  for (let i = configRange.keyLine + 1; i < configRange.blockEnd; i++) {
    const t = fm[i]!.trim();
    if (!t || t.startsWith("#")) continue;
    childIndent = lineIndent(fm[i]!);
    break;
  }
  if (childIndent < 0) return out;

  // config.layout
  const layoutRange = findYamlBlockRange(fm, configRange.keyLine + 1, configRange.blockEnd, childIndent, "layout");
  if (layoutRange) {
    const val = fm[layoutRange.keyLine]!.slice(fm[layoutRange.keyLine]!.indexOf(":") + 1).replace(/\s+#.*$/, "");
    const layout = normalizeLayoutEngine(val);
    if (layout) out.layout = layout;
  }

  // config.flowchart.curve
  const flowRange = findYamlBlockRange(fm, configRange.keyLine + 1, configRange.blockEnd, childIndent, "flowchart");
  if (flowRange) {
    let flowChildIndent = -1;
    for (let i = flowRange.keyLine + 1; i < flowRange.blockEnd; i++) {
      const t = fm[i]!.trim();
      if (!t || t.startsWith("#")) continue;
      flowChildIndent = lineIndent(fm[i]!);
      break;
    }
    if (flowChildIndent > childIndent) {
      const curveRange = findYamlBlockRange(fm, flowRange.keyLine + 1, flowRange.blockEnd, flowChildIndent, "curve");
      if (curveRange) {
        const val = fm[curveRange.keyLine]!.slice(fm[curveRange.keyLine]!.indexOf(":") + 1).replace(/\s+#.*$/, "");
        const curve = normalizeCurveStyle(val);
        if (curve) out.flowchartCurve = curve;
      }
    }
  }

  // config.grid.{curve, placements}
  const gridRange = findYamlBlockRange(fm, configRange.keyLine + 1, configRange.blockEnd, childIndent, "grid");
  if (gridRange) {
    let gridChildIndent = -1;
    for (let i = gridRange.keyLine + 1; i < gridRange.blockEnd; i++) {
      const t = fm[i]!.trim();
      if (!t || t.startsWith("#")) continue;
      gridChildIndent = lineIndent(fm[i]!);
      break;
    }
    if (gridChildIndent > childIndent) {
      const gridCurveRange = findYamlBlockRange(
        fm,
        gridRange.keyLine + 1,
        gridRange.blockEnd,
        gridChildIndent,
        "curve",
      );
      if (gridCurveRange) {
        const val = fm[gridCurveRange.keyLine]!.slice(fm[gridCurveRange.keyLine]!.indexOf(":") + 1).replace(
          /\s+#.*$/,
          "",
        );
        const curve = normalizeCurveStyle(val);
        if (curve) out.gridCurve = curve;
      }

      const placementsRange = findYamlBlockRange(
        fm,
        gridRange.keyLine + 1,
        gridRange.blockEnd,
        gridChildIndent,
        "placements",
      );
      if (placementsRange) {
        let entryIndent = -1;
        for (let i = placementsRange.keyLine + 1; i < placementsRange.blockEnd; i++) {
          const t = fm[i]!.trim();
          if (!t || t.startsWith("#")) continue;
          entryIndent = lineIndent(fm[i]!);
          break;
        }
        if (entryIndent > gridChildIndent) {
          const placements: Record<string, GridPlacement> = {};
          let i = placementsRange.keyLine + 1;
          while (i < placementsRange.blockEnd) {
            const raw = fm[i]!;
            const t = raw.trim();
            if (!t || t.startsWith("#") || lineIndent(raw) !== entryIndent) {
              i++;
              continue;
            }
            const colon = t.indexOf(":");
            if (colon === -1) {
              i++;
              continue;
            }
            const id = stripOptionalQuotes(t.slice(0, colon).trim());
            const rest = t
              .slice(colon + 1)
              .replace(/\s+#.*$/, "")
              .trim();
            if (rest.startsWith("{")) {
              const parsed = parseFlowPlacementObject(rest);
              if (parsed) placements[id] = parsed;
              i++;
            } else {
              // Multi-line block mapping for this placement entry
              const blockObj: GridPlacement = {};
              let j = i + 1;
              while (j < placementsRange.blockEnd) {
                const subRaw = fm[j]!;
                const subTrim = subRaw.trim();
                if (!subTrim || subTrim.startsWith("#")) {
                  j++;
                  continue;
                }
                if (lineIndent(subRaw) <= entryIndent) break;
                const sc = subTrim.indexOf(":");
                if (sc !== -1) {
                  const sk = stripOptionalQuotes(subTrim.slice(0, sc).trim());
                  const sv = stripOptionalQuotes(
                    subTrim
                      .slice(sc + 1)
                      .replace(/\s+#.*$/, "")
                      .trim(),
                  );
                  if (sk === "row") {
                    const n = Number(sv);
                    if (Number.isInteger(n)) blockObj.row = n;
                  } else if (sk === "column") {
                    const n = Number(sv);
                    if (Number.isInteger(n)) blockObj.column = n;
                  } else if (sk === "horizontalAlign") {
                    const a = normalizeGridHAlign(sv);
                    if (a) blockObj.horizontalAlign = a;
                  } else if (sk === "verticalAlign") {
                    const a = normalizeGridVAlign(sv);
                    if (a) blockObj.verticalAlign = a;
                  }
                }
                j++;
              }
              if (
                blockObj.row !== undefined ||
                blockObj.column !== undefined ||
                blockObj.horizontalAlign ||
                blockObj.verticalAlign
              ) {
                placements[id] = blockObj;
              }
              i = j;
            }
          }
          if (Object.keys(placements).length > 0) out.gridPlacements = placements;
        }
      }
    }
  }

  return out;
}

function updateYamlChildScalar(
  fm: string[],
  parentStart: number,
  parentEnd: number,
  childIndent: number,
  key: string,
  value: string | undefined,
): string[] {
  const out = [...fm];
  const existing = findYamlBlockRange(out, parentStart, parentEnd, childIndent, key);
  const pad = " ".repeat(childIndent);
  if (value === undefined) {
    if (existing) out.splice(existing.keyLine, existing.blockEnd - existing.keyLine);
    return out;
  }
  const newLine = `${pad}${key}: ${value}`;
  if (existing) {
    out.splice(existing.keyLine, existing.blockEnd - existing.keyLine, newLine);
  } else {
    out.splice(parentEnd, 0, newLine);
  }
  return out;
}

function isYamlSectionEmpty(fm: string[], keyLine: number, blockEnd: number): boolean {
  for (let i = keyLine + 1; i < blockEnd; i++) {
    const t = fm[i]!.trim();
    if (t && !t.startsWith("#")) return false;
  }
  return true;
}

function writeFlowchartFrontmatter(source: string, patch: Partial<FlowchartFrontmatterConfig>): string {
  const lines = source.split("\n");
  const span = extractFrontmatterSpan(lines);
  let fm = span ? [...span.bodyLines] : [];

  const ensureConfig = () => {
    let range = findYamlBlockRange(fm, 0, fm.length, 0, "config");
    if (!range) {
      fm.push("config:");
      range = { keyLine: fm.length - 1, blockEnd: fm.length };
    }
    let childIndent = 2;
    for (let i = range.keyLine + 1; i < range.blockEnd; i++) {
      const t = fm[i]!.trim();
      if (t && !t.startsWith("#")) {
        childIndent = lineIndent(fm[i]!);
        break;
      }
    }
    return { range, childIndent };
  };

  if ("layout" in patch) {
    const nextLayout = patch.layout && patch.layout !== "elk" ? patch.layout : undefined;
    if (nextLayout !== undefined || findYamlBlockRange(fm, 0, fm.length, 0, "config")) {
      const { range, childIndent } = ensureConfig();
      const existing = findYamlBlockRange(fm, range.keyLine + 1, range.blockEnd, childIndent, "layout");
      const pad = " ".repeat(childIndent);
      if (nextLayout === undefined) {
        if (existing) fm.splice(existing.keyLine, existing.blockEnd - existing.keyLine);
      } else if (existing) {
        fm.splice(existing.keyLine, existing.blockEnd - existing.keyLine, `${pad}layout: ${nextLayout}`);
      } else {
        fm.splice(range.keyLine + 1, 0, `${pad}layout: ${nextLayout}`);
      }
    }
  }

  if ("flowchartCurve" in patch) {
    const nextCurve = patch.flowchartCurve;
    if (nextCurve !== undefined || findYamlBlockRange(fm, 0, fm.length, 0, "config")) {
      const { range: cfgRange, childIndent } = ensureConfig();
      let flowRange = findYamlBlockRange(fm, cfgRange.keyLine + 1, cfgRange.blockEnd, childIndent, "flowchart");
      if (nextCurve === undefined) {
        if (flowRange) {
          let subIndent = childIndent + 2;
          for (let i = flowRange.keyLine + 1; i < flowRange.blockEnd; i++) {
            const t = fm[i]!.trim();
            if (t && !t.startsWith("#")) {
              subIndent = lineIndent(fm[i]!);
              break;
            }
          }
          fm = updateYamlChildScalar(fm, flowRange.keyLine + 1, flowRange.blockEnd, subIndent, "curve", undefined);
          const refreshedCfg = findYamlBlockRange(fm, 0, fm.length, 0, "config");
          const refreshedFlow = refreshedCfg
            ? findYamlBlockRange(fm, refreshedCfg.keyLine + 1, refreshedCfg.blockEnd, childIndent, "flowchart")
            : null;
          if (refreshedFlow && isYamlSectionEmpty(fm, refreshedFlow.keyLine, refreshedFlow.blockEnd)) {
            fm.splice(refreshedFlow.keyLine, refreshedFlow.blockEnd - refreshedFlow.keyLine);
          }
        }
      } else {
        if (!flowRange) {
          fm.splice(cfgRange.blockEnd, 0, `${" ".repeat(childIndent)}flowchart:`);
          flowRange = { keyLine: cfgRange.blockEnd, blockEnd: cfgRange.blockEnd + 1 };
        }
        let subIndent = childIndent + 2;
        for (let i = flowRange.keyLine + 1; i < flowRange.blockEnd; i++) {
          const t = fm[i]!.trim();
          if (t && !t.startsWith("#")) {
            subIndent = lineIndent(fm[i]!);
            break;
          }
        }
        fm = updateYamlChildScalar(fm, flowRange.keyLine + 1, flowRange.blockEnd, subIndent, "curve", nextCurve);
      }
    }
  }

  if ("gridCurve" in patch) {
    const nextCurve = patch.gridCurve;
    if (nextCurve !== undefined || findYamlBlockRange(fm, 0, fm.length, 0, "config")) {
      const { range: cfgRange, childIndent } = ensureConfig();
      let gridRange = findYamlBlockRange(fm, cfgRange.keyLine + 1, cfgRange.blockEnd, childIndent, "grid");
      if (nextCurve === undefined) {
        if (gridRange) {
          let subIndent = childIndent + 2;
          for (let i = gridRange.keyLine + 1; i < gridRange.blockEnd; i++) {
            const t = fm[i]!.trim();
            if (t && !t.startsWith("#")) {
              subIndent = lineIndent(fm[i]!);
              break;
            }
          }
          fm = updateYamlChildScalar(fm, gridRange.keyLine + 1, gridRange.blockEnd, subIndent, "curve", undefined);
          const refreshedCfg = findYamlBlockRange(fm, 0, fm.length, 0, "config");
          const refreshedGrid = refreshedCfg
            ? findYamlBlockRange(fm, refreshedCfg.keyLine + 1, refreshedCfg.blockEnd, childIndent, "grid")
            : null;
          if (refreshedGrid && isYamlSectionEmpty(fm, refreshedGrid.keyLine, refreshedGrid.blockEnd)) {
            fm.splice(refreshedGrid.keyLine, refreshedGrid.blockEnd - refreshedGrid.keyLine);
          }
        }
      } else {
        if (!gridRange) {
          fm.splice(cfgRange.blockEnd, 0, `${" ".repeat(childIndent)}grid:`);
          gridRange = { keyLine: cfgRange.blockEnd, blockEnd: cfgRange.blockEnd + 1 };
        }
        let subIndent = childIndent + 2;
        for (let i = gridRange.keyLine + 1; i < gridRange.blockEnd; i++) {
          const t = fm[i]!.trim();
          if (t && !t.startsWith("#")) {
            subIndent = lineIndent(fm[i]!);
            break;
          }
        }
        fm = updateYamlChildScalar(fm, gridRange.keyLine + 1, gridRange.blockEnd, subIndent, "curve", nextCurve);
      }
    }
  }

  if ("gridPlacements" in patch) {
    const cleanEntries: Array<[string, GridPlacement]> = [];
    if (patch.gridPlacements) {
      for (const [id, rawPlacement] of Object.entries(patch.gridPlacements)) {
        const clean = normalizeGridPlacement(rawPlacement);
        if (clean) cleanEntries.push([id, clean]);
      }
    }
    if (cleanEntries.length > 0 || findYamlBlockRange(fm, 0, fm.length, 0, "config")) {
      const { range: cfgRange, childIndent } = ensureConfig();
      let gridRange = findYamlBlockRange(fm, cfgRange.keyLine + 1, cfgRange.blockEnd, childIndent, "grid");
      if (cleanEntries.length === 0) {
        if (gridRange) {
          let subIndent = childIndent + 2;
          for (let i = gridRange.keyLine + 1; i < gridRange.blockEnd; i++) {
            const t = fm[i]!.trim();
            if (t && !t.startsWith("#")) {
              subIndent = lineIndent(fm[i]!);
              break;
            }
          }
          const plRange = findYamlBlockRange(fm, gridRange.keyLine + 1, gridRange.blockEnd, subIndent, "placements");
          if (plRange) fm.splice(plRange.keyLine, plRange.blockEnd - plRange.keyLine);
          const refreshedCfg = findYamlBlockRange(fm, 0, fm.length, 0, "config");
          const refreshedGrid = refreshedCfg
            ? findYamlBlockRange(fm, refreshedCfg.keyLine + 1, refreshedCfg.blockEnd, childIndent, "grid")
            : null;
          if (refreshedGrid && isYamlSectionEmpty(fm, refreshedGrid.keyLine, refreshedGrid.blockEnd)) {
            fm.splice(refreshedGrid.keyLine, refreshedGrid.blockEnd - refreshedGrid.keyLine);
          }
        }
      } else {
        if (!gridRange) {
          fm.splice(cfgRange.blockEnd, 0, `${" ".repeat(childIndent)}grid:`);
          gridRange = { keyLine: cfgRange.blockEnd, blockEnd: cfgRange.blockEnd + 1 };
        }
        let subIndent = childIndent + 2;
        for (let i = gridRange.keyLine + 1; i < gridRange.blockEnd; i++) {
          const t = fm[i]!.trim();
          if (t && !t.startsWith("#")) {
            subIndent = lineIndent(fm[i]!);
            break;
          }
        }
        const entryPad = " ".repeat(subIndent + 2);
        const blockLines = [
          `${" ".repeat(subIndent)}placements:`,
          ...cleanEntries.map(([id, pl]) => `${entryPad}${formatYamlKey(id)}: ${formatGridPlacementFlow(pl)}`),
        ];
        const plRange = findYamlBlockRange(fm, gridRange.keyLine + 1, gridRange.blockEnd, subIndent, "placements");
        if (plRange) {
          fm.splice(plRange.keyLine, plRange.blockEnd - plRange.keyLine, ...blockLines);
        } else {
          fm.splice(gridRange.blockEnd, 0, ...blockLines);
        }
      }
    }
  }

  // Drop empty `config:` section if nothing remains inside it.
  const finalCfg = findYamlBlockRange(fm, 0, fm.length, 0, "config");
  if (finalCfg && isYamlSectionEmpty(fm, finalCfg.keyLine, finalCfg.blockEnd)) {
    fm.splice(finalCfg.keyLine, finalCfg.blockEnd - finalCfg.keyLine);
  }

  const hasContent = fm.some((l) => l.trim() !== "");
  if (span) {
    if (hasContent) {
      const next = [...lines.slice(0, span.startLine), "---", ...fm, "---", ...lines.slice(span.endLine + 1)];
      return next.join("\n");
    }
    // Remove empty frontmatter cleanly.
    const rest = [...lines.slice(0, span.startLine), ...lines.slice(span.endLine + 1)];
    while (rest.length > 0 && rest[0]!.trim() === "" && span.startLine === 0) rest.shift();
    return rest.join("\n");
  }
  if (!hasContent) return source;
  return ["---", ...fm, "---", ...lines].join("\n");
}

function parseLinkStyleProps(raw: string): FlowchartEdgeLinkStyle {
  const out: FlowchartEdgeLinkStyle = {};
  let rest = raw.trim();
  const interpMatch = rest.match(/^interpolate\s+(\w+)(?:\s+(.*))?$/);
  if (interpMatch) {
    const curve = normalizeCurveStyle(interpMatch[1]);
    if (curve) out.interpolate = curve;
    rest = (interpMatch[2] ?? "").trim();
  }
  for (const part of rest.split(",")) {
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
  const cssParts: string[] = [];
  if (style.stroke) cssParts.push(`stroke:${style.stroke}`);
  if (style.strokeWidth) cssParts.push(`stroke-width:${style.strokeWidth}`);
  const tokens: string[] = [];
  if (style.interpolate) tokens.push(`interpolate ${style.interpolate}`);
  if (cssParts.length > 0) tokens.push(cssParts.join(","));
  return tokens.join(" ");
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

/** Splits a flowchart line on top-level `;` separators (outside quotes, brackets, braces, parens, and `#entity;` codes). */
function splitLineStatements(line: string): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let inQuotes = false;
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let segStart = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === ";" && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) {
      // Do not split on Mermaid `#entity;` codes like `#59;` or `#quot;`.
      if (/#[A-Za-z0-9]+$/.test(line.slice(segStart, i))) continue;
      out.push({ text: line.slice(segStart, i), offset: segStart });
      segStart = i + 1;
    }
  }
  if (segStart <= line.length) {
    out.push({ text: line.slice(segStart), offset: segStart });
  }
  return out;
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

  const registerNode = (tok: ParsedNodeToken, lineIndex: number, colOffset: number, subgraphId: string | null) => {
    if (RESERVED_FLOWCHART_KEYWORDS.has(tok.id)) return;
    const startCol = colOffset + tok.startCol;
    const endCol = colOffset + tok.endCol;
    const existing = nodeMap.get(tok.id);
    if (!existing) {
      nodeMap.set(tok.id, {
        id: tok.id,
        label: tok.label,
        shape: tok.shape,
        ...(tok.rawShape ? { rawShape: tok.rawShape } : {}),
        explicitShape: tok.explicitShape,
        lineIndex,
        startCol,
        endCol,
        subgraphId,
      });
      nodeOrder.push(tok.id);
    } else {
      // Upgrade bare reference to explicit shape/label if declared later.
      if (!existing.explicitShape && tok.explicitShape) {
        existing.label = tok.label;
        existing.shape = tok.shape;
        existing.rawShape = tok.rawShape;
        existing.explicitShape = true;
        existing.lineIndex = lineIndex;
        existing.startCol = startCol;
        existing.endCol = endCol;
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
    const uncommented = stripInlineComment(rawLine);
    const statements = splitLineStatements(uncommented);

    for (const stmt of statements) {
      const t = stmt.text.trim();
      if (!t) continue;

      // Subgraph start
      const sgMatch = t.match(/^subgraph\s+(.+)$/i);
      if (sgMatch) {
        const rest = sgMatch[1]!.trim();
        let id = `sg${subgraphs.length + 1}`;
        let title = rest;
        const bracketMatch = rest.match(/^([\p{L}\p{N}_-]+)\s*\[(.+)\]$/u);
        if (bracketMatch) {
          id = bracketMatch[1]!;
          title = stripOptionalQuotes(bracketMatch[2]!);
        } else if (rest.startsWith('"') && rest.endsWith('"')) {
          title = stripOptionalQuotes(rest);
          id = title.replace(/[^\p{L}\p{N}_]+/gu, "_") || id;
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

      // Node or subgraph style: `style A fill:#...,stroke:#...`
      const styleMatch = t.match(/^style\s+([\p{L}\p{N}_-]+)\s+(.+)$/u);
      if (styleMatch) {
        const targetId = styleMatch[1]!;
        const props = parseStyleProps(styleMatch[2]!);
        const node = nodeMap.get(targetId);
        if (node) {
          node.style = { ...node.style, ...props };
          node.styleLineIndex = lineIndex;
        } else {
          const sg = subgraphs.find((s) => s.id === targetId);
          if (sg) {
            sg.style = { ...sg.style, ...props };
            sg.styleLineIndex = lineIndex;
          }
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

      // Edge attribute line: `e1@{ curve: linear, ... }` (Mermaid 11.10+/12.4.1 named edge properties)
      const edgeAttrMatch = t.match(/^([\p{L}\p{N}_-]+)@\{([^}]*)\}$/u);
      if (edgeAttrMatch) {
        const edgeObj = edges.find((e) => e.edgeId === edgeAttrMatch[1]);
        if (edgeObj) {
          const curveMatch = edgeAttrMatch[2]!.match(/\bcurve\s*:\s*([A-Za-z]+)/);
          const curve = normalizeCurveStyle(curveMatch?.[1]);
          if (curve) {
            edgeObj.linkStyle = { ...edgeObj.linkStyle, interpolate: curve };
          }
          continue;
        }
      }

      // Skip directives we don't turn into nodes.
      const firstWord = t.split(/\s+/)[0] ?? "";
      if (RESERVED_FLOWCHART_KEYWORDS.has(firstWord)) continue;

      const currentSubgraph = subgraphStack.length > 0 ? subgraphStack[subgraphStack.length - 1]!.id : null;

      // Parse node group (supports `&` multi-node links like `A & B --> C & D`) and any chained edges in this statement.
      let prevGroup = readNodeGroupAt(stmt.text, 0);
      if (!prevGroup) continue;
      for (const tok of prevGroup.nodes) {
        registerNode(tok, lineIndex, stmt.offset, currentSubgraph);
      }

      let cursor = prevGroup.endCol;
      while (cursor < stmt.text.length) {
        const op = readEdgeOperatorAt(stmt.text, cursor);
        if (!op) break;
        const nextGroup = readNodeGroupAt(stmt.text, op.endCol);
        if (!nextGroup) break;
        for (const tok of nextGroup.nodes) {
          registerNode(tok, lineIndex, stmt.offset, currentSubgraph);
        }
        const expandedFromAmpersand = prevGroup.nodes.length > 1 || nextGroup.nodes.length > 1;
        for (const src of prevGroup.nodes) {
          for (const dst of nextGroup.nodes) {
            edges.push({
              index: edges.length,
              from: src.id,
              to: dst.id,
              label: op.label,
              lineStyle: op.lineStyle,
              arrowhead: op.arrowhead,
              ...(op.edgeId ? { edgeId: op.edgeId } : {}),
              ...(expandedFromAmpersand ? { expandedFromAmpersand: true } : {}),
              lineIndex,
              opStartCol: stmt.offset + op.startCol,
              opEndCol: stmt.offset + op.endCol,
            });
          }
        }
        prevGroup = nextGroup;
        cursor = nextGroup.endCol;
      }
    }
  }

  // Second pass: link any `style` / `linkStyle` lines that appeared before declarations.
  for (let lineIndex = first.index + 1; lineIndex < lines.length; lineIndex++) {
    for (const stmt of splitLineStatements(stripInlineComment(lines[lineIndex]!))) {
      const t = stmt.text.trim();
      const styleMatch = t.match(/^style\s+([\p{L}\p{N}_-]+)\s+(.+)$/u);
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
  }

  const frontmatter = parseFlowchartFrontmatter(source);

  return {
    keyword,
    direction,
    headerLineIndex: first.index,
    ...(frontmatter.layout ? { layout: frontmatter.layout } : {}),
    ...(frontmatter.flowchartCurve ? { flowchartCurve: frontmatter.flowchartCurve } : {}),
    ...(frontmatter.gridCurve ? { gridCurve: frontmatter.gridCurve } : {}),
    ...(frontmatter.gridPlacements ? { gridPlacements: frontmatter.gridPlacements } : {}),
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
  // Insert before trailing blank lines and before any `%% openidea-layout:` footer line.
  while (insertAt > 0 && out[insertAt - 1]!.trim() === "") insertAt--;
  for (let i = 0; i < out.length; i++) {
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
  // Keep subgraph `direction` lines that matched the previous root direction in sync so re-orienting stays consistent.
  const normDir = (d: string) => {
    const up = d.toUpperCase();
    return up === "TD" ? "TB" : up;
  };
  const prevNorm = normDir(model.direction);
  for (const sg of model.subgraphs) {
    for (let i = sg.startLine + 1; i < sg.endLine; i++) {
      const m = lines[i]!.match(/^(\s*direction\s+)(TD|TB|LR|RL|BT)\b/i);
      if (m && normDir(m[2]!) === prevNorm) {
        lines[i] = lines[i]!.replace(/^(\s*direction\s+)(TD|TB|LR|RL|BT)\b/i, `$1${direction}`);
        break;
      }
    }
  }
  const next = lines.join("\n");
  // Drop pinned absolute positions and cluster rects when changing diagram orientation so Dagre re-orients cleanly.
  const layout = parseMermaidLayout(next);
  if (
    (layout.pos && Object.keys(layout.pos).length > 0) ||
    (layout.clusters && Object.keys(layout.clusters).length > 0)
  ) {
    return writeMermaidLayout(next, {
      nodes: layout.nodes,
      ...(layout.size ? { size: layout.size } : {}),
      ...(layout.edges ? { edges: layout.edges } : {}),
    });
  }
  return next;
}

/** Sets or clears Mermaid 12.4.1's standard `config.layout` (`elk` / `dagre` / `grid`) in YAML frontmatter. */
export function setFlowchartLayout(source: string, layout: FlowchartLayoutEngine): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  return writeFlowchartFrontmatter(source, { layout: layout === "elk" ? undefined : layout });
}

/**
 * Sets or clears the diagram-level edge curve style in standard Mermaid 12.4.1 YAML frontmatter:
 * - Under `grid` layout, writes `config.grid.curve`.
 * - Under `dagre` layout, writes `config.flowchart.curve`.
 * - Under default `elk` layout (where ELK ignores `flowchart.curve`), switches `config.layout` to `dagre`
 *   when setting an explicit curve so the change renders visibly in Mermaid 12.4.1.
 */
export function setFlowchartCurve(source: string, curve: FlowchartCurveStyle | null): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const activeLayout = model.layout ?? "elk";
  if (activeLayout === "grid") {
    return writeFlowchartFrontmatter(source, { gridCurve: curve ?? undefined });
  }
  if (curve === null) {
    return writeFlowchartFrontmatter(source, { flowchartCurve: undefined });
  }
  return writeFlowchartFrontmatter(source, {
    ...(activeLayout === "elk" ? { layout: "dagre" } : {}),
    flowchartCurve: curve,
  });
}

/**
 * Sets or clears a single edge's curve interpolation using standard Mermaid `linkStyle <idx> interpolate <curve>`.
 * Under default `elk` layout (which ignores per-edge interpolation), switches `config.layout` to `dagre`
 * so the curve takes visible effect immediately in Mermaid 12.4.1.
 */
export function setFlowchartEdgeCurve(source: string, edgeIndex: number, curve: FlowchartCurveStyle | null): string {
  const model = parseFlowchart(source);
  if (!model || !model.edges[edgeIndex]) return source;
  let next = setFlowchartEdgeLinkStyle(source, edgeIndex, { interpolate: curve ?? undefined });
  if (curve && (!model.layout || model.layout === "elk")) {
    next = writeFlowchartFrontmatter(next, { layout: "dagre" });
  }
  return next;
}

/**
 * Sets or clears a node or subgraph's placement in Mermaid 12.4.1 `config.grid.placements`.
 * Automatically ensures `config.layout: grid` when adding or updating a placement.
 */
export function setFlowchartGridPlacement(source: string, targetId: string, placement: GridPlacement | null): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const current: Record<string, GridPlacement> = { ...(model.gridPlacements ?? {}) };
  const clean = normalizeGridPlacement(placement);
  if (!clean) {
    delete current[targetId];
    return writeFlowchartFrontmatter(source, {
      gridPlacements: Object.keys(current).length > 0 ? current : undefined,
    });
  }
  current[targetId] = clean;
  return writeFlowchartFrontmatter(source, {
    layout: "grid",
    gridPlacements: current,
  });
}

function pruneFlowchartGridPlacements(source: string, removedIds: ReadonlySet<string>): string {
  if (removedIds.size === 0) return source;
  const fm = parseFlowchartFrontmatter(source);
  if (!fm.gridPlacements) return source;
  let changed = false;
  const next: Record<string, GridPlacement> = {};
  for (const [id, pl] of Object.entries(fm.gridPlacements)) {
    if (removedIds.has(id)) {
      changed = true;
      continue;
    }
    next[id] = pl;
  }
  if (!changed) return source;
  return writeFlowchartFrontmatter(source, {
    gridPlacements: Object.keys(next).length > 0 ? next : undefined,
  });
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
  const replacement = formatFlowchartNodeToken(node.id, newLabel, node.shape, node.rawShape);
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
    if (!v) {
      delete merged[k];
    } else if (k === "textAlign") {
      if (v === "left" || v === "center" || v === "right") merged.textAlign = v;
    } else {
      merged[k] = v;
    }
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

function rewriteEdgeLineExpandingAmpersand(
  model: FlowchartModel,
  lines: string[],
  edgeLineIndex: number,
  mapEdge: (e: FlowchartEdge) => {
    from: string;
    to: string;
    lineStyle: FlowchartEdgeLineStyle;
    arrowhead: FlowchartEdgeArrowhead;
    label: string;
    edgeId?: string;
  } | null,
): string[] {
  const nextLines = [...lines];
  const rawLine = nextLines[edgeLineIndex]!;
  const indent = rawLine.match(/^(\s*)/)?.[1] ?? detectIndent(nextLines, model.headerLineIndex);
  const sameLineEdges = model.edges.filter((e) => e.lineIndex === edgeLineIndex);

  // Preserve explicit shape/label declarations for any node originally declared on this edge line.
  const hoistedDecls: string[] = [];
  const emittedDecl = new Set<string>();
  const hoistIfDeclaredHere = (nodeId: string) => {
    if (emittedDecl.has(nodeId)) return;
    const node = model.nodes.find((n) => n.id === nodeId);
    if (!node || node.lineIndex !== edgeLineIndex || !node.explicitShape) return;
    emittedDecl.add(nodeId);
    hoistedDecls.push(`${indent}${formatFlowchartNodeToken(node.id, node.label, node.shape, node.rawShape)}`);
  };

  for (const e of sameLineEdges) {
    hoistIfDeclaredHere(e.from);
    hoistIfDeclaredHere(e.to);
  }

  const rebuiltEdges: string[] = [];
  for (const e of sameLineEdges) {
    const mapped = mapEdge(e);
    if (!mapped) continue;
    const op = formatFlowchartEdgeOperator(mapped.lineStyle, mapped.arrowhead, mapped.label, mapped.edgeId);
    rebuiltEdges.push(`${indent}${mapped.from} ${op} ${mapped.to}`);
  }

  nextLines.splice(edgeLineIndex, 1, ...hoistedDecls, ...rebuiltEdges);
  return nextLines;
}

export function renameFlowchartEdge(source: string, edgeIndex: number, newLabel: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const edge = model.edges[edgeIndex];
  if (!edge) return source;
  const lines = source.split("\n");
  if (edge.expandedFromAmpersand) {
    return rewriteEdgeLineExpandingAmpersand(model, lines, edge.lineIndex, (e) => ({
      from: e.from,
      to: e.to,
      lineStyle: e.lineStyle,
      arrowhead: e.arrowhead,
      label: e.index === edgeIndex ? newLabel : e.label,
      edgeId: e.edgeId,
    })).join("\n");
  }
  const line = lines[edge.lineIndex]!;
  const replacement = formatFlowchartEdgeOperator(edge.lineStyle, edge.arrowhead, newLabel, edge.edgeId);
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
  const nextStyle = patch.lineStyle ?? edge.lineStyle;
  const nextArrow = patch.arrowhead ?? edge.arrowhead;
  if (edge.expandedFromAmpersand) {
    return rewriteEdgeLineExpandingAmpersand(model, lines, edge.lineIndex, (e) => ({
      from: e.from,
      to: e.to,
      lineStyle: e.index === edgeIndex ? nextStyle : e.lineStyle,
      arrowhead: e.index === edgeIndex ? nextArrow : e.arrowhead,
      label: e.label,
      edgeId: e.edgeId,
    })).join("\n");
  }
  const line = lines[edge.lineIndex]!;
  const replacement = formatFlowchartEdgeOperator(nextStyle, nextArrow, edge.label, edge.edgeId);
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
  if ("stroke" in patch) {
    if (patch.stroke) merged.stroke = patch.stroke;
    else delete merged.stroke;
  }
  if ("strokeWidth" in patch) {
    if (patch.strokeWidth) merged.strokeWidth = patch.strokeWidth;
    else delete merged.strokeWidth;
  }
  if ("interpolate" in patch) {
    if (patch.interpolate) merged.interpolate = patch.interpolate;
    else delete merged.interpolate;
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
    ...(layout.size ? { size: layout.size } : {}),
    ...(layout.clusters ? { clusters: layout.clusters } : {}),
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
  return rewriteEdgeLineExpandingAmpersand(model, lines, edge.lineIndex, (e) => ({
    from: e.index === edgeIndex ? nextFrom : e.from,
    to: e.index === edgeIndex ? nextTo : e.to,
    lineStyle: e.lineStyle,
    arrowhead: e.arrowhead,
    label: e.label,
    edgeId: e.edgeId,
  })).join("\n");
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

  const lines = rewriteEdgeLineExpandingAmpersand(model, source.split("\n"), edge.lineIndex, (e) =>
    e.index === edgeIndex
      ? null
      : {
          from: e.from,
          to: e.to,
          lineStyle: e.lineStyle,
          arrowhead: e.arrowhead,
          label: e.label,
          edgeId: e.edgeId,
        },
  );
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
    const styleMatch = trimmed.match(/^style\s+([\p{L}\p{N}_-]+)\s+/u);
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
            nextLines.push(`${lineIndent}${formatFlowchartNodeToken(n.id, n.label, n.shape, n.rawShape)}`);
          }
        }
        for (const e of survivingEdges) {
          const op = formatFlowchartEdgeOperator(e.lineStyle, e.arrowhead, e.label, e.edgeId);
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

  const remapped = pruneFlowchartGridPlacements(remapLinkStyleIndices(nextLines, removedEdges).join("\n"), targetSet);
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
  let nextSizeLayout: Record<string, [number, number]> | undefined;
  if (prevLayout.size) {
    const filteredSize: Record<string, [number, number]> = {};
    for (const [id, sz] of Object.entries(prevLayout.size)) {
      if (!targetSet.has(id)) filteredSize[id] = sz;
    }
    if (Object.keys(filteredSize).length > 0) nextSizeLayout = filteredSize;
  }
  const nextLayout = remapLayoutEdges(
    {
      nodes: nextNodesLayout,
      ...(nextPosLayout ? { pos: nextPosLayout } : {}),
      ...(nextSizeLayout ? { size: nextSizeLayout } : {}),
      ...(prevLayout.clusters ? { clusters: prevLayout.clusters } : {}),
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

  // In grid layout, offset duplicated nodes to the next column when the originals have explicit grid placements.
  if (model.layout === "grid" && model.gridPlacements) {
    for (const [origId, copyId] of idMap) {
      const pl = model.gridPlacements[origId];
      if (pl && (pl.row !== undefined || pl.column !== undefined)) {
        current = setFlowchartGridPlacement(current, copyId, {
          ...pl,
          column: (pl.column ?? 1) + 1,
        });
      }
    }
  }

  // Offset duplicated nodes slightly if layout offsets exist and preserve custom sizes.
  const layout = parseMermaidLayout(current);
  let touchedLayout = false;
  for (const [origId, copyId] of idMap) {
    const pt = layout.nodes[origId];
    if (pt) {
      layout.nodes[copyId] = [pt[0] + 32, pt[1] + 32];
      touchedLayout = true;
    }
    const sz = layout.size?.[origId];
    if (sz) {
      layout.size = { ...(layout.size ?? {}), [copyId]: [sz[0], sz[1]] };
      touchedLayout = true;
    }
  }
  if (touchedLayout) {
    current = writeMermaidLayout(current, layout);
  }
  return { source: current, newIds };
}

export function createFlowchartSubgraph(
  source: string,
  options?: {
    nodeIds?: readonly string[];
    title?: string;
    newNodeLabel?: string;
    style?: FlowchartNodeStyle;
  },
): { source: string; subgraphId: string; newNodeId?: string } {
  const model = parseFlowchart(source);
  if (!model) return { source, subgraphId: "" };
  const existingSgIds = new Set(model.subgraphs.map((s) => s.id));
  let n = 1;
  while (existingSgIds.has(`sg${n}`)) n++;
  const sgId = `sg${n}`;
  const safeTitle = (options?.title ?? "Group").trim() || "Group";
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);
  const members = (options?.nodeIds ?? []).filter((id) => model.nodes.some((node) => node.id === id));

  let newNodeId: string | undefined;
  let bodyLines: string[];
  if (members.length > 0) {
    bodyLines = members.map((id) => `${indent}  ${id}`);
  } else {
    const existingNodes = new Set(model.nodes.map((node) => node.id));
    newNodeId = nextNodeId(existingNodes);
    const label = options?.newNodeLabel ?? "New node";
    bodyLines = [`${indent}  ${formatFlowchartNodeToken(newNodeId, label, "rect")}`];
  }

  const block = [
    `${indent}subgraph ${sgId} ["${escapeMermaidQuotedText(safeTitle)}"]`,
    `${indent}  direction ${model.direction}`,
    ...bodyLines,
    `${indent}end`,
  ];
  if (options?.style) {
    const serialized = serializeStyleProps(options.style);
    if (serialized) block.push(`${indent}style ${sgId} ${serialized}`);
  }
  return {
    source: insertBeforeFooter(lines, block).join("\n"),
    subgraphId: sgId,
    ...(newNodeId ? { newNodeId } : {}),
  };
}

export function setFlowchartSubgraphStyle(
  source: string,
  subgraphId: string,
  stylePatch: Partial<FlowchartNodeStyle> | null,
): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const sg = model.subgraphs.find((s) => s.id === subgraphId);
  if (!sg) return source;
  const lines = source.split("\n");
  const indent = detectIndent(lines, model.headerLineIndex);

  if (stylePatch === null) {
    if (sg.styleLineIndex !== undefined) lines.splice(sg.styleLineIndex, 1);
    return lines.join("\n");
  }

  const merged: FlowchartNodeStyle = { ...(sg.style ?? {}) };
  for (const [k, v] of Object.entries(stylePatch) as Array<[keyof FlowchartNodeStyle, string | undefined]>) {
    if (!v) {
      delete merged[k];
    } else if (k === "textAlign") {
      if (v === "left" || v === "center" || v === "right") merged.textAlign = v;
    } else {
      merged[k] = v;
    }
  }
  const serialized = serializeStyleProps(merged);
  if (!serialized) {
    if (sg.styleLineIndex !== undefined) lines.splice(sg.styleLineIndex, 1);
    return lines.join("\n");
  }

  const styleLine = `${indent}style ${subgraphId} ${serialized}`;
  if (sg.styleLineIndex !== undefined) {
    const lead = lines[sg.styleLineIndex]!.match(/^(\s*)/)?.[1] ?? indent;
    lines[sg.styleLineIndex] = `${lead}style ${subgraphId} ${serialized}`;
    return lines.join("\n");
  }
  return insertBeforeFooter(lines, [styleLine]).join("\n");
}

export function ungroupFlowchartSubgraph(source: string, subgraphId: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const sg = model.subgraphs.find((s) => s.id === subgraphId);
  if (!sg) return source;

  const lines = source.split("\n");
  const outerLead = lines[sg.startLine]!.match(/^(\s*)/)?.[1] ?? "";
  // Determine the single extra indentation level inside the subgraph so inner lines unindent cleanly.
  let innerExtra = "  ";
  for (let i = sg.startLine + 1; i < sg.endLine; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) continue;
    const lead = raw.match(/^(\s*)/)?.[1] ?? "";
    if (lead.length > outerLead.length && lead.startsWith(outerLead)) {
      innerExtra = lead.slice(outerLead.length);
      break;
    }
  }

  const removeLines = new Set<number>([sg.startLine, sg.endLine]);
  // Also drop a direct `direction <dir>` line inside this subgraph so ungrouping doesn't leak it to root.
  for (let i = sg.startLine + 1; i < sg.endLine; i++) {
    if (/^\s*direction\s+(?:TD|TB|LR|RL|BT)\s*$/i.test(lines[i]!)) {
      const inChildSg = model.subgraphs.some((c) => c.id !== sg.id && i > c.startLine && i < c.endLine);
      if (!inChildSg) removeLines.add(i);
    }
  }
  const sgStyleRe = new RegExp(`^\\s*style\\s+${subgraphId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`);
  for (let i = 0; i < lines.length; i++) {
    if (sgStyleRe.test(lines[i]!)) removeLines.add(i);
  }

  const nextLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (removeLines.has(i)) continue;
    let line = lines[i]!;
    if (i > sg.startLine && i < sg.endLine && innerExtra && line.startsWith(outerLead + innerExtra)) {
      line = outerLead + line.slice(outerLead.length + innerExtra.length);
    }
    nextLines.push(line);
  }

  const ungrouped = pruneFlowchartGridPlacements(nextLines.join("\n"), new Set([subgraphId]));
  const layout = parseMermaidLayout(ungrouped);
  if (layout.clusters?.[subgraphId]) {
    const nextClusters = { ...layout.clusters };
    delete nextClusters[subgraphId];
    return writeMermaidLayout(ungrouped, {
      ...layout,
      ...(Object.keys(nextClusters).length > 0 ? { clusters: nextClusters } : { clusters: undefined }),
    });
  }
  return ungrouped;
}

export function deleteFlowchartSubgraph(source: string, subgraphId: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const sg = model.subgraphs.find((s) => s.id === subgraphId);
  if (!sg) return source;

  // Collect this subgraph and any nested descendant subgraphs + their member nodes.
  const targetSgs = new Set<string>([subgraphId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const candidate of model.subgraphs) {
      if (candidate.parentId && targetSgs.has(candidate.parentId) && !targetSgs.has(candidate.id)) {
        targetSgs.add(candidate.id);
        expanded = true;
      }
    }
  }
  const memberIds = model.nodes.filter((n) => n.subgraphId && targetSgs.has(n.subgraphId)).map((n) => n.id);

  let current = memberIds.length > 0 ? deleteFlowchartNodes(source, memberIds) : source;
  const reParsed = parseFlowchart(current);
  const reSg = reParsed?.subgraphs.find((s) => s.id === subgraphId);
  if (reSg) {
    const lines = current.split("\n");
    const styleLineIndices = new Set<number>();
    const targetStyleRes = [...targetSgs].map(
      (id) => new RegExp(`^\\s*style\\s+${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`),
    );
    for (let i = 0; i < lines.length; i++) {
      if (targetStyleRes.some((re) => re.test(lines[i]!))) styleLineIndices.add(i);
    }
    const nextLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (i >= reSg.startLine && i <= reSg.endLine) continue;
      if (styleLineIndices.has(i)) continue;
      nextLines.push(lines[i]!);
    }
    current = nextLines.join("\n");
  }

  current = pruneFlowchartGridPlacements(current, targetSgs);
  const layout = parseMermaidLayout(current);
  if (layout.clusters) {
    const nextClusters: Record<string, [number, number, number, number]> = {};
    for (const [id, rect] of Object.entries(layout.clusters)) {
      if (!targetSgs.has(id)) nextClusters[id] = rect;
    }
    return writeMermaidLayout(current, {
      ...layout,
      ...(Object.keys(nextClusters).length > 0 ? { clusters: nextClusters } : { clusters: undefined }),
    });
  }
  return current;
}

export function moveNodeToSubgraph(source: string, nodeId: string, targetSubgraphId: string | null): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const node = model.nodes.find((n) => n.id === nodeId);
  if (!node || node.subgraphId === targetSubgraphId) return source;

  const lines = source.split("\n");
  const rootIndent = detectIndent(lines, model.headerLineIndex);
  let hoistedToken: string | null = null;
  const hoistedEdgeLines: string[] = [];

  // Remove standalone references and hoist edges referencing `nodeId` out of the old subgraph so Mermaid
  // actually detaches `nodeId` from `oldSg`.
  if (node.subgraphId) {
    const oldSg = model.subgraphs.find((s) => s.id === node.subgraphId);
    if (oldSg) {
      const sgIndent = `${lines[oldSg.startLine]!.match(/^(\s*)/)?.[1] ?? "  "}  `;
      const keepMembersInOld = new Set<string>();
      const removeIndices = new Set<number>();

      for (let i = oldSg.startLine + 1; i < oldSg.endLine; i++) {
        const raw = lines[i]!;
        const trimmed = stripInlineComment(raw).replace(/;\s*$/, "").trim();
        if (!trimmed || trimmed.startsWith("%%")) continue;
        const tok = readNodeTokenAt(trimmed, 0);
        if (!tok) continue;
        const afterFirst = trimmed.slice(tok.endCol).trim();
        if (afterFirst === "") {
          if (tok.id === nodeId) {
            if (tok.explicitShape) hoistedToken = formatFlowchartNodeToken(node.id, node.label, node.shape);
            removeIndices.add(i);
          }
          continue;
        }
        // Check whether this edge line inside oldSg mentions `nodeId`.
        const lineEdges = model.edges.filter((ed) => ed.lineIndex === i);
        if (lineEdges.some((ed) => ed.from === nodeId || ed.to === nodeId)) {
          removeIndices.add(i);
          hoistedEdgeLines.push(`${rootIndent}${trimmed}`);
          for (const ed of lineEdges) {
            if (ed.from !== nodeId) keepMembersInOld.add(ed.from);
            if (ed.to !== nodeId) keepMembersInOld.add(ed.to);
          }
        }
      }

      if (removeIndices.size > 0) {
        // Ensure sibling endpoints from hoisted edges remain members of oldSg.
        const remainingOldText = lines
          .filter((_, idx) => idx > oldSg.startLine && idx < oldSg.endLine && !removeIndices.has(idx))
          .join("\n");
        const preserveLines: string[] = [];
        for (const otherId of keepMembersInOld) {
          const escapedOther = otherId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const otherRe = new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escapedOther}(?:$|[^\\p{L}\\p{N}_-])`, "u");
          if (!otherRe.test(remainingOldText)) {
            preserveLines.push(`${sgIndent}${otherId}`);
          }
        }
        // Splice out removed indices from bottom to top, inserting preserveLines before oldSg's `end`.
        const sortedRemove = [...removeIndices].sort((a, b) => b - a);
        for (const idx of sortedRemove) lines.splice(idx, 1);
        if (preserveLines.length > 0) {
          const newEnd = oldSg.endLine - sortedRemove.length;
          lines.splice(newEnd, 0, ...preserveLines);
        }
      }
    }
  }

  let nextLines = lines;
  if (hoistedEdgeLines.length > 0) {
    nextLines = insertBeforeFooter(nextLines, hoistedEdgeLines);
  }

  if (targetSubgraphId === null) {
    if (hoistedToken) {
      nextLines = insertBeforeFooter(nextLines, [`${rootIndent}${hoistedToken}`]);
    }
    return nextLines.join("\n");
  }

  const reParsed = parseFlowchart(nextLines.join("\n"));
  const targetSg = reParsed?.subgraphs.find((s) => s.id === targetSubgraphId);
  if (!targetSg) return nextLines.join("\n");
  const sgIndent = `${nextLines[targetSg.startLine]!.match(/^(\s*)/)?.[1] ?? "  "}  `;
  const formattedFull = formatFlowchartNodeToken(node.id, node.label, node.shape);
  const token =
    hoistedToken ?? (node.subgraphId && !nextLines.some((l) => l.includes(formattedFull)) ? formattedFull : node.id);
  nextLines.splice(targetSg.endLine, 0, `${sgIndent}${token}`);
  return nextLines.join("\n");
}

export function renameFlowchartSubgraph(source: string, subgraphId: string, newTitle: string): string {
  const model = parseFlowchart(source);
  if (!model) return source;
  const sg = model.subgraphs.find((s) => s.id === subgraphId);
  if (!sg) return source;
  const lines = source.split("\n");
  const lead = lines[sg.startLine]!.match(/^(\s*)/)?.[1] ?? "  ";
  const safeTitle = editableTextToMermaidLabel(newTitle) || sg.id;
  lines[sg.startLine] = `${lead}subgraph ${sg.id} ["${escapeMermaidQuotedText(safeTitle)}"]`;
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Structured diagrams (sequence, state, class, ER)
// ---------------------------------------------------------------------------

function escapeSequenceAlias(text: string): string {
  return neutralizeMermaidEntities(text)
    .replace(/;/g, "#59;")
    .replace(/(^|\s)\+(?=\s|$)/g, "$1#43;")
    .replace(/(^|\s)-(?=\s|$)/g, "$1#45;");
}

function escapeSequenceMessage(text: string): string {
  const escaped = neutralizeMermaidEntities(text).replace(/;/g, "#59;");
  return escaped.startsWith("{") ? `#123;${escaped.slice(1)}` : escaped;
}

function escapeColonDelimitedText(text: string): string {
  return neutralizeMermaidEntities(text).replace(/:/g, "#58;");
}

function formatErRelationLabel(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  return `"${escapeMermaidQuotedText(trimmed)}"`;
}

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
          label: unescapeMermaidEntities((partMatch[2] ?? partMatch[1]!).trim()),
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
          label: unescapeMermaidEntities(msgMatch[4]!.trim()),
          lineIndex: i,
          messageIndex: messageCount,
        });
        messageCount++;
      }
    } else if (kind.subtype === "state") {
      const stateAlias = trimmed.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_]+)$/);
      if (stateAlias) {
        items.push({
          id: `state:${stateAlias[2]}`,
          kind: "state",
          label: unescapeMermaidEntities(stateAlias[1]!),
          lineIndex: i,
        });
        continue;
      }
      const transMatch = trimmed.match(/^(\[\*\]|[A-Za-z0-9_]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_]+)(?:\s*:\s*(.*))?$/);
      if (transMatch) {
        items.push({
          id: `transition:${items.length}`,
          kind: "transition",
          from: transMatch[1]!,
          to: transMatch[2]!,
          label: unescapeMermaidEntities((transMatch[3] ?? "").trim()),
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
          label: unescapeMermaidEntities((relMatch[3] ?? "").trim()),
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
  const kind = detectMermaidDiagramKind(source);
  const items = parseStructuredDiagram(source);
  const item = items.find((it) => it.id === itemId);
  if (!item) return source;
  const lines = source.split("\n");
  const line = lines[item.lineIndex]!;
  const safe = newLabel.trim();

  if (item.kind === "participant") {
    const m = line.match(/^(\s*(?:participant|actor)\s+[^\s]+)(?:\s+as\s+.+)?$/);
    if (m) lines[item.lineIndex] = safe ? `${m[1]} as ${escapeSequenceAlias(safe)}` : m[1]!;
  } else if (item.kind === "message") {
    const colon = line.indexOf(":");
    if (colon !== -1) lines[item.lineIndex] = `${line.slice(0, colon + 1)} ${escapeSequenceMessage(safe)}`;
  } else if (item.kind === "state") {
    const escaped = safe ? escapeMermaidQuotedText(safe) : " ";
    lines[item.lineIndex] = line.replace(/"[^"]+"/, `"${escaped}"`);
  } else if (item.kind === "transition" || item.kind === "relation") {
    const colon = line.indexOf(":");
    const formatted = kind.subtype === "er" ? formatErRelationLabel(safe) : safe ? escapeColonDelimitedText(safe) : "";
    if (colon !== -1) {
      lines[item.lineIndex] = formatted ? `${line.slice(0, colon + 1)} ${formatted}` : line.slice(0, colon).trimEnd();
    } else if (formatted) {
      lines[item.lineIndex] = `${line.trimEnd()} : ${formatted}`;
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
    line = `${indent}${from}->>${to}: ${escapeSequenceMessage(safe)}`;
  } else if (subtype === "state") {
    const id = `State${items.length + 1}`;
    const prev = items.find((it) => it.kind === "transition")?.to ?? "[*]";
    line = `${indent}${prev === "[*]" ? "Idle" : prev} --> ${id} : ${escapeColonDelimitedText(safe)}`;
  } else if (subtype === "class") {
    const cleanName = safe.replace(/[^A-Za-z0-9_]/g, "") || `Class${items.length + 1}`;
    line = `${indent}class ${cleanName}`;
  } else {
    const firstRel = items.find((it) => it.kind === "relation");
    const from = firstRel?.from ?? "USER";
    const to =
      safe
        .toUpperCase()
        .replace(/[^A-Z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "") || `ENTITY_${items.length + 1}`;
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
        items.push({ id: `item:${i}`, kind: "item", label: unescapeMermaidEntities(slice[1]!), lineIndex: i });
      }
    } else if (kind.subtype === "gantt") {
      if (/^(?:gantt|dateFormat|axisFormat|excludes|section|todayMarker)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({
          id: `item:${i}`,
          kind: "item",
          label: unescapeMermaidEntities(trimmed.slice(0, colon).trim()),
          lineIndex: i,
        });
      }
    } else if (kind.subtype === "journey") {
      if (/^(?:journey|section)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({
          id: `item:${i}`,
          kind: "item",
          label: unescapeMermaidEntities(trimmed.slice(0, colon).trim()),
          lineIndex: i,
        });
      }
    } else if (kind.subtype === "timeline") {
      if (/^(?:timeline|section)\b/i.test(trimmed)) continue;
      const colon = trimmed.indexOf(":");
      if (colon > 0) {
        items.push({
          id: `item:${i}`,
          kind: "item",
          label: unescapeMermaidEntities(trimmed.slice(colon + 1).trim()),
          lineIndex: i,
        });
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
    lines[lineIndex] = line.replace(/"[^"]+"/, `"${escapeMermaidQuotedText(safe)}"`);
    return lines.join("\n");
  }

  if (kind.subtype === "gantt" || kind.subtype === "journey") {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const lead = line.match(/^(\s*)/)?.[1] ?? "";
      lines[lineIndex] = `${lead}${escapeColonDelimitedText(safe)} ${line.slice(colon)}`;
    }
    return lines.join("\n");
  }

  if (kind.subtype === "timeline") {
    const colon = line.indexOf(":");
    if (colon > 0) {
      lines[lineIndex] = `${line.slice(0, colon + 1)} ${escapeColonDelimitedText(safe)}`;
    }
    return lines.join("\n");
  }

  return source;
}
