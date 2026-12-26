/**
 * Curated, minimal Mermaid v12-compatible starter templates for Markdown Live Preview.
 *
 * Every template is 4–10 lines of clean, portable Mermaid syntax verified against
 * OpenIDEA's bundled `mermaid@12.1.0` runtime and grouped into three compact sections.
 */

export type MermaidTemplateGroupId = "flow" | "sequenceData" | "planning";

export type MermaidTemplateEditorBadge = "Visual" | "Structured" | "Chart";

export interface MermaidTemplateGroup {
  id: MermaidTemplateGroupId;
  title: string;
}

export interface MermaidTemplate {
  id: string;
  group: MermaidTemplateGroupId;
  title: string;
  detail: string;
  badge: MermaidTemplateEditorBadge;
  keywords: readonly string[];
  source: string;
}

export const MERMAID_TEMPLATE_GROUPS: readonly MermaidTemplateGroup[] = [
  { id: "flow", title: "Flow & Architecture" },
  { id: "sequenceData", title: "Sequence & Data" },
  { id: "planning", title: "Planning & Charts" },
];

export const MERMAID_TEMPLATES: readonly MermaidTemplate[] = [
  // 1. Flow & Architecture (Full Phase 1 + Phase 2 Visual Graph Editor)
  {
    id: "flowchart-lr",
    group: "flow",
    title: "Flowchart (LR)",
    detail: "Left-to-right service pipeline",
    badge: "Visual",
    keywords: ["flowchart", "graph", "pipeline", "service", "nodes", "arrows", "lr"],
    source: ["flowchart LR", "  API[API Gateway] --> Auth[Auth Service]", "  Auth --> DB[(Primary DB)]"].join("\n"),
  },
  {
    id: "decision-tree",
    group: "flow",
    title: "Decision Tree",
    detail: "Top-down branching workflow",
    badge: "Visual",
    keywords: ["flowchart", "decision", "branch", "diamond", "workflow", "td"],
    source: [
      "flowchart TD",
      "  Start([Request]) --> Check{Valid token?}",
      "  Check -->|Yes| Allow[Handle Request]",
      "  Check -->|No| Deny[Return 401]",
    ].join("\n"),
  },
  {
    id: "service-architecture",
    group: "flow",
    title: "Subgraph Architecture",
    detail: "Grouped edge and core tiers",
    badge: "Visual",
    keywords: ["architecture", "subgraph", "cluster", "microservices", "system", "tiers"],
    source: [
      "flowchart LR",
      '  subgraph edge ["Edge Tier"]',
      "    CDN[CDN] --> GW[API Gateway]",
      "  end",
      '  subgraph core ["Core Tier"]',
      "    SVC[Worker] --> DB[(Store)]",
      "  end",
      "  GW --> SVC",
    ].join("\n"),
  },

  // 2. Sequence & Data (Structured Visual Editing)
  {
    id: "sequence",
    group: "sequenceData",
    title: "Sequence Diagram",
    detail: "Request and response timeline",
    badge: "Structured",
    keywords: ["sequence", "sequenceDiagram", "rpc", "http", "participants", "messages"],
    source: [
      "sequenceDiagram",
      "  participant C as Client",
      "  participant A as API",
      "  participant D as Database",
      "  C->>A: Request",
      "  A->>D: Query",
      "  D-->>A: Rows",
      "  A-->>C: Response",
    ].join("\n"),
  },
  {
    id: "state",
    group: "sequenceData",
    title: "State Machine",
    detail: "Lifecycle states and transitions",
    badge: "Structured",
    keywords: ["state", "stateDiagram", "fsm", "lifecycle", "transitions"],
    source: [
      "stateDiagram-v2",
      "  [*] --> Idle",
      "  Idle --> Running : start",
      "  Running --> Done : complete",
      "  Running --> Failed : error",
      "  Done --> [*]",
    ].join("\n"),
  },
  {
    id: "class",
    group: "sequenceData",
    title: "Class Diagram",
    detail: "Types and relationships",
    badge: "Structured",
    keywords: ["class", "classDiagram", "uml", "oop", "inheritance", "types"],
    source: [
      "classDiagram",
      "  class Service {",
      "    +handle(req)",
      "  }",
      "  class Repository {",
      "    +find(id)",
      "  }",
      "  Service --> Repository : uses",
    ].join("\n"),
  },
  {
    id: "er",
    group: "sequenceData",
    title: "ER Diagram",
    detail: "Database entities and cardinality",
    badge: "Structured",
    keywords: ["er", "erDiagram", "erd", "database", "schema", "tables", "sql"],
    source: ["erDiagram", "  CUSTOMER ||--o{ ORDER : places", "  ORDER ||--|{ LINE_ITEM : contains"].join("\n"),
  },

  // 3. Planning & Charts (Graceful Fallback + Label Quick-Edit)
  {
    id: "gantt",
    group: "planning",
    title: "Gantt Roadmap",
    detail: "Scheduled project phases",
    badge: "Chart",
    keywords: ["gantt", "schedule", "roadmap", "milestones", "plan"],
    source: [
      "gantt",
      "  title Release Plan",
      "  dateFormat YYYY-MM-DD",
      "  Design :a1, 2026-01-05, 5d",
      "  Build :a2, after a1, 10d",
      "  Launch :milestone, after a2, 0d",
    ].join("\n"),
  },
  {
    id: "timeline",
    group: "planning",
    title: "Timeline",
    detail: "Chronological milestones",
    badge: "Chart",
    keywords: ["timeline", "history", "quarters", "roadmap", "events"],
    source: [
      "timeline",
      "  title Product Milestones",
      "  Q1 : Design Spec",
      "  Q2 : Public Beta",
      "  Q3 : General Availability",
    ].join("\n"),
  },
  {
    id: "pie",
    group: "planning",
    title: "Pie Chart",
    detail: "Proportional share breakdown",
    badge: "Chart",
    keywords: ["pie", "chart", "percentage", "breakdown", "metrics"],
    source: ["pie title Breakdown", '  "Core" : 50', '  "UI" : 30', '  "Tests" : 20'].join("\n"),
  },
  {
    id: "journey",
    group: "planning",
    title: "User Journey",
    detail: "Step-by-step satisfaction scores",
    badge: "Chart",
    keywords: ["journey", "ux", "onboarding", "user", "steps"],
    source: [
      "journey",
      "  title Onboarding Flow",
      "  section Getting Started",
      "    Install app: 5: User",
      "    Open project: 4: User",
      "    Run first build: 5: User",
    ].join("\n"),
  },
  {
    id: "mindmap",
    group: "planning",
    title: "Mindmap",
    detail: "Hierarchical topic tree",
    badge: "Chart",
    keywords: ["mindmap", "brainstorm", "tree", "outline", "ideas"],
    source: [
      "mindmap",
      "  root((System))",
      "    Frontend",
      "      Editor",
      "      Preview",
      "    Backend",
      "      Indexer",
    ].join("\n"),
  },
  {
    id: "quadrant",
    group: "planning",
    title: "Quadrant Chart",
    detail: "Two-axis priority matrix",
    badge: "Chart",
    keywords: ["quadrant", "quadrantChart", "matrix", "priority", "impact", "effort"],
    source: [
      "quadrantChart",
      "  title Impact vs Effort",
      "  x-axis Low Effort --> High Effort",
      "  y-axis Low Impact --> High Impact",
      "  Quick Win: [0.25, 0.8]",
      "  Major Bet: [0.75, 0.85]",
    ].join("\n"),
  },
  {
    id: "gitgraph",
    group: "planning",
    title: "Git Graph",
    detail: "Branch and merge history",
    badge: "Chart",
    keywords: ["git", "gitGraph", "branch", "merge", "commits"],
    source: [
      "gitGraph",
      "  commit",
      "  branch feature",
      "  checkout feature",
      "  commit",
      "  checkout main",
      "  merge feature",
    ].join("\n"),
  },
];

export const QUICK_START_TEMPLATE_IDS: readonly string[] = [
  "flowchart-lr",
  "sequence",
  "service-architecture",
  "er",
  "state",
];

export function filterMermaidTemplates(query: string): MermaidTemplate[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...MERMAID_TEMPLATES];
  return MERMAID_TEMPLATES.filter((tpl) => {
    if (tpl.id.toLowerCase().includes(q)) return true;
    if (tpl.title.toLowerCase().includes(q)) return true;
    if (tpl.detail.toLowerCase().includes(q)) return true;
    return tpl.keywords.some((kw) => kw.toLowerCase().includes(q));
  });
}

// One-shot handoff so diagrams just inserted from a template open straight into Inline Quick-Edit.
const pendingAutoEditSources = new Set<string>();

export function markMermaidAutoEdit(source: string): void {
  const trimmed = source.trim();
  if (trimmed) pendingAutoEditSources.add(trimmed);
}

export function consumeMermaidAutoEdit(source: string): boolean {
  const trimmed = source.trim();
  if (!pendingAutoEditSources.has(trimmed)) return false;
  pendingAutoEditSources.delete(trimmed);
  return true;
}
