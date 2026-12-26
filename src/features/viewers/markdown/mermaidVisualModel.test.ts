import { describe, expect, it } from "vitest";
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
  editableTextToMermaidLabel,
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
      subtype: "other",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("quadrantChart\n  x-axis Low --> High")).toEqual({
      mode: "fallback",
      subtype: "other",
      supportsItemLabels: false,
    });
    expect(detectMermaidDiagramKind("")).toEqual({
      mode: "fallback",
      subtype: "other",
      supportsItemLabels: false,
    });
  });
});

describe("%% openidea-layout: codec", () => {
  const base = "flowchart LR\n  %% author note\n  A[API] --> B[(DB)]";

  it("round-trips node offsets and edge bends while keeping other comments intact", () => {
    expect(hasMermaidLayout(base)).toBe(false);
    const withLayout = writeMermaidLayout(base, {
      nodes: { A: [40.4, -19.6], Z: [0, 0] },
      edges: { "0": [180.2, 95.8] },
    });
    expect(hasMermaidLayout(withLayout)).toBe(true);
    expect(withLayout).toContain("%% author note");
    expect(withLayout).toContain("%% openidea-layout:");
    expect(parseMermaidLayout(withLayout)).toEqual({
      nodes: { A: [40, -20] },
      edges: { "0": [180, 96] },
    });

    // Updating overwrites in place without duplicating the layout comment line.
    const updated = writeMermaidLayout(withLayout, { nodes: { A: [100, 12] } });
    expect(updated.match(/%% openidea-layout:/g)).toHaveLength(1);
    expect(parseMermaidLayout(updated)).toEqual({ nodes: { A: [100, 12] } });

    // Writing empty layout removes the comment cleanly.
    const cleared = writeMermaidLayout(updated, { nodes: {} });
    expect(cleared).toBe(base);
    expect(clearMermaidLayout(withLayout)).toBe(base);
  });

  it("tolerates malformed layout JSON gracefully", () => {
    const broken = `${base}\n%% openidea-layout: {not json`;
    expect(parseMermaidLayout(broken)).toEqual({ nodes: {} });
    expect(hasMermaidLayout(broken)).toBe(false);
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

  it("duplicates nodes with styles, internal edges, and offset layout positions", () => {
    const src = [
      "flowchart LR",
      "  A[Auth] --> B[Store]",
      "  style A fill:#dcfce7,stroke:#16a34a",
      '%% openidea-layout: {"nodes":{"A":[40,10]}}',
    ].join("\n");

    const { source: duped, newIds } = duplicateFlowchartNodes(src, ["A", "B"]);
    expect(newIds).toEqual(["C", "D"]);
    const model = parseFlowchart(duped)!;
    expect(model.nodes.find((n) => n.id === "C")).toMatchObject({
      label: "Auth",
      style: { fill: "#dcfce7", stroke: "#16a34a" },
    });
    expect(model.edges.some((e) => e.from === "C" && e.to === "D")).toBe(true);
    expect(parseMermaidLayout(duped).nodes.C).toEqual([72, 42]);
  });

  it("deletes nodes and edges while preserving surviving declarations and re-indexing linkStyle & layout edges", () => {
    const src = [
      "flowchart LR",
      "  A[API] --> B[Queue]",
      "  B --> C[Worker]",
      "  style A fill:#dbeafe",
      "  linkStyle 0 stroke:#2563eb",
      "  linkStyle 1 stroke:#16a34a",
      '%% openidea-layout: {"nodes":{"A":[10,0],"B":[20,0]},"edges":{"0":[50,50],"1":[150,80]}}',
    ].join("\n");

    // Delete node A -> removes edge 0, keeps B[Queue] declaration, shifts linkStyle 1 -> 0 and layout edge 1 -> 0
    const afterDeleteA = deleteFlowchartNodes(src, ["A"]);
    expect(afterDeleteA).not.toContain("style A");
    expect(afterDeleteA).toContain("B[Queue]");
    expect(afterDeleteA).toContain("B --> C[Worker]");
    expect(afterDeleteA).toContain("linkStyle 0 stroke:#16a34a");
    expect(afterDeleteA).not.toContain("linkStyle 1");
    expect(parseMermaidLayout(afterDeleteA)).toEqual({
      nodes: { B: [20, 0] },
      edges: { "0": [150, 80] },
    });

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
    src = wrapNodesInSubgraph(src, ["A", "B"], "Edge Tier");
    expect(src).toContain('subgraph sg1 ["Edge Tier"]');
    src = renameFlowchartSubgraph(src, "sg1", "Public Tier");
    expect(src).toContain('subgraph sg1 ["Public Tier"]');

    // Add second subgraph and move node B into it
    src = wrapNodesInSubgraph(src, ["C"], "Data Tier");
    src = moveNodeToSubgraph(src, "B", "sg2");
    const model = parseFlowchart(src)!;
    expect(model.subgraphs.find((s) => s.id === "sg1")!.nodeIds).toEqual(["A"]);
    expect(model.subgraphs.find((s) => s.id === "sg2")!.nodeIds).toEqual(["C", "B"]);

    // Move B out to root
    src = moveNodeToSubgraph(src, "B", null);
    expect(parseFlowchart(src)!.subgraphs.find((s) => s.id === "sg2")!.nodeIds).toEqual(["C"]);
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

  it("reverses edge direction and swaps fromPort/toPort in %% openidea-layout:", () => {
    const src = [
      "flowchart LR",
      "  A[Client] ==>|auth| B[Server]",
      '%% openidea-layout: {"nodes":{},"edges":{"0":{"route":"elbow","fromPort":"e","toPort":"w"}}}',
    ].join("\n");

    const reversed = reverseFlowchartEdge(src, 0);
    expect(reversed).toContain("A[Client]");
    expect(reversed).toContain("B[Server]");
    expect(reversed).toContain("B ==>|auth| A");
    const layout = parseMermaidLayout(reversed);
    expect(normalizeEdgeLayout(layout.edges?.["0"])).toEqual({
      route: "elbow",
      fromPort: "w",
      toPort: "e",
    });
  });

  it("round-trips both compact [x,y] edge bends and rich {route, bend, fromPort, toPort} edge layouts", () => {
    const base = "flowchart LR\n  A --> B\n  B --> C";
    const written = writeMermaidLayout(base, {
      nodes: {},
      edges: {
        "0": { route: "curved", bend: [120, 45] },
        "1": { route: "elbow", bend: [210, 90], fromPort: "s", toPort: "w" },
      },
    });
    // Edge 0 compacts to tuple for backwards compatibility; edge 1 preserves rich object
    expect(written).toContain('"0":[120,45]');
    expect(written).toContain('"1":{"route":"elbow","bend":[210,90],"fromPort":"s","toPort":"w"}');

    const parsed = parseMermaidLayout(written);
    expect(normalizeEdgeLayout(parsed.edges?.["0"])).toEqual({ route: "curved", bend: [120, 45] });
    expect(normalizeEdgeLayout(parsed.edges?.["1"])).toEqual({
      route: "elbow",
      bend: [210, 90],
      fromPort: "s",
      toPort: "w",
    });
  });

  it("persists pinned node pos coordinates across edge mutations, cleans deleted nodes, and clears pos on direction change", () => {
    const base = "flowchart LR\n  A[Client] --> B[API]\n  C[DB]";
    const pinned = writeMermaidLayout(base, {
      nodes: {},
      pos: { A: [80, 60], B: [240, 60], C: [400, 140] },
      edges: { "0": { route: "straight" } },
    });
    expect(hasMermaidLayout(pinned)).toBe(true);
    expect(parseMermaidLayout(pinned).pos).toEqual({ A: [80, 60], B: [240, 60], C: [400, 140] });

    // Deleting edge 0 preserves pinned pos
    const afterEdgeDel = deleteFlowchartEdge(pinned, 0);
    expect(parseMermaidLayout(afterEdgeDel).pos).toEqual({ A: [80, 60], B: [240, 60], C: [400, 140] });

    // Deleting node C removes C from pos while keeping A and B
    const afterNodeDel = deleteFlowchartNodes(pinned, ["C"]);
    expect(parseMermaidLayout(afterNodeDel).pos).toEqual({ A: [80, 60], B: [240, 60] });

    // Switching diagram direction clears pos so Dagre re-orients nodes
    const reoriented = setFlowchartDirection(pinned, "TD");
    expect(parseMermaidLayout(reoriented).pos).toBeUndefined();
    expect(reoriented.startsWith("flowchart TD")).toBe(true);
  });
});
