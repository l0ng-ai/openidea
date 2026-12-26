import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { applyMermaidLayoutToSvg, shouldApplyMermaidLayout } from "../mermaidLayout";
import { useLiveMarkdown } from "../live";
import { parseFlowchart } from "../mermaidVisualModel";
import { MarkdownRichEditor } from "./MarkdownRichEditor";

/** Deterministic SVG builder mimicking Mermaid v12 flowchart DOM so interactive overlays work in jsdom. */
function renderMockMermaidSvg(src: string): string {
  const model = parseFlowchart(src);
  if (src.includes("INVALID_SYNTAX")) return "";
  if (!model) {
    return `<svg viewBox="0 0 320 160" width="320" height="160"><text x="160" y="80">${src.split("\n")[0]}</text></svg>`;
  }
  const nodesSvg = model.nodes
    .map(
      (n, idx) =>
        `<g class="node default" id="flowchart-${n.id}-${idx}" data-id="${n.id}" transform="translate(${80 + idx * 140}, 80)">` +
        `<rect x="-40" y="-20" width="80" height="40"/><text>${n.label}</text></g>`,
    )
    .join("");
  const nodePos = new Map(model.nodes.map((n, idx) => [n.id, { x: 80 + idx * 140, y: 80 }]));
  const edgesSvg = model.edges
    .map((e, idx) => {
      const a = nodePos.get(e.from) ?? { x: 80, y: 80 };
      const b = nodePos.get(e.to) ?? { x: 220, y: 80 };
      return `<path class="flowchart-link" id="L_${e.from}_${e.to}_${idx}" d="M ${a.x + 40} ${a.y} L ${b.x - 40} ${b.y}"/>`;
    })
    .join("");
  const labelsSvg = model.edges
    .map((e, idx) => {
      const a = nodePos.get(e.from) ?? { x: 80, y: 80 };
      const b = nodePos.get(e.to) ?? { x: 220, y: 80 };
      return `<g class="edgeLabel" id="el-${idx}" transform="translate(${(a.x + b.x) / 2}, ${(a.y + b.y) / 2})"><text>${e.label}</text></g>`;
    })
    .join("");
  const subgraphsSvg = model.subgraphs
    .map(
      (sg, idx) =>
        `<g class="cluster" id="${sg.id}" data-id="${sg.id}"><rect x="${20 + idx * 200}" y="20" width="160" height="120"/></g>`,
    )
    .join("");

  const wrap = document.createElement("div");
  wrap.innerHTML =
    `<svg viewBox="0 0 500 200" width="500" height="200">` +
    `<g class="clusters">${subgraphsSvg}</g>` +
    `<g class="edgePaths">${edgesSvg}</g>` +
    `<g class="edgeLabels">${labelsSvg}</g>` +
    `<g class="nodes">${nodesSvg}</g>` +
    `</svg>`;
  const svg = wrap.querySelector("svg")!;
  if (shouldApplyMermaidLayout(src)) applyMermaidLayoutToSvg(svg, src);
  return wrap.innerHTML;
}

vi.mock("../mermaid", () => ({
  renderMermaidSvg: vi.fn(async (src: string) => {
    if (src.includes("INVALID_SYNTAX")) return { error: "Syntax error in diagram" };
    return { svg: renderMockMermaidSvg(src), width: 500 };
  }),
}));

vi.mock("../../previewImages", () => ({
  imageUrl: vi.fn(),
}));

const PATH = "/project/docs/architecture.md";
const handles: TextEditorHandle[] = [];

function mountDoc(initialDoc: string, readOnly = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({
    state: EditorState.create({
      doc: initialDoc,
      extensions: [EditorState.readOnly.of(readOnly)],
    }),
    parent: host,
  });
  const handle: TextEditorHandle = {
    view,
    ctx: { doc: 1, path: PATH, language: "markdown", uiMode: "Markdown", readOnly },
    tabId: "tab-mermaid",
  };
  _addEditor(handle);
  handles.push(handle);
  useLiveMarkdown.setState({
    [PATH]: {
      text: view.state.doc,
      topLine: 0,
      sourceAtEnd: false,
      scrollSeq: 0,
      fontZoom: 0,
      caretLine: 0,
      caretSeq: 0,
      previewTop: 0,
    },
  });
  const rendered = render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-mermaid" />);
  return { view, rendered };
}

function mockSvgBounds(svg: SVGSVGElement, width = 500, height = 200) {
  vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

afterEach(() => {
  cleanup();
  while (handles.length) {
    const h = handles.pop()!;
    _removeEditor(h);
    const parent = h.view.dom.parentElement;
    h.view.destroy();
    parent?.remove();
  }
  useLiveMarkdown.setState({}, true);
  useProject.setState({ settings: null });
  vi.clearAllMocks();
});

describe("MermaidVisualEditor in Live Preview", () => {
  it("starts quietly in Reading mode, never traps plain wheel scroll, and enters Inline Quick-Edit on click", async () => {
    const doc = "```mermaid\nflowchart LR\n  A[API] --> B[DB]\n```\n";
    const { rendered } = mountDoc(doc);

    const preview = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]");
      expect(el).not.toBeNull();
      expect(el!.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull();
      return el!;
    });

    expect(preview.getAttribute("data-edit-mode")).toBe("reading");
    expect(screen.queryByRole("toolbar", { name: "Diagram editor" })).toBeNull();
    // No redundant code-block "Edit source" bar above the diagram in Reading mode; only the unified hover pill.
    expect(screen.queryByRole("button", { name: "Edit source" })).toBeNull();
    expect(screen.getByRole("button", { name: "Code" })).toBeInTheDocument();

    // Natural width custom properties match Preview Only's INLINE_DRAWING_CSS sizing contract.
    const stage = preview.querySelector<HTMLElement>("[data-natural-width]");
    expect(stage).not.toBeNull();
    expect(stage!.style.getPropertyValue("--diagram-width")).toBe("500px");
    expect(stage!.style.getPropertyValue("--diagram-units")).toBe("500");

    // Clicking Code reveals the code header with Hide source and removes the duplicate Code button from the hover pill.
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    expect(screen.getByRole("button", { name: "Hide source" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Code" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    expect(screen.queryByRole("button", { name: "Edit source" })).toBeNull();

    // Plain wheel does not zoom; Ctrl+wheel zooms.
    const viewport = preview.querySelector<HTMLElement>("[data-mermaid-viewport]")!;
    fireEvent.wheel(viewport, { deltaY: -120 });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(preview.getAttribute("data-edit-mode")).toBe("inline");
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("100%");

    fireEvent.wheel(viewport, { deltaY: -120, ctrlKey: true });
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("112%");

    // Escape exits inline edit mode back to quiet Reading mode.
    fireEvent.keyDown(preview, { key: "Escape" });
    expect(preview.getAttribute("data-edit-mode")).toBe("reading");
  });

  it("supports marquee multi-select, double-click canvas add, keyboard Cmd+D duplicate, and Backspace delete", async () => {
    const doc = "```mermaid\nflowchart LR\n  A[One] --> B[Two]\n```\n";
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);

    // Drag background marquee covering both A (80,80) and B (220,80)
    fireEvent.pointerDown(overlay, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(overlay, { button: 0, clientX: 300, clientY: 160 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 300, clientY: 160 });

    // Bulk apply Amber color to both selected nodes at once
    await waitFor(() => expect(screen.getByRole("region", { name: "Node properties" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Amber" }));
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("style A fill:#fef3c7");
      expect(view.state.doc.toString()).toContain("style B fill:#fef3c7");
    });

    // Keyboard Cmd+D duplicates both selected nodes (C & D)
    const rootEl = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;
    fireEvent.keyDown(rootEl, { key: "d", metaKey: true });
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("C[One]");
      expect(view.state.doc.toString()).toContain("D[Two]");
    });

    // Keyboard Backspace deletes the newly selected duplicates (C & D)
    fireEvent.keyDown(rootEl, { key: "Backspace" });
    await waitFor(() => {
      expect(view.state.doc.toString()).not.toContain("C[One]");
      expect(view.state.doc.toString()).not.toContain("D[Two]");
    });

    // Double-click empty canvas creates a new node
    fireEvent.doubleClick(overlay, { clientX: 400, clientY: 150 });
    await waitFor(() => expect(view.state.doc.toString()).toContain("C[New node]"));
  });

  it("supports full Phase 1 flowchart visual editing (add, rename, shape, color, border, edge style/arrow/color, subgraph, direction, duplicate, delete, and TipTap Undo/Redo)", async () => {
    const doc = "```mermaid\nflowchart TD\n  %% keep comment\n  A[Start] --> B[End]\n```\n";
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    // Direction TD -> LR
    fireEvent.change(screen.getByLabelText("Diagram direction"), { target: { value: "LR" } });
    await waitFor(() => expect(view.state.doc.toString()).toContain("flowchart LR"));

    // Select node A on overlay
    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);

    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 80, clientY: 80 });

    // Node inspector appears -> open collapsed Change shape dropdown -> Diamond, color Blue, border Dashed
    const nodeInspector = await waitFor(() => screen.getByRole("region", { name: "Node properties" }));
    expect(nodeInspector).toBeInTheDocument();

    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Change shape" }));
    const shapeMenu = await waitFor(() => within(nodeInspector).getByRole("menu", { name: "Change shape" }));
    fireEvent.click(within(shapeMenu).getByRole("menuitemradio", { name: "Diamond" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("A{Start}"));

    fireEvent.click(screen.getByRole("button", { name: "Blue" }));
    await waitFor(() =>
      expect(view.state.doc.toString()).toContain("style A fill:#dbeafe,stroke:#2563eb,color:#1e3a8a"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Dashed" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("stroke-dasharray:5 5"));

    // Double-click node A -> multi-line inline rename (Enter adds a newline; Cmd+Enter commits <br/>)
    fireEvent.doubleClick(overlay.querySelector('[data-hit-node="A"]')!);
    const labelInput = await waitFor(() => screen.getByLabelText<HTMLTextAreaElement>("Diagram label"));
    expect(labelInput.tagName).toBe("TEXTAREA");
    fireEvent.change(labelInput, { target: { value: "Gateway\nJWT Auth" } });
    expect(labelInput.rows).toBe(2);
    fireEvent.keyDown(labelInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('A{"Gateway<br/>JWT Auth"}'));

    // Reopening the inline editor converts <br/> back into editable lines
    fireEvent.doubleClick(overlay.querySelector('[data-hit-node="A"]')!);
    const reopened = await waitFor(() => screen.getByLabelText<HTMLTextAreaElement>("Diagram label"));
    expect(reopened.value).toBe("Gateway\nJWT Auth");
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByLabelText("Diagram label")).toBeNull();

    // Untouched comment survives every surgical mutation!
    expect(view.state.doc.toString()).toContain("%% keep comment");

    // Wrap selected node in Subgraph
    fireEvent.click(nodeInspector.querySelectorAll("button")[nodeInspector.querySelectorAll("button").length - 2]!);
    await waitFor(() => expect(view.state.doc.toString()).toContain('subgraph sg1 ["Group"]'));

    // Select edge 0 -> change to Thick + Both + Green + label
    const hitEdge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.pointerDown(hitEdge0, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 150, clientY: 80 });

    await waitFor(() => expect(screen.getByRole("region", { name: "Edge properties" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Thick" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("==>"));
    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("<==>"));
    fireEvent.click(screen.getByRole("button", { name: "Green" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("linkStyle 0 stroke:#16a34a"));

    // Add node via toolbar + Undo via Ctrl+Z on canvas
    fireEvent.click(screen.getByRole("button", { name: "Add node" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("C[New node]"));

    const rootEl = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;
    act(() => {
      fireEvent.keyDown(rootEl, { key: "z", metaKey: true });
    });
    await waitFor(() => expect(view.state.doc.toString()).not.toContain("C[New node]"));

    // Redo via Meta+Shift+Z restores the added node
    act(() => {
      fireEvent.keyDown(rootEl, { key: "z", metaKey: true, shiftKey: true });
    });
    await waitFor(() => expect(view.state.doc.toString()).toContain("C[New node]"));
  });

  it("supports Phase 2 drag-to-reposition, drag-to-connect ports, edge bend handles, marquee multi-select, Reset to Auto, and Expanded Focus Canvas", async () => {
    const doc = "```mermaid\nflowchart LR\n  A[API] --> B[DB]\n```\n";
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);

    // 1. Drag node B by (+60, +30) -> persists %% openidea-layout:
    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerMove(overlay, { button: 0, clientX: 280, clientY: 110 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 280, clientY: 110 });

    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("%% openidea-layout:");
      expect(view.state.doc.toString()).toContain('"B":[60,30]');
    });
    expect(screen.getByText("Custom layout")).toBeInTheDocument();

    // 2. Drag edge 0 bend handle -> persists edge control point
    fireEvent.pointerDown(overlay.querySelector('[data-hit-edge="0"]')!, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 150, clientY: 80 });
    const bendHandle = await waitFor(() => {
      const h = overlay.querySelector<SVGCircleElement>('[data-bend-edge="0"]');
      expect(h).not.toBeNull();
      return h!;
    });
    fireEvent.pointerDown(bendHandle, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerMove(overlay, { button: 0, clientX: 170, clientY: 140 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 170, clientY: 140 });
    await waitFor(() => expect(view.state.doc.toString()).toContain('"edges":{"0":[170,140]}'));

    // 3. Reset to Auto removes %% openidea-layout:
    fireEvent.click(screen.getByRole("button", { name: "Reset to Auto" }));
    await waitFor(() => expect(view.state.doc.toString()).not.toContain("%% openidea-layout:"));
    expect(screen.getByText("Auto layout")).toBeInTheDocument();

    // 4. Drag port from node A to empty canvas opens Lucidchart Shape Auto-Prompt -> pick Rectangle -> spawns connected child node C
    fireEvent.pointerDown(overlay.querySelector('[data-hit-node="A"]')!, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 80, clientY: 80 });
    const portA = await waitFor(() => {
      const p = overlay.querySelector<SVGCircleElement>('[data-port-node="A"]');
      expect(p).not.toBeNull();
      return p!;
    });
    fireEvent.pointerDown(portA, { button: 0, clientX: 120, clientY: 80 });
    fireEvent.pointerMove(overlay, { button: 0, clientX: 420, clientY: 160 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 420, clientY: 160 });
    const promptDialog = await waitFor(() => screen.getByRole("dialog", { name: "Insert shape" }));
    fireEvent.click(within(promptDialog).getByRole("button", { name: "Rectangle" }));
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("C[New node]");
      expect(view.state.doc.toString()).toContain("A --> C");
    });

    // 5. Open Expanded Focus Canvas -> left Shapes rail (no duplicate Add node in top bar), bottom-right viewport HUD, live source drawer + non-destructive syntax error handling
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Shapes" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Add node" })).toBeNull();
    expect(dialog.querySelector("[data-mermaid-viewport-hud]")).not.toBeNull();

    // Click Hexagon in left palette adds a Hexagon node
    fireEvent.click(screen.getByRole("region", { name: "Shapes" }).querySelector('button[aria-label="Hexagon"]')!);
    await waitFor(() => expect(view.state.doc.toString()).toContain("D{{New node}}"));

    // Node inspector in Expanded Canvas uses collapsed Change shape dropdown (never duplicating the 9 left-rail shapes)
    const expandedInspector = within(dialog).getByRole("region", { name: "Node properties" });
    expect(within(expandedInspector).getByRole("button", { name: "Change shape" })).toBeInTheDocument();
    expect(within(expandedInspector).queryByRole("menuitemradio", { name: "Diamond" })).toBeNull();

    // Toggle Code drawer & type invalid syntax -> shows error banner without losing last good SVG
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    const textarea = await waitFor(() => screen.getByLabelText("Mermaid source"));
    fireEvent.change(textarea, { target: { value: "flowchart LR\n  INVALID_SYNTAX" } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Syntax error in diagram"));
    expect(dialog.querySelector("svg")).not.toBeNull();

    // Close expanded dialog
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mermaid visual editor" })).toBeNull());
  });

  it("supports structured sequenceDiagram editing (rename, reorder up/down, add, delete) without flowchart controls", async () => {
    const doc = [
      "```mermaid",
      "sequenceDiagram",
      "  participant A as Client",
      "  participant B as API",
      "  A->>B: Login",
      "  B-->>A: Token",
      "```",
      "",
    ].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    // Flowchart controls must NOT appear for sequence diagrams.
    expect(screen.queryByLabelText("Diagram direction")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add node" })).toBeNull();

    // Select first message, move it down, then rename it.
    fireEvent.click(screen.getByRole("button", { name: "A → B: Login" }));
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    await waitFor(() => {
      const lines = view.state.doc.toString().split("\n");
      expect(lines.indexOf("  B-->>A: Token")).toBeLessThan(lines.indexOf("  A->>B: Login"));
    });

    // Add a new sequence message
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("A->>B: New message"));
  });

  it("gracefully falls back for pie charts by enabling inline label editing without flowchart tools", async () => {
    const pieDoc = '```mermaid\npie title Stack\n  "Rust" : 60\n  "TypeScript" : 40\n```\n';
    const { view, rendered } = mountDoc(pieDoc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    expect(screen.queryByRole("button", { name: "Add node" })).toBeNull();
    expect(screen.queryByLabelText("Diagram direction")).toBeNull();
    expect(rendered.container.querySelector('[data-mermaid-fallback-badge="pie"]')).not.toBeNull();

    // Edit pie slice label inline
    fireEvent.click(screen.getByRole("button", { name: "Rust" }));
    const input = await waitFor(() => screen.getByLabelText("Edit label"));
    fireEvent.change(input, { target: { value: "Rust Core" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(view.state.doc.toString()).toContain('"Rust Core" : 60'));
  });

  it("gracefully falls back for non-label diagrams like mindmap without flowchart tools or label strip", async () => {
    const mindmapDoc = "```mermaid\nmindmap\n  root((OpenIDEA))\n```\n";
    const { rendered } = mountDoc(mindmapDoc);
    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(rendered.container.querySelector('[data-mermaid-fallback-badge="other"]')).not.toBeNull();
    expect(rendered.container.querySelector("[data-mermaid-fallback-strip]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add node" })).toBeNull();
  });

  it("hides editing controls in read-only Live Preview while preserving viewer Expand and Code controls", async () => {
    const doc = "```mermaid\nflowchart LR\n  A --> B\n```\n";
    const { rendered } = mountDoc(doc, true);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByRole("button", { name: "Expand diagram" })).toBeInTheDocument();
  });

  it("supports modeless hover-port connecting (no Connect button), pins node positions, Route styles, Reverse, endpoint rewiring, and auto-saves inline labels on tap-away", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[Client] --> B[API]", "  C[Cache]", "```", ""].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    // Modeless UX: no redundant Connect mode toggle button in toolbar
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 500,
      height: 200,
      right: 500,
      bottom: 200,
      toJSON: () => ({}),
    } as DOMRect);

    // 1. Modeless Lucidchart-style port drag: hover/select A -> drag east port to C -> adds A --> C AND pins existing node positions
    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(hitA, { button: 0, clientX: 80, clientY: 80 });

    const portAE = await waitFor(() => {
      const p = overlay.querySelector<SVGCircleElement>('[data-port-node="A"][data-port-side="e"]');
      expect(p).not.toBeNull();
      return p!;
    });
    fireEvent.pointerDown(portAE, { button: 0, clientX: 120, clientY: 80 });
    fireEvent.pointerMove(overlay, { clientX: 322, clientY: 80 });
    fireEvent.pointerUp(overlay, { clientX: 322, clientY: 80 });

    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("A --> C");
      expect(text).toContain('"pos":{"A":[80,80],"B":[220,80],"C":[360,80]}');
    });

    // 2. Select edge 0 (A --> B) -> switch Route to Straight, then Elbow, then Reverse direction
    const hitEdge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.pointerDown(hitEdge0, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(hitEdge0, { button: 0, clientX: 150, clientY: 80 });

    const edgeInspector = await waitFor(() => rendered.container.querySelector('[data-mermaid-inspector="edge"]')!);
    fireEvent.click(within(edgeInspector as HTMLElement).getByRole("button", { name: "Straight" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain('"route":"straight"'));

    fireEvent.click(within(edgeInspector as HTMLElement).getByRole("button", { name: "Elbow" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain('"route":"elbow"'));

    fireEvent.click(within(edgeInspector as HTMLElement).getByRole("button", { name: "Reverse" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("B --> A"));

    // 3. Drag edge 0's `to` endpoint handle (currently pointing to A) onto node C's west side -> rewires B --> C with explicit toPort
    const toHandle = await waitFor(() => {
      const h = overlay.querySelector<SVGCircleElement>('[data-endpoint-edge="0"][data-endpoint-end="to"]');
      expect(h).not.toBeNull();
      return h!;
    });
    const [vbX, vbY, vbW, vbH] = (overlay.getAttribute("viewBox") ?? "0 0 500 200").split(/\s+/).map(Number);
    const svgToClient = (sx: number, sy: number) => ({
      clientX: ((sx - vbX!) / vbW!) * 500,
      clientY: ((sy - vbY!) / vbH!) * 200,
    });
    const fromPt = svgToClient(80, 80);
    const toCPt = svgToClient(322, 80);
    fireEvent.pointerDown(toHandle, { button: 0, ...fromPt });
    fireEvent.pointerMove(overlay, toCPt);
    fireEvent.pointerUp(overlay, toCPt);

    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("B --> C");
      expect(text).toContain('"toPort":"w"');
    });

    // 4. Double-click node A, edit its label, then tap node B -> exits inline edit mode AND saves the new label
    const hitAAgain = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.doubleClick(hitAAgain, { clientX: 80, clientY: 80 });
    const textarea = await waitFor(() => screen.getByLabelText("Diagram label"));
    fireEvent.change(textarea, { target: { value: "Mobile\nClient" } });

    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(hitB, { button: 0, clientX: 220, clientY: 80 });

    await waitFor(() => {
      expect(screen.queryByLabelText("Diagram label")).toBeNull();
      expect(view.state.doc.toString()).toContain('A["Mobile<br/>Client"]');
    });

    // 5. Double-click node B, edit its label, then tap empty canvas area -> exits inline edit mode AND saves
    fireEvent.doubleClick(overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!, { clientX: 220, clientY: 80 });
    const textarea2 = await waitFor(() => screen.getByLabelText("Diagram label"));
    fireEvent.change(textarea2, { target: { value: "Edge API" } });
    fireEvent.pointerDown(overlay, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 10, clientY: 10 });

    await waitFor(() => {
      expect(screen.queryByLabelText("Diagram label")).toBeNull();
      expect(view.state.doc.toString()).toContain("B[Edge API]");
    });
  });

  it("supports Lucidchart Phases A-C: Quick-Add port click, drop Shape Auto-Prompt, Type-to-Edit, Smart Line attach, right-click menu, Arrow nudge, Alt+drag duplicate, Cmd+A, and Align/Distribute", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[Start] --> B[Middle]", "  C[End]", "```", ""].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);
    const rootEl = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;

    // 1. Phase A — Type-to-Edit: select A and press "G" -> immediately opens inline editor seeded with "G"
    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.keyDown(rootEl, { key: "G" });
    const typeInput = await waitFor(() => screen.getByLabelText("Diagram label"));
    expect(typeInput).toHaveValue("G");
    fireEvent.change(typeInput, { target: { value: "Gateway" } });
    fireEvent.keyDown(typeInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain("A[Gateway]"));

    // 2. Phase A — Quick-Add: hover A's south port -> shows ghost preview; single-click -> spawns connected node D & focuses inline label
    const portAS = await waitFor(() => {
      const p = overlay.querySelector<SVGCircleElement>('[data-port-node="A"][data-port-side="s"]');
      expect(p).not.toBeNull();
      return p!;
    });
    fireEvent.pointerEnter(portAS.parentElement!);
    await waitFor(() => expect(overlay.querySelector("[data-mermaid-quick-add-preview]")).not.toBeNull());
    fireEvent.pointerDown(portAS, { button: 0, clientX: 80, clientY: 100 });
    fireEvent.pointerUp(portAS, { button: 0, clientX: 80, clientY: 100 });
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("D[New node]");
      expect(view.state.doc.toString()).toContain("A --> D");
    });
    const quickInput = await waitFor(() => screen.getByLabelText("Diagram label"));
    fireEvent.change(quickInput, { target: { value: "Audit" } });
    fireEvent.keyDown(quickInput, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("D[Audit]");
      // Quick-Add ghost preview must never stay stuck after port interaction completes.
      expect(overlay.querySelector("[data-mermaid-quick-add-preview]")).toBeNull();
    });

    // 3. Phase B — Smart Line vs Pinned Port: drag B's east port to C's interior center -> omits toPort (Smart Line)
    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(hitB, { button: 0, clientX: 220, clientY: 80 });
    const [vbX, vbY, vbW, vbH] = (overlay.getAttribute("viewBox") ?? "0 0 500 200").split(/\s+/).map(Number);
    const toClient = (sx: number, sy: number) => ({
      clientX: ((sx - vbX!) / vbW!) * 500,
      clientY: ((sy - vbY!) / vbH!) * 200,
    });
    const portBE = await waitFor(() =>
      overlay.querySelector<SVGCircleElement>('[data-port-node="B"][data-port-side="e"]')!,
    );
    fireEvent.pointerDown(portBE, { button: 0, ...toClient(260, 80) });
    fireEvent.pointerMove(overlay, toClient(360, 80));
    fireEvent.pointerUp(overlay, toClient(360, 80));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("B --> C");
      expect(text).not.toContain('"toPort"');
    });

    // 4. Phase B — Right-click context menu on edge 0 -> Reverse flips A --> B to B --> A
    const edge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.contextMenu(edge0, toClient(150, 80));
    const menu = await waitFor(() => screen.getByRole("menu"));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reverse" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("B --> A"));

    // 5. Phase C — Arrow / Shift+Arrow nudge + Cmd+A select all + Multi-select Align & Distribute
    fireEvent.keyDown(rootEl, { key: "a", metaKey: true });
    const nodeInspector = await waitFor(() => rendered.container.querySelector('[data-mermaid-inspector="node"]')!);
    expect(within(nodeInspector as HTMLElement).getByRole("button", { name: "Align top" })).toBeInTheDocument();
    expect(
      within(nodeInspector as HTMLElement).getByRole("button", { name: "Distribute horizontally" }),
    ).toBeInTheDocument();

    fireEvent.click(within(nodeInspector as HTMLElement).getByRole("button", { name: "Align top" }));
    await waitFor(() => {
      // Node D (which was spawned below A) now aligns to the same top Y=80 as A, B, C
      expect(view.state.doc.toString()).toContain('"D":[80,80]');
    });

    // Nudge all selected nodes right by +8px with ArrowRight, then down by +1px with Shift+ArrowDown
    fireEvent.keyDown(rootEl, { key: "ArrowRight" });
    await waitFor(() => expect(view.state.doc.toString()).toContain('"A":[88,80]'));
    fireEvent.keyDown(rootEl, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('"A":[88,81]'));

    // 6. Phase C — Option/Alt+drag while A, B, C, D are all selected duplicates the entire group + internal edges at the drop offset
    const hitC = overlay.querySelector<SVGRectElement>('[data-hit-node="C"]')!;
    const [vbX2, vbY2, vbW2, vbH2] = (overlay.getAttribute("viewBox") ?? "0 0 500 200").split(/\s+/).map(Number);
    const toClient2 = (sx: number, sy: number) => ({
      clientX: ((sx - vbX2!) / vbW2!) * 500,
      clientY: ((sy - vbY2!) / vbH2!) * 200,
    });
    fireEvent.pointerDown(hitC, { button: 0, altKey: true, ...toClient2(368, 81) });
    fireEvent.pointerMove(overlay, toClient2(368, 141));
    fireEvent.pointerUp(overlay, toClient2(368, 141));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("E[Gateway]");
      expect(text).toContain("G[End]");
      expect(text).toContain("F --> G");
    });
  });

  it("supports Lucidchart canvas gaps: default Elbow connections, double-click canvas placement, Cmd+C/Cmd+V copy/paste, delete pinning, right-click blank canvas menu, and Zoom to Fit", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[Client] --> B[Service]", "```", ""].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);
    const rootEl = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;

    // 1. Double-click empty canvas -> places node C right at (360, 140), pins A & B, and auto-focuses inline label editor
    fireEvent.doubleClick(overlay, { clientX: 360, clientY: 140 });
    const inlineInput = await waitFor(() => screen.getByLabelText("Diagram label"));
    fireEvent.change(inlineInput, { target: { value: "Worker" } });
    fireEvent.keyDown(inlineInput, { key: "Enter", metaKey: true });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("C[Worker]");
      expect(text).toContain('"C":[360,140]');
      expect(text).toContain('"A":[80,80]');
      expect(text).toContain('"B":[220,80]');
    });

    // 2. Connect B -> C via port drag -> defaults to rounded Elbow route
    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(hitB, { button: 0, clientX: 220, clientY: 80 });
    const [vbX, vbY, vbW, vbH] = (overlay.getAttribute("viewBox") ?? "0 0 500 200").split(/\s+/).map(Number);
    const toClient = (sx: number, sy: number) => ({
      clientX: ((sx - vbX!) / vbW!) * 500,
      clientY: ((sy - vbY!) / vbH!) * 200,
    });
    const portBS = await waitFor(() =>
      overlay.querySelector<SVGCircleElement>('[data-port-node="B"][data-port-side="s"]')!,
    );
    fireEvent.pointerDown(portBS, { button: 0, ...toClient(220, 100) });
    fireEvent.pointerMove(overlay, toClient(360, 140));
    fireEvent.pointerUp(overlay, toClient(360, 140));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("B --> C");
      expect(text).toContain('"route":"elbow"');
    });

    // 3. Copy/Paste (Cmd+C -> Cmd+V) of selected node B -> pastes clone D cleanly offset without moving A/B/C
    fireEvent.pointerDown(overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!, {
      button: 0,
      ...toClient(220, 80),
    });
    fireEvent.pointerUp(overlay, toClient(220, 80));
    fireEvent.keyDown(rootEl, { key: "c", metaKey: true });
    fireEvent.keyDown(rootEl, { key: "v", metaKey: true });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("D[Service]");
      expect(text).toContain('"D":[248,108]');
      expect(text).toContain('"A":[80,80]');
    });

    // 4. Right-click empty canvas -> opens canvas context menu with Add node, Paste, Select all, Reset to Auto
    fireEvent.contextMenu(overlay, { clientX: 440, clientY: 30 });
    const canvasMenu = await waitFor(() => screen.getByRole("menu"));
    expect(within(canvasMenu).getByRole("menuitem", { name: "Add node" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Paste" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Select all" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Reset to Auto" })).toBeInTheDocument();
    fireEvent.click(within(canvasMenu).getByRole("menuitem", { name: "Paste" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("E[Service]"));

    // 5. Delete selected node E -> removes E while keeping surviving nodes pinned
    fireEvent.keyDown(rootEl, { key: "Backspace" });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).not.toContain("E[Service]");
      expect(text).toContain('"A":[80,80]');
    });

    // 6. Expanded viewport HUD includes Zoom to fit button
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));
    const fitBtn = within(dialog).getByRole("button", { name: "Zoom to fit" });
    expect(fitBtn).toBeInTheDocument();
    fireEvent.click(fitBtn);
  });
});
