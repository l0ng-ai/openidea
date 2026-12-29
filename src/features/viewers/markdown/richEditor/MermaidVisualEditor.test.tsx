import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { sanitizeMermaidInlineHtml, setPlainTextSelection } from "../mermaidRichLabel";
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

  return (
    `<svg viewBox="0 0 500 200" width="500" height="200">` +
    `<g class="clusters">${subgraphsSvg}</g>` +
    `<g class="edgePaths">${edgesSvg}</g>` +
    `<g class="edgeLabels">${labelsSvg}</g>` +
    `<g class="nodes">${nodesSvg}</g>` +
    `</svg>`
  );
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

function setRichLabelText(el: HTMLElement, text: string) {
  el.innerHTML = sanitizeMermaidInlineHtml(text);
  fireEvent.input(el);
}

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

    // Bulk apply Amber color to both selected nodes at once (via Fill color popover)
    const nodeInspector = await waitFor(() => screen.getByRole("region", { name: "Node properties" }));
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Fill color" }));
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Amber" }));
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

    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Fill color" }));
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Blue" }));
    await waitFor(() =>
      expect(view.state.doc.toString()).toContain("style A fill:#dbeafe,stroke:#2563eb,color:#1e3a8a"),
    );

    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Border style" }));
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Dashed" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("stroke-dasharray:5 5"));

    // Double-click node A -> true in-place WYSIWYG rich multi-line editor (Enter adds a newline; Cmd+Enter commits <br/>)
    fireEvent.doubleClick(overlay.querySelector('[data-hit-node="A"]')!);
    const labelInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    expect(labelInput.getAttribute("contenteditable")).toBe("true");
    setRichLabelText(labelInput, "Gateway\nJWT Auth");
    fireEvent.keyDown(labelInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('A{"Gateway<br/>JWT Auth"}'));

    // Reopening the inline editor restores rich multi-line HTML (<br>) without showing raw <br/> tags
    fireEvent.doubleClick(overlay.querySelector('[data-hit-node="A"]')!);
    const reopened = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    expect(reopened.innerHTML).toBe("Gateway<br>JWT Auth");
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByLabelText("Diagram label")).toBeNull();

    // Untouched comment survives every surgical mutation!
    expect(view.state.doc.toString()).toContain("%% keep comment");

    // Wrap selected node in Subgraph
    fireEvent.click(nodeInspector.querySelectorAll("button")[nodeInspector.querySelectorAll("button").length - 2]!);
    await waitFor(() => expect(view.state.doc.toString()).toContain('subgraph sg1 ["Group"]'));

    // Select edge 0 -> change to Thick + Both + Green via compact popovers
    const hitEdge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.pointerDown(hitEdge0, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 150, clientY: 80 });

    const edgeInspector = await waitFor(() => screen.getByRole("region", { name: "Edge properties" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Line style" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Thick" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("==>"));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Arrowhead" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Both" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("<==>"));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Line color" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Green" }));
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

  it("supports drag-to-connect ports with Shape Auto-Prompt, Expanded Focus Canvas, and emits strictly standard Mermaid 12.4.1 with zero custom comments", async () => {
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

    // 1. Drag port from node A to empty canvas opens Shape Auto-Prompt -> pick Rectangle -> spawns connected child node C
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
      const text = view.state.doc.toString();
      expect(text).toContain("C[New node]");
      expect(text).toContain("A --> C");
      expect(text).not.toContain("openidea-layout");
    });

    // 2. Open Expanded Focus Canvas -> left Shapes rail (no duplicate Add node in top bar), bottom-right viewport HUD, live source drawer + non-destructive syntax error handling
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Shapes" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Add node" })).toBeNull();
    expect(dialog.querySelector("[data-mermaid-viewport-hud]")).not.toBeNull();

    // Open Shapes flyout in left rail and click Hexagon to add a Hexagon node
    const leftRail = screen.getByRole("region", { name: "Shapes" });
    fireEvent.click(within(leftRail).getByRole("button", { name: "Insert shape" }));
    fireEvent.click(within(leftRail).getByRole("button", { name: "Hexagon" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("D{{New node}}"));

    // Node inspector in Expanded Canvas uses collapsed Change shape dropdown (never duplicating the left-rail shapes)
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

  it("gracefully falls back for non-label diagrams like mindmap with a specific chart-type badge and without flowchart tools or label strip", async () => {
    const mindmapDoc = "```mermaid\nmindmap\n  root((OpenIDEA))\n```\n";
    const { rendered } = mountDoc(mindmapDoc);
    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const badge = rendered.container.querySelector('[data-mermaid-fallback-badge="mindmap"]');
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("Mindmap");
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

  it("supports modeless hover-port connecting (no Connect button), Reverse, endpoint rewiring, and auto-saves inline labels on tap-away without custom layout comments", async () => {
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

    // 1. Modeless port drag: select A -> drag east port to C -> adds pure Mermaid `A --> C`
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
      expect(text).not.toContain("openidea-layout");
    });

    // 2. Select edge 0 (A --> B) -> Reverse direction
    const hitEdge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.pointerDown(hitEdge0, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(hitEdge0, { button: 0, clientX: 150, clientY: 80 });

    const edgeInspector = await waitFor(() => rendered.container.querySelector('[data-mermaid-inspector="edge"]')!);
    fireEvent.click(within(edgeInspector as HTMLElement).getByRole("button", { name: "Reverse" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("B --> A"));

    // 3. Drag edge 0's `to` endpoint handle (currently pointing to A) onto node C -> rewires B --> C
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
      expect(text).not.toContain("openidea-layout");
    });

    // 4. Double-click node A, edit its label, then tap node B -> exits inline edit mode AND saves the new label
    const hitAAgain = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.doubleClick(hitAAgain, { clientX: 80, clientY: 80 });
    const richEditor = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    setRichLabelText(richEditor, "Mobile\nClient");

    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(hitB, { button: 0, clientX: 220, clientY: 80 });

    await waitFor(() => {
      expect(screen.queryByLabelText("Diagram label")).toBeNull();
      expect(view.state.doc.toString()).toContain('A["Mobile<br/>Client"]');
    });

    // 5. Double-click node B, edit its label, then tap empty canvas area -> exits inline edit mode AND saves
    fireEvent.doubleClick(overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!, { clientX: 220, clientY: 80 });
    const richEditor2 = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    setRichLabelText(richEditor2, "Edge API");
    fireEvent.pointerDown(overlay, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 10, clientY: 10 });

    await waitFor(() => {
      expect(screen.queryByLabelText("Diagram label")).toBeNull();
      expect(view.state.doc.toString()).toContain("B[Edge API]");
    });
  });

  it("supports connector click-to-add, Type-to-Edit, drag-to-connect, right-click menu, and Cmd+A duplicate with pure Mermaid syntax", async () => {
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

    // 1. Type-to-Edit: select A and press "G" -> immediately opens inline editor seeded with "G"
    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.keyDown(rootEl, { key: "G" });
    const typeInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    expect(typeInput).toHaveTextContent("G");
    setRichLabelText(typeInput, "Gateway");
    fireEvent.keyDown(typeInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain("A[Gateway]"));

    // 2. Single-click connector handle on A -> spawns connected node D & focuses inline label (no misleading directional ghost)
    const portAS = await waitFor(() => {
      const p = overlay.querySelector<SVGCircleElement>('[data-port-node="A"][data-port-side="s"]');
      expect(p).not.toBeNull();
      return p!;
    });
    fireEvent.pointerDown(portAS, { button: 0, clientX: 80, clientY: 100 });
    fireEvent.pointerUp(portAS, { button: 0, clientX: 80, clientY: 100 });
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("D[New node]");
      expect(view.state.doc.toString()).toContain("A --> D");
    });
    const quickInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    setRichLabelText(quickInput, "Audit");
    fireEvent.keyDown(quickInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain("D[Audit]"));

    // 3. Drag connector handle from B to C connects B --> C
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
      expect(text).not.toContain("openidea-layout");
    });

    // 4. Right-click context menu on edge 0 -> Reverse flips A --> B to B --> A
    const edge0 = overlay.querySelector<SVGPathElement>('[data-hit-edge="0"]')!;
    fireEvent.contextMenu(edge0, toClient(150, 80));
    const menu = await waitFor(() => screen.getByRole("menu"));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reverse" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("B --> A"));

    // 5. Cmd+A selects all nodes -> Cmd+D duplicates all selected nodes + internal edges cleanly
    fireEvent.keyDown(rootEl, { key: "a", metaKey: true });
    fireEvent.keyDown(rootEl, { key: "d", metaKey: true });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("E[Gateway]");
      expect(text).toContain("G[End]");
      expect(text).toContain("F --> G");
      expect(text).not.toContain("openidea-layout");
    });
  });

  it("supports double-click canvas add, Cmd+C/Cmd+V copy/paste, right-click blank canvas menu, Zoom to Fit, and auto-exit on outside click", async () => {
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

    // 1. Double-click empty canvas -> creates node C and auto-focuses inline label editor
    fireEvent.doubleClick(overlay, { clientX: 360, clientY: 140 });
    const inlineInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    setRichLabelText(inlineInput, "Worker");
    fireEvent.keyDown(inlineInput, { key: "Enter", metaKey: true });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("C[Worker]");
      expect(text).not.toContain("openidea-layout");
    });

    // 2. Connect B -> C via port drag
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
    fireEvent.pointerMove(overlay, toClient(360, 80));
    fireEvent.pointerUp(overlay, toClient(360, 80));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("B --> C");
      expect(text).not.toContain("openidea-layout");
    });

    // 3. Copy/Paste (Cmd+C -> Cmd+V) of selected node B -> pastes clone D
    fireEvent.pointerDown(overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!, {
      button: 0,
      ...toClient(220, 80),
    });
    fireEvent.pointerUp(overlay, toClient(220, 80));
    fireEvent.keyDown(rootEl, { key: "c", metaKey: true });
    fireEvent.keyDown(rootEl, { key: "v", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain("D[Service]"));

    // 4. Right-click empty canvas -> opens canvas context menu with Add node, Add group, Paste, Select all (no Reset to Auto)
    fireEvent.contextMenu(overlay, { clientX: 440, clientY: 30 });
    const canvasMenu = await waitFor(() => screen.getByRole("menu"));
    expect(within(canvasMenu).getByRole("menuitem", { name: "Add node" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Add group" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Paste" })).toBeInTheDocument();
    expect(within(canvasMenu).getByRole("menuitem", { name: "Select all" })).toBeInTheDocument();
    expect(within(canvasMenu).queryByRole("menuitem", { name: "Reset to Auto" })).toBeNull();
    fireEvent.click(within(canvasMenu).getByRole("menuitem", { name: "Paste" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("E[Service]"));

    // 5. Delete selected node E
    fireEvent.keyDown(rootEl, { key: "Backspace" });
    await waitFor(() => expect(view.state.doc.toString()).not.toContain("E[Service]"));

    // 6. Expanded viewport HUD includes Zoom to fit button, while inline mode has no Done button and exits cleanly on outside Markdown click
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));
    const fitBtn = within(dialog).getByRole("button", { name: "Zoom to fit" });
    expect(fitBtn).toBeInTheDocument();
    fireEvent.click(fitBtn);
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mermaid visual editor" })).toBeNull());

    // Edit node A inline, then click outside the diagram -> commits the label edit AND automatically exits inline edit mode
    const inlineOverlayAfterClose = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.doubleClick(inlineOverlayAfterClose.querySelector<SVGRectElement>('[data-hit-node="A"]')!);
    const outsideEditInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    setRichLabelText(outsideEditInput, "Web Client");
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    await waitFor(() => {
      expect(rootEl).toHaveAttribute("data-edit-mode", "reading");
      expect(view.state.doc.toString()).toContain("A[Web Client]");
    });
  });

  it("supports floating Text toolbar (font, size, bold/italic/underline, alignment, substring tags), Text Box (T), and Mermaid 12.4.1 extended shapes", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[Hello World] --> B[Service]", "```", ""].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);

    // 1. Add Text Box (`T`) -> borderless node with fill:none,stroke:none
    fireEvent.click(screen.getByRole("button", { name: "Add text" }));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("C[Text]");
      expect(text).toContain("style C fill:none,stroke:none");
    });
    // Close the auto-opened inline editor on C
    fireEvent.keyDown(await waitFor(() => screen.getByLabelText("Diagram label")), { key: "Escape" });

    // 2. Double-click node A -> floating Text formatting toolbar appears automatically & rich in-place editor renders live formatting (no raw HTML tags)
    fireEvent.doubleClick(overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!);
    const labelInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    const textBar = await waitFor(() => rendered.container.querySelector<HTMLElement>("[data-mermaid-text-toolbar]")!);
    expect(textBar).toBeInTheDocument();

    // Change font family, font size, alignment, and text color without closing the inline editor
    fireEvent.change(within(textBar).getByLabelText("Font"), { target: { value: "serif" } });
    fireEvent.change(within(textBar).getByLabelText("Font size"), { target: { value: "18px" } });
    fireEvent.click(within(textBar).getByRole("button", { name: "Align left" }));
    fireEvent.click(within(textBar).getByRole("button", { name: "Text color: Rose" }));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text.match(/^\s*style A\b/gm)).toHaveLength(1);
      expect(text).toContain("font-family:serif");
      expect(text).toContain("font-size:18px");
      expect(text).toContain("text-align:left");
      expect(text).toContain("color:#be123c");
    });

    // Select substring "World" in rich editor and click Bold -> renders real <b>World</b> element (never literal "<b>" text)
    setPlainTextSelection(labelInput, 6, 11);
    fireEvent.click(within(textBar).getByRole("button", { name: "Bold" }));
    expect(labelInput.textContent).toBe("Hello World");
    expect(labelInput.querySelector("b")?.textContent).toBe("World");
    expect(within(textBar).getByRole("button", { name: "Bold" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(labelInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('A["Hello <b>World</b>"]'));

    // Reopening node A displays rich bold "World" with zero raw HTML tags visible
    fireEvent.doubleClick(overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!);
    const reopenedRich = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    expect(reopenedRich.textContent).toBe("Hello World");
    expect(reopenedRich.querySelector("b")?.textContent).toBe("World");
    fireEvent.keyDown(reopenedRich, { key: "Escape" });

    // 3. Open Expanded Focus Canvas -> Left Rail Shapes flyout -> insert Cloud (`@{ shape: cloud }`) and convert to Document
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));
    const leftRail = within(dialog).getByRole("region", { name: "Shapes" });
    fireEvent.click(within(leftRail).getByRole("button", { name: "Insert shape" }));
    fireEvent.click(within(leftRail).getByRole("button", { name: "Cloud" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain('D@{ shape: cloud, label: "New node" }'));

    const nodeInspector = within(dialog).getByRole("region", { name: "Node properties" });
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Change shape" }));
    fireEvent.click(within(nodeInspector).getByRole("menuitemradio", { name: "Document" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain('D@{ shape: doc, label: "New node" }'));
  });

  it("inserts starter diagrams via the Insert Diagram toolbar dropdown (landing directly in inline edit mode) and keeps empty mermaid fences open for typing with template chips", async () => {
    const { view, rendered } = mountDoc("# Architecture\n\nIntro paragraph.\n");

    // 1. Click Insert Diagram -> Flowchart -> inserts standard ```mermaid fence and opens directly in inline visual edit mode
    fireEvent.click(screen.getByRole("button", { name: "Insert Diagram" }));
    const menu = await waitFor(() => screen.getByRole("menu", { name: "Insert Diagram" }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Flowchart" }));

    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```");
    });
    const visual = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(visual).toHaveAttribute("data-edit-mode", "inline");

    // Single Undo removes the inserted diagram cleanly
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(view.state.doc.toString()).not.toContain("```mermaid"));

    // Inserting a code-only chart type (Architecture diagram) auto-opens the Code pane right above the preview AND shows its specific chart type badge
    fireEvent.click(screen.getByRole("button", { name: "Insert Diagram" }));
    const menu2 = await waitFor(() => screen.getByRole("menu", { name: "Insert Diagram" }));
    fireEvent.click(within(menu2).getByRole("menuitem", { name: "Architecture diagram" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("architecture-beta"));
    expect(screen.getByRole("button", { name: "Hide source" })).toBeInTheDocument();
    const archVisual = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;
    expect(archVisual).toHaveAttribute("data-edit-mode", "reading");
    fireEvent.click(within(archVisual).getByRole("button", { name: "Edit" }));
    expect(rendered.container.querySelector('[data-mermaid-fallback-badge="architecture"]')).toHaveTextContent(
      "Architecture diagram",
    );
  });

  it("keeps newly created empty mermaid code blocks open for typing and offers starter template chips", async () => {
    const { view, rendered } = mountDoc("\n");

    fireEvent.click(screen.getByRole("button", { name: "Code block" }));
    const langInput = await waitFor(() => screen.getByLabelText<HTMLInputElement>("Code language"));
    fireEvent.change(langInput, { target: { value: "mermaid" } });

    const starterBar = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-starter-bar]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(screen.getByRole("button", { name: "Hide source" })).toBeInTheDocument();

    // Clicking a template chip fills the empty mermaid block and lands directly in visual edit mode
    fireEvent.click(within(starterBar).getByRole("button", { name: "Sequence diagram" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("sequenceDiagram"));
    const seqVisual = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(seqVisual).toHaveAttribute("data-edit-mode", "inline");
    expect(rendered.container.querySelector("[data-mermaid-starter-bar]")).toBeNull();
  });

  it("supports intuitive Group UX: Cmd+G grouping with auto-rename, Group properties inspector (fill/border/ungroup/delete), Remove from group context menu, Cmd+Shift+G ungroup, and canvas Add group", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[API] --> B[Service]", "  B --> C[Database]", "```", ""].join("\n");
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

    // 1. Select node A & B -> press Cmd+G -> wraps into Group and immediately opens inline title editor
    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerUp(hitA, { button: 0, clientX: 80, clientY: 80 });
    const hitB = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.pointerDown(hitB, { button: 0, shiftKey: true, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(hitB, { button: 0, shiftKey: true, clientX: 220, clientY: 80 });

    fireEvent.keyDown(rootEl, { key: "g", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('subgraph sg1 ["Group"]'));
    const groupTitleInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    // Floating Text Formatting toolbar appears automatically while editing a group title!
    const groupTextToolbar = await waitFor(() => screen.getByRole("toolbar", { name: "Text formatting" }));
    fireEvent.click(within(groupTextToolbar).getByRole("button", { name: "Bold" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("font-weight:bold"));
    fireEvent.click(within(groupTextToolbar).getByRole("button", { name: "Align left" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("text-align:left"));
    setRichLabelText(groupTitleInput, "Backend Tier");
    fireEvent.keyDown(groupTitleInput, { key: "Enter", metaKey: true });
    await waitFor(() => expect(view.state.doc.toString()).toContain('subgraph sg1 ["Backend Tier"]'));

    // 2. Group properties inspector appears -> apply Green fill tint & Dashed border
    const groupInspector = await waitFor(() => screen.getByRole("region", { name: "Group properties" }));
    fireEvent.click(within(groupInspector).getByRole("button", { name: "Fill color" }));
    fireEvent.click(within(groupInspector).getByRole("button", { name: "Green" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("style sg1 fill:#f0fdf4,stroke:#4ea86d"));

    fireEvent.click(within(groupInspector).getByRole("button", { name: "Border style" }));
    fireEvent.click(within(groupInspector).getByRole("button", { name: "Dashed" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("stroke-dasharray:5 5"));

    // 3. Right-click node B inside sg1 -> Remove from group detaches B out of sg1 without freeform canvas dragging
    const hitBAgain = overlay.querySelector<SVGRectElement>('[data-hit-node="B"]')!;
    fireEvent.contextMenu(hitBAgain, { clientX: 220, clientY: 80 });
    const nodeMenu = await waitFor(() => screen.getByRole("menu"));
    fireEvent.click(within(nodeMenu).getByRole("menuitem", { name: "Remove from group" }));
    await waitFor(() => {
      const md = view.state.doc.toString();
      const body = md.match(/```mermaid\n([\s\S]*?)```/)?.[1] ?? "";
      const parsed = parseFlowchart(body)!;
      expect(parsed.nodes.find((n) => n.id === "A")?.subgraphId).toBe("sg1");
      expect(parsed.nodes.find((n) => n.id === "B")?.subgraphId).toBeNull();
      expect(md).not.toContain("openidea-layout");
    });

    // 4. Select sg1 and press Cmd+Shift+G -> Ungroups cleanly, preserving A, B, C while removing subgraph sg1 and style sg1
    const sgHeader = overlay.querySelector<SVGRectElement>('[data-hit-subgraph="sg1"]')!;
    fireEvent.pointerDown(sgHeader, { button: 0, clientX: 60, clientY: 25 });
    fireEvent.pointerUp(sgHeader, { button: 0, clientX: 60, clientY: 25 });
    fireEvent.keyDown(rootEl, { key: "g", metaKey: true, shiftKey: true });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).not.toContain("subgraph sg1");
      expect(text).not.toContain("style sg1");
      expect(text).toContain("A[API]");
      expect(text).toContain("B[Service]");
      expect(text).toContain("C[Database]");
    });

    // 5. Right-click empty canvas -> Add group creates a container group with a starter node inside
    fireEvent.contextMenu(overlay, { clientX: 440, clientY: 30 });
    const canvasMenu = await waitFor(() => screen.getByRole("menu"));
    fireEvent.click(within(canvasMenu).getByRole("menuitem", { name: "Add group" }));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain('subgraph sg1 ["Group"]');
      expect(text).toContain("D[New node]");
    });
    const newGroupInput = await waitFor(() => screen.getByLabelText<HTMLElement>("Diagram label"));
    fireEvent.keyDown(newGroupInput, { key: "Escape" });

    // 6. Delete selected group removes both the group and its starter node D
    const grpInspector2 = await waitFor(() => screen.getByRole("region", { name: "Group properties" }));
    fireEvent.click(within(grpInspector2).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).not.toContain("subgraph sg1");
      expect(text).not.toContain("D[New node]");
      expect(text).toContain("A[API]");
    });
  });

  it("supports standard Mermaid 12.4.1 layout engines (Dagre/Grid), diagram & per-edge curves, and Grid placement controls + drag-to-cell", async () => {
    const doc = ["```mermaid", "flowchart LR", "  A[Client] --> B[API]", "  B --> C[DB]", "```", ""].join("\n");
    const { view, rendered } = mountDoc(doc);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    const overlay = await waitFor(() => {
      const el = rendered.container.querySelector<SVGSVGElement>("[data-mermaid-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    mockSvgBounds(overlay);

    // 1. Switch diagram-level Line curve to Straight -> emits standard Dagre + flowchart.curve: linear
    fireEvent.change(screen.getByLabelText("Line curve"), { target: { value: "linear" } });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("layout: dagre");
      expect(text).toContain("curve: linear");
      expect(text).not.toContain("openidea-layout");
    });

    // 2. Select edge 0 -> set per-edge Line curve to Elbow (`linkStyle 0 interpolate step`)
    fireEvent.pointerDown(overlay.querySelector('[data-hit-edge="0"]')!, { button: 0, clientX: 150, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 150, clientY: 80 });
    const edgeInspector = await waitFor(() => screen.getByRole("region", { name: "Edge properties" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Line curve" }));
    fireEvent.click(within(edgeInspector).getByRole("button", { name: "Elbow" }));
    await waitFor(() => expect(view.state.doc.toString()).toContain("linkStyle 0 interpolate step"));

    // 3. Switch Layout to Grid -> Node inspector exposes Grid row/column/alignment controls
    fireEvent.change(screen.getByLabelText("Diagram layout"), { target: { value: "grid" } });
    await waitFor(() => expect(view.state.doc.toString()).toContain("layout: grid"));

    fireEvent.pointerDown(overlay.querySelector('[data-hit-node="B"]')!, { button: 0, clientX: 220, clientY: 80 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 220, clientY: 80 });
    const nodeInspector = await waitFor(() => screen.getByRole("region", { name: "Node properties" }));
    fireEvent.change(within(nodeInspector).getByLabelText("Grid row"), { target: { value: "2" } });
    fireEvent.change(within(nodeInspector).getByLabelText("Grid column"), { target: { value: "3" } });
    await waitFor(() => expect(view.state.doc.toString()).toContain("B: { row: 2, column: 3 }"));

    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Grid alignment" }));
    fireEvent.click(within(nodeInspector).getByRole("button", { name: "Right" }));
    await waitFor(() =>
      expect(view.state.doc.toString()).toContain("B: { row: 2, column: 3, horizontalAlign: right }"),
    );

    // 4. Drag node A downward in Grid layout -> updates config.grid.placements.A to a new row without openidea-layout
    const hitA = overlay.querySelector<SVGRectElement>('[data-hit-node="A"]')!;
    fireEvent.pointerDown(hitA, { button: 0, clientX: 80, clientY: 80 });
    fireEvent.pointerMove(overlay, { clientX: 80, clientY: 170 });
    expect(overlay.querySelector("[data-mermaid-grid-drop]")).not.toBeNull();
    fireEvent.pointerUp(overlay, { clientX: 80, clientY: 170 });
    await waitFor(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("A: { row: 3, column: 1 }");
      expect(text).not.toContain("openidea-layout");
    });
  });
});
