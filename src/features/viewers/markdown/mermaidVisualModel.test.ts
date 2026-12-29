import { describe, expect, it } from "vitest";
import {
  FLOWCHART_SHAPES,
  MERMAID_DIAGRAM_LABELS,
  MERMAID_STARTER_GROUPS,
  addFlowchartEdge,
  addFlowchartNode,
  addStructuredItem,
  createFlowchartSubgraph,
  deleteFlowchartEdge,
  deleteFlowchartNodes,
  deleteFlowchartSubgraph,
  deleteStructuredItem,
  detectMermaidDiagramKind,
  duplicateFlowchartNodes,
  editableTextToMermaidLabel,
  mermaidLabelToEditableText,
  moveNodeToSubgraph,
  parseFallbackItems,
  parseFlowchart,
  parseFlowchartFrontmatter,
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
} from "./mermaidVisualModel";

describe("detectMermaidDiagramKind", () => {
  it("classifies flowcharts, structured diagrams, and fallback diagrams across leading comments and YAML front matter", () => {
    expect(detectMermaidDiagramKind("---\ntitle: Flow\n---\n%% comment\nflowchart LR\n  A --> B")).toEqual({
      mode: "flowchart",
      subtype: "flowchart",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("graph TD\n  A --> B").mode).toBe("flowchart");
    expect(detectMermaidDiagramKind("sequenceDiagram\n  Alice->>Bob: Hi")).toEqual({
      mode: "structured",
      subtype: "sequence",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("stateDiagram-v2\n  [*] --> Active")).toEqual({
      mode: "structured",
      subtype: "state",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("classDiagram\n  class Order")).toEqual({
      mode: "structured",
      subtype: "class",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("erDiagram\n  USER ||--o{ ORDER : places")).toEqual({
      mode: "structured",
      subtype: "er",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind('pie title Pets\n  "Dogs" : 60')).toEqual({
      mode: "fallback",
      subtype: "pie",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("gantt\n  title Plan\n  Build :a1, 2026-01-01, 3d")).toEqual({
      mode: "fallback",
      subtype: "gantt",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("timeline\n  title Roadmap\n  Q1 : Launch")).toEqual({
      mode: "fallback",
      subtype: "timeline",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("journey\n  title Onboarding\n  Sign up: 5: User")).toEqual({
      mode: "fallback",
      subtype: "journey",
      supportsItemLabels: true,
    });
    expect(detectMermaidDiagramKind("mindmap\n  root((IDE))")).toEqual({
      mode: "fallback",
      subtype: "mindmap",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("quadrantChart\n  x-axis Low --> High")).toEqual({
      mode: "fallback",
      subtype: "quadrantChart",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("agentflow-beta\n  A[User] --> B[Agent]")).toEqual({
      mode: "fallback",
      subtype: "agentflow",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("architecture-beta\n  service db(database)[DB]")).toEqual({
      mode: "fallback",
      subtype: "architecture",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("unknownCustomDiagram\n  foo")).toEqual({
      mode: "fallback",
      subtype: "other",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("")).toEqual({
      mode: "fallback",
      subtype: "other",
      supportsItemLabels: false,
    });

    // Every Mermaid 12.4.1 starter template resolves to its specific diagram subtype & human-readable label (never generic "other").
    for (const group of MERMAID_STARTER_GROUPS) {
      for (const tpl of group.items) {
        const detected = detectMermaidDiagramKind(tpl.source);
        expect(detected.subtype).toBe(tpl.id);
        expect(MERMAID_DIAGRAM_LABELS[detected.subtype]).toBe(tpl.label);
      }
    }
  });
});

describe("flowchart parser and surgical Phase 1 & 2 rewriter", () => {
  it("parses all 9 node shapes, chained edges, subgraphs, style, and linkStyle", () => {
    const src = [
      "flowchart TD",
      "  %% keep me",
      "  classDef hot fill:#fee,stroke:#c00",
      "  N1[Rect] --> N2(Rounded) -.->|async| N3([Stadium])",
      "  N4{Diamond} ==>|yes| N5[(Cylinder)]",
      "  N6{{Hexagon}} <--> N7((Circle))",
      "  N8[[Subroutine]] --o N9[/Parallelogram/]",
      '  subgraph sg1 ["Core Services"]',
      "    N1",
      "    N2",
      "  end",
      "  style N1 fill:#dbeafe,stroke:#2563eb,color:#1e3a8a,stroke-width:3px,stroke-dasharray:5 5",
      "  linkStyle 0 stroke:#2563eb,stroke-width:2px",
    ].join("\n");

    const model = parseFlowchart(src)!;
    expect(model.keyword).toBe("flowchart");
    expect(model.direction).toBe("TD");
    expect(model.nodes.map((n) => [n.id, n.shape, n.label])).toEqual([
      ["N1", "rect", "Rect"],
      ["N2", "rounded", "Rounded"],
      ["N3", "stadium", "Stadium"],
      ["N4", "diamond", "Diamond"],
      ["N5", "cylinder", "Cylinder"],
      ["N6", "hexagon", "Hexagon"],
      ["N7", "circle", "Circle"],
      ["N8", "subroutine", "Subroutine"],
      ["N9", "parallelogram", "Parallelogram"],
    ]);
    expect(model.edges).toHaveLength(5);
    expect(model.edges[0]).toMatchObject({ from: "N1", to: "N2", lineStyle: "solid", arrowhead: "arrow", label: "" });
    expect(model.edges[1]).toMatchObject({
      from: "N2",
      to: "N3",
      lineStyle: "dashed",
      arrowhead: "arrow",
      label: "async",
    });
    expect(model.edges[2]).toMatchObject({
      from: "N4",
      to: "N5",
      lineStyle: "thick",
      arrowhead: "arrow",
      label: "yes",
    });
    expect(model.edges[3]).toMatchObject({ from: "N6", to: "N7", lineStyle: "solid", arrowhead: "bidirectional" });
    expect(model.edges[4]).toMatchObject({ from: "N8", to: "N9", lineStyle: "solid", arrowhead: "circle" });
    expect(model.nodes[0]!.style).toEqual({
      fill: "#dbeafe",
      stroke: "#2563eb",
      color: "#1e3a8a",
      strokeWidth: "3px",
      strokeDasharray: "5 5",
    });
    expect(model.edges[0]!.linkStyle).toEqual({ stroke: "#2563eb", strokeWidth: "2px" });
    expect(model.subgraphs).toHaveLength(1);
    expect(model.subgraphs[0]).toMatchObject({ id: "sg1", title: "Core Services", nodeIds: ["N1", "N2"] });
  });

  it("changes direction, adds nodes/edges, renames labels with escaping, and cycles all 9 shapes surgically", () => {
    const original = ["graph TD", "  %% preserved comment", "  A[Start] --> B[Finish]"].join("\n");

    // Direction
    let next = setFlowchartDirection(original, "LR");
    expect(next.split("\n")[0]).toBe("graph LR");
    expect(next).toContain("%% preserved comment");

    // Rename node with special characters (auto-quoted)
    next = renameFlowchartNode(next, "A", "API [v2] (prod)");
    expect(next).toContain('A["API [v2] (prod)"] --> B[Finish]');
    expect(parseFlowchart(next)!.nodes[0]!.label).toBe("API [v2] (prod)");

    // Multiline node, edge, and subgraph labels serialize with <br/> and round-trip back to newlines
    const multiNode = renameFlowchartNode(original, "A", "Auth Middleware\nJWT + RBAC");
    expect(multiNode).toContain('A["Auth Middleware<br/>JWT + RBAC"] --> B[Finish]');
    expect(mermaidLabelToEditableText(parseFlowchart(multiNode)!.nodes[0]!.label)).toBe("Auth Middleware\nJWT + RBAC");
    expect(editableTextToMermaidLabel("Line 1\r\nLine 2  \n")).toBe("Line 1<br/>Line 2");
    expect(mermaidLabelToEditableText("One<br>Two<br />Three\\nFour")).toBe("One\nTwo\nThree\nFour");

    const multiEdge = renameFlowchartEdge(original, 0, "Yes\nCached");
    expect(multiEdge).toContain("A[Start] -->|Yes<br/>Cached| B[Finish]");

    // Cycle through every single shape and verify parse round-trip
    for (const shape of FLOWCHART_SHAPES) {
      const shaped = setFlowchartNodeShape(next, "B", shape);
      const parsed = parseFlowchart(shaped)!;
      expect(parsed.nodes.find((n) => n.id === "B")).toMatchObject({ shape, label: "Finish" });
    }

    // Add node + edge
    const added = addFlowchartNode(next, { label: "Cache", shape: "cylinder" });
    expect(added.nodeId).toBe("C");
    const withEdge = addFlowchartEdge(added.source, "B", added.nodeId, {
      lineStyle: "dashed",
      arrowhead: "bidirectional",
      label: "sync",
    });
    expect(withEdge).toContain("B <-.->|sync| C");
    expect(withEdge).toContain("%% preserved comment");
  });

  it("updates and clears node styles (fill/stroke/border) and edge line styles/arrowheads/linkStyle surgically", () => {
    let src = "flowchart LR\n  A[Client] --> B[Gateway]";

    // Apply color + dashed border -> creates one `style A ...` line
    src = setFlowchartNodeStyle(src, "A", { fill: "#dbeafe", stroke: "#2563eb", color: "#1e3a8a" });
    src = setFlowchartNodeStyle(src, "A", { strokeDasharray: "5 5" });
    expect(src.match(/^\s*style A\b/gm)).toHaveLength(1);
    expect(parseFlowchart(src)!.nodes[0]!.style).toEqual({
      fill: "#dbeafe",
      stroke: "#2563eb",
      color: "#1e3a8a",
      strokeDasharray: "5 5",
    });

    // Clear node style removes the `style` line completely
    src = setFlowchartNodeStyle(src, "A", null);
    expect(src).not.toContain("style A");

    // Edge label + style + arrowhead + linkStyle
    src = renameFlowchartEdge(src, 0, "HTTPS");
    expect(src).toContain("A[Client] -->|HTTPS| B[Gateway]");
    src = setFlowchartEdgeStyle(src, 0, { lineStyle: "thick", arrowhead: "cross" });
    expect(src).toContain("A[Client] ==x|HTTPS| B[Gateway]");
    src = setFlowchartEdgeStyle(src, 0, { lineStyle: "invisible" });
    expect(src).toContain("A[Client] ~~~ B[Gateway]");
    src = setFlowchartEdgeStyle(src, 0, { lineStyle: "dashed", arrowhead: "open" });
    expect(src).toContain("A[Client] -.- B[Gateway]");
    src = setFlowchartEdgeLinkStyle(src, 0, { stroke: "#16a34a" });
    expect(src).toContain("linkStyle 0 stroke:#16a34a");
    src = setFlowchartEdgeLinkStyle(src, 0, null);
    expect(src).not.toContain("linkStyle 0");
  });

  it("duplicates nodes with styles and internal edges without custom comments", () => {
    const src = ["flowchart LR", "  A[Auth] --> B[Store]", "  style A fill:#dcfce7,stroke:#16a34a"].join("\n");

    const { source: duped, newIds } = duplicateFlowchartNodes(src, ["A", "B"]);
    expect(newIds).toEqual(["C", "D"]);
    expect(duped).not.toContain("openidea-layout");
    const model = parseFlowchart(duped)!;
    expect(model.nodes.find((n) => n.id === "C")).toMatchObject({
      label: "Auth",
      style: { fill: "#dcfce7", stroke: "#16a34a" },
    });
    expect(model.edges.some((e) => e.from === "C" && e.to === "D")).toBe(true);
  });

  it("deletes nodes and edges while preserving surviving declarations and re-indexing linkStyle", () => {
    const src = [
      "flowchart LR",
      "  A[API] --> B[Queue]",
      "  B --> C[Worker]",
      "  style A fill:#dbeafe",
      "  linkStyle 0 stroke:#2563eb",
      "  linkStyle 1 stroke:#16a34a",
    ].join("\n");

    // Delete node A -> removes edge 0, keeps B[Queue] declaration, shifts linkStyle 1 -> 0
    const afterDeleteA = deleteFlowchartNodes(src, ["A"]);
    expect(afterDeleteA).not.toContain("style A");
    expect(afterDeleteA).toContain("B[Queue]");
    expect(afterDeleteA).toContain("B --> C[Worker]");
    expect(afterDeleteA).toContain("linkStyle 0 stroke:#16a34a");
    expect(afterDeleteA).not.toContain("linkStyle 1");

    // Delete edge 0 from a chained edge line preserves remaining edge and declarations
    const chained = "flowchart LR\n  A[One] --> B[Two] --> C[Three]\n  linkStyle 1 stroke:#e11d48";
    const afterDeleteFirstEdge = deleteFlowchartEdge(chained, 0);
    expect(afterDeleteFirstEdge).toContain("A[One]");
    expect(afterDeleteFirstEdge).toContain("B[Two]");
    expect(afterDeleteFirstEdge).toContain("B --> C");
    expect(afterDeleteFirstEdge).toContain("linkStyle 0 stroke:#e11d48");
  });

  it("wraps nodes in a subgraph, renames subgraphs, and moves nodes between subgraphs", () => {
    let src = "flowchart TD\n  A[Web] --> B[API]\n  B --> C[DB]";
    src = createFlowchartSubgraph(src, { nodeIds: ["A", "B"], title: "Edge Tier" }).source;
    expect(src).toContain('subgraph sg1 ["Edge Tier"]');
    src = renameFlowchartSubgraph(src, "sg1", "Public Tier");
    expect(src).toContain('subgraph sg1 ["Public Tier"]');

    // Add second subgraph and move node B into it
    src = createFlowchartSubgraph(src, { nodeIds: ["C"], title: "Data Tier" }).source;
    src = moveNodeToSubgraph(src, "B", "sg2");
    const model = parseFlowchart(src)!;
    expect(model.subgraphs.find((s) => s.id === "sg1")!.nodeIds).toEqual(["A"]);
    expect(model.subgraphs.find((s) => s.id === "sg2")!.nodeIds).toEqual(["C", "B"]);

    // Move B out to root
    src = moveNodeToSubgraph(src, "B", null);
    expect(parseFlowchart(src)!.subgraphs.find((s) => s.id === "sg2")!.nodeIds).toEqual(["C"]);
  });

  it("parses, formats, renames, and converts all 52 Mermaid v12 shapes, classic delimiters, unknown rawShapes, and text styles", () => {
    // Round-trip all 52 graphic shapes in FLOWCHART_SHAPES (+ text = all 53 built-in Mermaid v12 shapes)
    expect(FLOWCHART_SHAPES).toHaveLength(52);
    let allSrc = "flowchart LR";
    for (const shape of FLOWCHART_SHAPES) {
      allSrc = addFlowchartNode(allSrc, { label: `Shape ${shape}`, shape }).source;
    }
    const allParsed = parseFlowchart(allSrc)!;
    expect(allParsed.nodes).toHaveLength(52);
    expect(allParsed.nodes.map((n) => n.shape)).toEqual([...FLOWCHART_SHAPES]);

    // Classic delimiters for double circle, lean-left, trapezoids, and asymmetric flag parse cleanly
    const classic = parseFlowchart(
      [
        "flowchart LR",
        "  S(((Stop))) --> L[\\Out\\]",
        "  L --> TB[/Priority\\]",
        "  TB --> TT[\\Manual/]",
        "  TT --> F>Flag]",
      ].join("\n"),
    )!;
    expect(classic.nodes.map((n) => [n.id, n.shape, n.label])).toEqual([
      ["S", "dbl-circ", "Stop"],
      ["L", "lean-l", "Out"],
      ["TB", "trap-b", "Priority"],
      ["TT", "trap-t", "Manual"],
      ["F", "odd", "Flag"],
    ]);

    let src = [
      "flowchart LR",
      '  A@{ shape: cloud, label: "AWS: prod, us-east" } --> B@{ shape: document, label: "API Spec" }',
      '  C@{ shape: hourglass, label: "Collate" } --> D@{ shape: future-widget, label: "Custom" }',
    ].join("\n");

    const model = parseFlowchart(src)!;
    expect(model.nodes).toHaveLength(4);
    expect(model.nodes[0]).toMatchObject({ id: "A", shape: "cloud", label: "AWS: prod, us-east" });
    expect(model.nodes[1]).toMatchObject({ id: "B", shape: "doc", label: "API Spec" });
    expect(model.nodes[2]).toMatchObject({ id: "C", shape: "hourglass", label: "Collate" });
    // Future / unrecognized Mermaid shapes preserve rawShape on label rename
    expect(model.nodes[3]).toMatchObject({ id: "D", rawShape: "future-widget", label: "Custom" });

    src = renameFlowchartNode(src, "D", "Renamed widget");
    expect(src).toContain('D@{ shape: future-widget, label: "Renamed widget" }');

    // Converting an extended shape back to a classic shape emits classic Mermaid brackets
    src = setFlowchartNodeShape(src, "B", "diamond");
    expect(src).toContain("B{API Spec}");

    // Converting a classic shape to an extended Mermaid v12 shape emits @{ shape: ... }
    src = setFlowchartNodeShape(src, "B", "docs");
    expect(src).toContain('B@{ shape: docs, label: "API Spec" }');

    // Text formatting properties round-trip cleanly in `style`
    src = setFlowchartNodeStyle(src, "A", {
      fontFamily: "monospace",
      fontSize: "15px",
      fontWeight: "bold",
      fontStyle: "italic",
      textDecoration: "underline",
      textAlign: "left",
    });
    expect(src).toContain(
      "style A font-family:monospace,font-size:15px,font-weight:bold,font-style:italic,text-decoration:underline,text-align:left",
    );
    expect(parseFlowchart(src)!.nodes[0]!.style).toMatchObject({
      fontFamily: "monospace",
      fontSize: "15px",
      fontWeight: "bold",
      fontStyle: "italic",
      textDecoration: "underline",
      textAlign: "left",
    });
  });
});

describe("structured diagrams (sequence, state, class, ER)", () => {
  it("parses, renames, reorders, adds, and deletes sequence diagram messages and participants", () => {
    let src = [
      "sequenceDiagram",
      "  participant C as Client",
      "  participant S as Server",
      "  C->>S: Request",
      "  S-->>C: Response",
    ].join("\n");

    const items = parseStructuredDiagram(src);
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({ id: "participant:C", kind: "participant", label: "Client" });
    expect(items[2]).toMatchObject({ id: "message:0", kind: "message", from: "C", to: "S", label: "Request" });

    src = renameStructuredItem(src, "participant:C", "Browser");
    expect(src).toContain("participant C as Browser");
    src = renameStructuredItem(src, "message:0", "GET /items");
    expect(src).toContain("C->>S: GET /items");

    // Reorder message 0 down -> swaps lines with message 1
    src = reorderSequenceMessage(src, 0, "down");
    const afterSwap = parseStructuredDiagram(src).filter((it) => it.kind === "message");
    expect(afterSwap.map((m) => m.label)).toEqual(["Response", "GET /items"]);

    // Boundary reorder is a no-op
    expect(reorderSequenceMessage(src, 0, "up")).toBe(src);

    // Add and delete
    src = addStructuredItem(src, "sequence", "ACK");
    expect(src).toContain("C->>S: ACK");
    src = deleteStructuredItem(src, "message:2");
    expect(src).not.toContain("ACK");
  });

  it("supports state, class, and ER diagram items", () => {
    let state = 'stateDiagram-v2\n  state "Idle State" as Idle\n  [*] --> Idle : boot';
    expect(parseStructuredDiagram(state)).toHaveLength(2);
    state = renameStructuredItem(state, "state:Idle", "Ready");
    expect(state).toContain('state "Ready" as Idle');
    state = addStructuredItem(state, "state", "start");
    expect(state).toContain("Idle --> State3 : start");

    let cls = "classDiagram\n  class Order\n  Order --> Item : contains";
    expect(parseStructuredDiagram(cls)).toHaveLength(2);
    cls = renameStructuredItem(cls, "class:Order", "Invoice");
    expect(cls).toContain("class Invoice");
    cls = addStructuredItem(cls, "class", "Customer");
    expect(cls).toContain("class Customer");

    let er = "erDiagram\n  USER ||--o{ ORDER : places";
    expect(parseStructuredDiagram(er)).toHaveLength(1);
    er = renameStructuredItem(er, "relation:0", "creates");
    expect(er).toContain("USER ||--o{ ORDER : creates");
    er = addStructuredItem(er, "er", "Payment");
    expect(er).toContain("USER ||--o{ PAYMENT : relates");
  });
});

describe("graceful fallback diagrams (pie, gantt, timeline, journey)", () => {
  it("parses and surgically renames labels without disturbing values, dates, or scores", () => {
    let pie = 'pie title Browser Share\n  "WebKit" : 45\n  "Chromium" : 55';
    const pieItems = parseFallbackItems(pie);
    expect(pieItems.map((i) => i.label)).toEqual(["Browser Share", "WebKit", "Chromium"]);
    pie = renameFallbackItem(pie, pieItems[0]!.lineIndex, "Engine Share");
    pie = renameFallbackItem(pie, pieItems[1]!.lineIndex, "Safari");
    expect(pie).toBe('pie title Engine Share\n  "Safari" : 45\n  "Chromium" : 55');

    let gantt = "gantt\n  title Release\n  Design :a1, 2026-01-01, 2d";
    const ganttItems = parseFallbackItems(gantt);
    expect(ganttItems.map((i) => i.label)).toEqual(["Release", "Design"]);
    gantt = renameFallbackItem(gantt, ganttItems[1]!.lineIndex, "Spec Review");
    expect(gantt).toContain("Spec Review :a1, 2026-01-01, 2d");

    let timeline = "timeline\n  title Milestones\n  2026 : Beta";
    const timelineItems = parseFallbackItems(timeline);
    timeline = renameFallbackItem(timeline, timelineItems[1]!.lineIndex, "GA Launch");
    expect(timeline).toContain("2026 : GA Launch");

    let journey = "journey\n  title Checkout\n  Pay: 5: Buyer";
    const journeyItems = parseFallbackItems(journey);
    journey = renameFallbackItem(journey, journeyItems[1]!.lineIndex, "Confirm Order");
    expect(journey).toContain("Confirm Order : 5: Buyer");
  });
});

describe("connector rewiring, reversing, and rich edge layout metadata", () => {
  it("rewires edge source/target while hoisting inline node declarations and preserving labels & styles", () => {
    const src = ["flowchart LR", "  A[Start] -.->|retry| B((Finish))", "  C[(Database)]"].join("\n");

    const rewiredTo = rewireFlowchartEdge(src, 0, { to: "C" });
    expect(rewiredTo).toContain("A[Start]");
    expect(rewiredTo).toContain("B((Finish))");
    expect(rewiredTo).toContain("A -.->|retry| C");
    expect(parseFlowchart(rewiredTo)?.edges[0]).toMatchObject({
      from: "A",
      to: "C",
      label: "retry",
      lineStyle: "dashed",
    });

    const rewiredFrom = rewireFlowchartEdge(src, 0, { from: "C" });
    expect(rewiredFrom).toContain("A[Start]");
    expect(rewiredFrom).toContain("B((Finish))");
    expect(rewiredFrom).toContain("C -.->|retry| B");
    expect(parseFlowchart(rewiredFrom)?.edges[0]).toMatchObject({ from: "C", to: "B", label: "retry" });
  });

  it("reverses edge direction cleanly using pure Mermaid syntax", () => {
    const src = ["flowchart LR", "  A[Client] ==>|auth| B[Server]"].join("\n");

    const reversed = reverseFlowchartEdge(src, 0);
    expect(reversed).toContain("A[Client]");
    expect(reversed).toContain("B[Server]");
    expect(reversed).toContain("B ==>|auth| A");
    expect(reversed).not.toContain("openidea-layout");
  });

  it("emits valid Mermaid v12 dashed circle (-.-o) and dashed cross (-.-x) edge operators and round-trips them", () => {
    const base = "flowchart LR\n  A --> B";
    const dashedCircle = setFlowchartEdgeStyle(base, 0, { lineStyle: "dashed", arrowhead: "circle" });
    expect(dashedCircle).toContain("A -.-o B");
    expect(parseFlowchart(dashedCircle)?.edges[0]).toMatchObject({ lineStyle: "dashed", arrowhead: "circle" });

    const dashedCross = setFlowchartEdgeStyle(dashedCircle, 0, { lineStyle: "dashed", arrowhead: "cross" });
    expect(dashedCross).toContain("A -.-x B");
    expect(parseFlowchart(dashedCross)?.edges[0]).toMatchObject({ lineStyle: "dashed", arrowhead: "cross" });
  });

  it("supports creating empty groups, styling groups, ungrouping while keeping nodes, deleting groups with contents, and hoisting edge-bound members out of groups", () => {
    const base = "flowchart LR\n  A[API] --> B[DB]";

    // 1. Creating an empty group allocates a starter node inside so Mermaid always renders a visible container
    const created = createFlowchartSubgraph(base, { title: "Worker Pool", newNodeLabel: "Worker" });
    expect(created.subgraphId).toBe("sg1");
    expect(created.newNodeId).toBe("C");
    expect(created.source).toContain('subgraph sg1 ["Worker Pool"]');
    expect(created.source).toContain("direction LR");
    expect(created.source).toContain("C[Worker]");

    // 2. Styling a group emits and parses standard Mermaid `style <sgId> ...`
    const styled = setFlowchartSubgraphStyle(created.source, "sg1", {
      fill: "#f0fdf4",
      stroke: "#4ea86d",
      strokeDasharray: "5 5",
    });
    expect(styled).toContain("style sg1 fill:#f0fdf4,stroke:#4ea86d,stroke-dasharray:5 5");
    expect(parseFlowchart(styled)?.subgraphs.find((s) => s.id === "sg1")?.style).toMatchObject({
      fill: "#f0fdf4",
      stroke: "#4ea86d",
      strokeDasharray: "5 5",
    });

    // 3. Ungrouping removes the outer frame, direction, and style while preserving child nodes
    const ungrouped = ungroupFlowchartSubgraph(styled, "sg1");
    expect(ungrouped).not.toContain("subgraph sg1");
    expect(ungrouped).not.toContain("style sg1");
    expect(ungrouped).not.toContain("direction LR");
    expect(parseFlowchart(ungrouped)?.nodes.map((n) => n.id)).toEqual(["A", "B", "C"]);

    // 4. Deleting a group removes both the frame and its member nodes
    const deleted = deleteFlowchartSubgraph(styled, "sg1");
    expect(deleted).not.toContain("subgraph sg1");
    expect(deleted).not.toContain("C[Worker]");
    expect(parseFlowchart(deleted)?.nodes.map((n) => n.id)).toEqual(["A", "B"]);

    // 5. Detaching a node whose edge lives inside the group hoists the edge out while keeping the sibling inside
    const edgeInSg = [
      "flowchart LR",
      '  subgraph SEQLOCK["Read-Only"]',
      "    SHM[Shared] --> P0[Rank 0]",
      "  end",
    ].join("\n");
    const detached = moveNodeToSubgraph(edgeInSg, "P0", null);
    const parsed = parseFlowchart(detached)!;
    expect(parsed.nodes.find((n) => n.id === "SHM")?.subgraphId).toBe("SEQLOCK");
    expect(parsed.nodes.find((n) => n.id === "P0")?.subgraphId).toBeNull();
    expect(parsed.edges).toHaveLength(1);
  });

  it("parses Mermaid 12.4.1 ampersand links, semicolon statements, Unicode IDs, and named edge IDs accurately", () => {
    // 1. Ampersand multi-node links expand to exact Mermaid edge indices so linkStyle never shifts
    const ampSrc = ["flowchart LR", "  A & B --> C", "  C --> D"].join("\n");
    const ampModel = parseFlowchart(ampSrc)!;
    expect(ampModel.nodes.map((n) => n.id)).toEqual(["A", "B", "C", "D"]);
    expect(ampModel.edges.map((e) => [e.index, e.from, e.to])).toEqual([
      [0, "A", "C"],
      [1, "B", "C"],
      [2, "C", "D"],
    ]);
    // Styling edge 2 (`C --> D`) targets index 2 (matching Mermaid's 3-edge count!)
    const styledAmp = setFlowchartEdgeLinkStyle(ampSrc, 2, { stroke: "#2563eb" });
    expect(styledAmp).toContain("linkStyle 2 stroke:#2563eb");
    // Renaming only edge 1 expands the `&` line cleanly so edge 0 stays untouched
    const renamedAmp = renameFlowchartEdge(ampSrc, 1, "alt");
    expect(renamedAmp).toContain("A --> C");
    expect(renamedAmp).toContain("B -->|alt| C");

    // 2. Semicolon-separated statements on one line
    const semiModel = parseFlowchart("flowchart LR\n  A[Start]-->B[Mid]; C[Other]-->D[End]")!;
    expect(semiModel.nodes.map((n) => n.id)).toEqual(["A", "B", "C", "D"]);
    expect(semiModel.edges.map((e) => [e.from, e.to])).toEqual([
      ["A", "B"],
      ["C", "D"],
    ]);

    // 3. Unicode node & subgraph identifiers
    const uniSrc = "flowchart LR\n  用户[前端] --> 后端[API]";
    const uniModel = parseFlowchart(uniSrc)!;
    expect(uniModel.nodes.map((n) => [n.id, n.label])).toEqual([
      ["用户", "前端"],
      ["后端", "API"],
    ]);
    expect(uniModel.edges).toHaveLength(1);
    expect(setFlowchartNodeStyle(uniSrc, "用户", { fill: "#dbeafe" })).toContain("style 用户 fill:#dbeafe");

    // 4. Mermaid 11+/12.4.1 named edge IDs (`e1@-->`) parsed and preserved on edge edits
    const namedSrc = "flowchart LR\n  A e1@--> B";
    const namedModel = parseFlowchart(namedSrc)!;
    expect(namedModel.edges).toHaveLength(1);
    expect(namedModel.edges[0]).toMatchObject({
      from: "A",
      to: "B",
      edgeId: "e1",
      lineStyle: "solid",
      arrowhead: "arrow",
    });
    expect(renameFlowchartEdge(namedSrc, 0, "step")).toContain("A e1@-->|step| B");
    expect(setFlowchartEdgeStyle(namedSrc, 0, { lineStyle: "dashed" })).toContain("A e1@-.-> B");
  });

  it("supports standard Mermaid 12.4.1 layout engines (elk/dagre/grid), diagram & per-edge curves, and grid placements without touching unrelated frontmatter", () => {
    const base = [
      "---",
      "title: Checkout Flow",
      "config:",
      "  theme: neutral",
      "---",
      "flowchart LR",
      "  A[Client] --> B[API]",
      "  B --> C[DB]",
    ].join("\n");

    // 1. Diagram-level curve under default elk automatically switches layout to dagre & preserves title/theme
    const curved = setFlowchartCurve(base, "linear");
    expect(curved).toContain("title: Checkout Flow");
    expect(curved).toContain("theme: neutral");
    expect(curved).toContain("layout: dagre");
    expect(curved).toContain("curve: linear");
    expect(parseFlowchart(curved)).toMatchObject({ layout: "dagre", flowchartCurve: "linear" });

    // 2. Per-edge curve merges cleanly with stroke color on linkStyle and survives clearing one property
    let edgeCurved = setFlowchartEdgeLinkStyle(curved, 0, { stroke: "#16a34a" });
    edgeCurved = setFlowchartEdgeCurve(edgeCurved, 0, "step");
    expect(edgeCurved).toContain("linkStyle 0 interpolate step stroke:#16a34a");
    expect(parseFlowchart(edgeCurved)?.edges[0]?.linkStyle).toEqual({ interpolate: "step", stroke: "#16a34a" });

    const colorCleared = setFlowchartEdgeLinkStyle(edgeCurved, 0, { stroke: undefined });
    expect(colorCleared).toContain("linkStyle 0 interpolate step");
    expect(colorCleared).not.toContain("#16a34a");

    const curveCleared = setFlowchartEdgeCurve(colorCleared, 0, null);
    expect(curveCleared).not.toContain("linkStyle 0");

    // 3. Parsing `e1@{ curve: linear }` attaches curve without creating a bogus node `e1`
    const edgePropSrc = "flowchart LR\n  A e1@--> B\n  e1@{ curve: linear }";
    const edgePropModel = parseFlowchart(edgePropSrc)!;
    expect(edgePropModel.nodes.map((n) => n.id)).toEqual(["A", "B"]);
    expect(edgePropModel.edges[0]?.linkStyle?.interpolate).toBe("linear");

    // 4. Grid layout placements (nodes + subgraphs + alignment + curve) round-trip and prune cleanly on delete
    let gridSrc = setFlowchartLayout("flowchart LR\n  A[Client] --> B[API]\n  B --> C[DB]", "grid");
    gridSrc = setFlowchartCurve(gridSrc, "linear");
    gridSrc = setFlowchartGridPlacement(gridSrc, "A", { row: 1, column: 1, horizontalAlign: "left" });
    gridSrc = setFlowchartGridPlacement(gridSrc, "B", { row: 2, column: 2, verticalAlign: "bottom" });
    expect(gridSrc).not.toContain("openidea-layout");
    expect(parseFlowchartFrontmatter(gridSrc)).toEqual({
      layout: "grid",
      gridCurve: "linear",
      gridPlacements: {
        A: { row: 1, column: 1, horizontalAlign: "left" },
        B: { row: 2, column: 2, verticalAlign: "bottom" },
      },
    });

    // Deleting node B prunes B from config.grid.placements while preserving A
    const afterDeleteB = deleteFlowchartNodes(gridSrc, ["B"]);
    expect(parseFlowchartFrontmatter(afterDeleteB).gridPlacements).toEqual({
      A: { row: 1, column: 1, horizontalAlign: "left" },
    });

    // Clearing all frontmatter keys removes empty `---` block cleanly
    let plain = setFlowchartGridPlacement(afterDeleteB, "A", null);
    plain = setFlowchartCurve(plain, null);
    plain = setFlowchartLayout(plain, "elk");
    expect(plain.startsWith("flowchart LR")).toBe(true);
    expect(plain).not.toContain("---");
  });

  it("emits strictly spec-compliant Mermaid escaping, classic delimiters for all 14 classic shapes, and subgraph direction", () => {
    // 1. Quotes & entity-like `#1;` use Mermaid `#quot;` / `#35;` (never invalid `\"`) and round-trip losslessly
    const quotedNode = renameFlowchartNode("flowchart LR\n  A[Start] --> B[End]", "A", 'API "v2" #1; (ok)');
    expect(quotedNode).toContain('A["API #quot;v2#quot; #35;1; (ok)"]');
    expect(mermaidLabelToEditableText(parseFlowchart(quotedNode)!.nodes[0]!.label)).toBe('API "v2" #1; (ok)');

    // Empty labels emit `" "` instead of invalid `A[""]`
    expect(renameFlowchartNode("flowchart LR\n  A[Start] --> B[End]", "A", "   ")).toContain('A[" "]');

    // 2. All 14 classic shapes emit classic Mermaid bracket syntax instead of v11.3+ `@{ shape: ... }`
    expect(setFlowchartNodeShape("flowchart LR\n  A[Stop]", "A", "dbl-circ")).toContain("A(((Stop)))");
    expect(setFlowchartNodeShape("flowchart LR\n  A[Out]", "A", "lean-l")).toContain("A[\\Out\\]");
    expect(setFlowchartNodeShape("flowchart LR\n  A[Pri]", "A", "trap-b")).toContain("A[/Pri\\]");
    expect(setFlowchartNodeShape("flowchart LR\n  A[Man]", "A", "trap-t")).toContain("A[\\Man/]");
    expect(setFlowchartNodeShape("flowchart LR\n  A[Flag]", "A", "odd")).toContain("A>Flag]");

    // 3. Edge labels with brackets, parens, braces, pipes, or quotes are properly quoted and entity-escaped
    const edgeLabeled = renameFlowchartEdge("flowchart LR\n  A[Start] --> B[End]", 0, 'arr[0] | "ok" (v2)');
    expect(edgeLabeled).toContain('-->|"arr[0] #124; #quot;ok#quot; (v2)"|');
    expect(parseFlowchart(edgeLabeled)!.edges[0]!.label).toBe('arr[0] | "ok" (v2)');

    // 4. Created subgraphs include explicit `direction`, stay synced on direction change, and clean up on ungroup
    const createdSg = createFlowchartSubgraph("flowchart LR\n  A[API] --> B[DB]", {
      nodeIds: ["A", "B"],
      title: 'Tier "1"',
    }).source;
    expect(createdSg).toContain('subgraph sg1 ["Tier #quot;1#quot;"]');
    expect(createdSg).toContain("direction LR");
    const flippedSg = setFlowchartDirection(createdSg, "TD");
    expect(flippedSg).toContain("flowchart TD");
    expect(flippedSg).toContain("direction TD");
    const ungroupedSg = ungroupFlowchartSubgraph(createdSg, "sg1");
    expect(ungroupedSg).not.toContain("direction LR");

    // 5. Structured & fallback diagram edits escape Mermaid delimiters cleanly
    expect(
      renameStructuredItem(
        "sequenceDiagram\n  participant A as Client\n  A->>B: Hi",
        "participant:A",
        "API + Auth; v2",
      ),
    ).toContain("participant A as API #43; Auth#59; v2");
    expect(renameStructuredItem("sequenceDiagram\n  A->>B: Hi", "message:0", "{a: 1}; ok")).toContain(
      "A->>B: #123;a: 1}#59; ok",
    );
    expect(renameStructuredItem('stateDiagram-v2\n  state "Idle" as S1', "state:S1", 'Wait "30s"')).toContain(
      'state "Wait #quot;30s#quot;" as S1',
    );
    expect(renameStructuredItem("classDiagram\n  A --> B : uses", "relation:0", "calls: async")).toContain(
      "A --> B : calls#58; async",
    );
    expect(renameStructuredItem("erDiagram\n  USER ||--o{ ORDER : places", "relation:0", "has many")).toContain(
      'USER ||--o{ ORDER : "has many"',
    );
    expect(renameFallbackItem('pie title T\n  "A" : 50', 1, 'Part "A"')).toContain('"Part #quot;A#quot;" : 50');
    expect(renameFallbackItem("gantt\n  title S\n  Task :a1, 2026-01-01, 5d", 2, "Step 1: Build")).toContain(
      "Step 1#58; Build :a1, 2026-01-01, 5d",
    );
  });
});
