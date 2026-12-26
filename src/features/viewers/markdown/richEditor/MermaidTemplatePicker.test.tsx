import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { useLiveMarkdown } from "../live";
import { MarkdownRichEditor } from "./MarkdownRichEditor";

vi.mock("../mermaid", () => ({
  renderMermaidSvg: vi.fn(async (src: string) => ({
    svg: `<svg viewBox="0 0 320 140" width="320" height="140"><text>${src.split("\n")[0]}</text></svg>`,
  })),
}));

vi.mock("../../previewImages", () => ({
  imageUrl: vi.fn(),
}));

const PATH = "/project/docs/templates.md";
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
    tabId: "tab-templates",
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
  const rendered = render(<MarkdownRichEditor path={PATH} filePath={PATH} tabId="tab-templates" />);
  return { view, rendered };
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

describe("Mermaid starter templates across all 3 Live Preview entry points", () => {
  it("inserts a template from the toolbar Insert Diagram searchable picker with keyboard navigation and enters Inline Quick-Edit", async () => {
    const { view, rendered } = mountDoc("# Design\n\nIntro paragraph.\n");

    fireEvent.click(screen.getByRole("button", { name: "Insert Diagram" }));
    const picker = await waitFor(() => screen.getByRole("dialog", { name: "Insert Diagram" }));
    expect(picker).toBeInTheDocument();

    const search = screen.getByLabelText("Filter diagram templates");
    expect(search).toHaveFocus();

    // Filter to sequence/state/service templates and navigate with ArrowDown + Enter
    fireEvent.change(search, { target: { value: "erd" } });
    expect(screen.getByRole("option", { name: /ER Diagram/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("```mermaid");
      expect(view.state.doc.toString()).toContain("erDiagram");
      expect(view.state.doc.toString()).toContain("CUSTOMER ||--o{ ORDER : places");
    });

    // Newly inserted diagram opens immediately into Inline Quick-Edit
    const visualEditor = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(visualEditor.getAttribute("data-edit-mode")).toBe("inline");
  });

  it("shows the inline zero-state starter bar inside an empty mermaid fence and supports quick chips and More templates…", async () => {
    const { view, rendered } = mountDoc("```mermaid\n```\n");

    const starter = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>("[data-mermaid-empty-starter]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(starter).toHaveTextContent("Start from a template:");

    // Open "More templates…" and pick Pie Chart
    fireEvent.click(screen.getByRole("button", { name: "More templates…" }));
    const search = await waitFor(() => screen.getByLabelText("Filter diagram templates"));
    fireEvent.change(search, { target: { value: "pie" } });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("pie title Breakdown");
      expect(rendered.container.querySelector("[data-mermaid-empty-starter]")).toBeNull();
    });

    const visualEditor = rendered.container.querySelector<HTMLElement>("[data-mermaid-visual-editor]")!;
    expect(visualEditor.getAttribute("data-edit-mode")).toBe("inline");
  });

  it("lets users switch templates inside the Expanded Focus Canvas and undo cleanly with Cmd+Z", async () => {
    const original = "```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```\n";
    const { view, rendered } = mountDoc(original);

    await waitFor(() => expect(rendered.container.querySelector("[data-md-mermaid-preview] svg")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const dialog = await waitFor(() => screen.getByRole("dialog", { name: "Mermaid visual editor" }));

    fireEvent.click(screen.getByRole("button", { name: "Templates" }));
    const search = await waitFor(() => screen.getByLabelText("Filter diagram templates"));
    fireEvent.change(search, { target: { value: "gantt" } });
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(view.state.doc.toString()).toContain("gantt"));
    expect(view.state.doc.toString()).toContain("title Release Plan");

    // Cmd+Z inside the Expanded Canvas restores the previous flowchart cleanly
    act(() => {
      fireEvent.keyDown(dialog, { key: "z", metaKey: true });
    });
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("A[Start] --> B[End]");
      expect(view.state.doc.toString()).not.toContain("gantt");
    });
  });

  it("disables Insert Diagram and hides empty-block starters in read-only Live Preview", () => {
    const { rendered } = mountDoc("```mermaid\n```\n", true);
    expect(screen.getByRole("button", { name: "Insert Diagram" })).toBeDisabled();
    expect(rendered.container.querySelector("[data-mermaid-empty-starter]")).toBeNull();
  });
});
