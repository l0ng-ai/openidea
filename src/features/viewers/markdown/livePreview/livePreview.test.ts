import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import {
  activeTableCellField,
  markdownLivePreview,
  markdownLivePreviewField,
  setActiveTableCell,
  setMarkdownLivePreview,
} from "./index";

vi.mock("../mermaid", () => ({
  renderMermaidSvg: vi.fn(async (src: string) => ({
    svg: `<svg data-test-mermaid="1"><text>${src.trim()}</text></svg>`,
  })),
}));

const views: EditorView[] = [];

function createLiveView(
  doc: string,
  options: {
    enabled?: boolean;
    selection?: number;
    readOnly?: boolean;
    onOpenLink?: (href: string) => void;
  } = {},
): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  const state = EditorState.create({
    doc,
    selection: { anchor: options.selection ?? doc.length },
    extensions: [
      history(),
      markdown({ base: markdownLanguage }),
      markdownLivePreview({
        filePath: "/project/docs/guide.md",
        enabled: options.enabled ?? true,
        readOnly: options.readOnly,
        onOpenLink: options.onOpenLink,
      }),
    ],
  });
  ensureSyntaxTree(state, doc.length, 5000);
  const view = new EditorView({ state, parent: host });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) {
    const view = views.pop()!;
    const parent = view.dom.parentElement;
    view.destroy();
    parent?.remove();
  }
  vi.clearAllMocks();
});

describe("Markdown Live Preview — Phase 1 (inline & block decorations)", () => {
  it("toggles live preview class and decorations cleanly via setMarkdownLivePreview", () => {
    const doc = "# Title\n\nSome **bold** text.\n\nEnd";
    const view = createLiveView(doc, { enabled: false, selection: doc.length });
    expect(view.dom.classList.contains("cm-md-live")).toBe(false);
    expect(view.dom.querySelector(".cm-md-heading")).toBeNull();

    view.dispatch({ effects: setMarkdownLivePreview.of(true) });
    expect(view.state.field(markdownLivePreviewField)).toBe(true);
    expect(view.dom.classList.contains("cm-md-live")).toBe(true);
    expect(view.dom.querySelector(".cm-md-h1")).not.toBeNull();
    expect(view.dom.querySelector(".cm-md-strong")?.textContent).toBe("bold");

    view.dispatch({ effects: setMarkdownLivePreview.of(false) });
    expect(view.dom.classList.contains("cm-md-live")).toBe(false);
    expect(view.dom.querySelector(".cm-md-heading")).toBeNull();
  });

  it("hides heading, bold, italic, strike, and code delimiters when unfocused and reveals them on caret entry", () => {
    const doc = "# Heading\n\n**bold** *em* ~~del~~ `code`\n\nTail";
    const view = createLiveView(doc, { selection: doc.length });

    const headingLine = view.dom.querySelector<HTMLElement>(".cm-md-h1");
    expect(headingLine?.textContent).toBe("Heading");
    expect(view.dom.querySelector(".cm-md-strong")?.textContent).toBe("bold");
    expect(view.dom.querySelector(".cm-md-em")?.textContent).toBe("em");
    expect(view.dom.querySelector(".cm-md-strike")?.textContent).toBe("del");
    expect(view.dom.querySelector(".cm-md-code")?.textContent).toBe("code");

    // Moving caret onto the heading reveals `#` while preserving heading typography.
    view.dispatch({ selection: { anchor: 3 } });
    expect(view.dom.querySelector(".cm-md-h1")?.textContent).toBe("# Heading");
    expect(view.dom.querySelector(".cm-md-syntax")?.textContent).toBe("#");

    // Moving caret inside `**bold**` reveals `**` around bold while keeping `*em*` hidden.
    const boldPos = doc.indexOf("bold") + 1;
    view.dispatch({ selection: { anchor: boldPos } });
    const syntaxTokens = [...view.dom.querySelectorAll(".cm-md-syntax")].map((el) => el.textContent);
    expect(syntaxTokens).toContain("**");
    expect(syntaxTokens).not.toContain("*");
  });

  it("renders links with data-md-href, opens on Mod+Click, and reveals raw link syntax when focused", () => {
    const onOpenLink = vi.fn();
    const doc = "Read [OpenIDEA](https://example.com) now.\n\nEnd";
    const view = createLiveView(doc, { selection: doc.length, onOpenLink });

    const link = view.dom.querySelector<HTMLElement>(".cm-md-link");
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe("OpenIDEA");
    expect(link?.getAttribute("data-md-href")).toBe("https://example.com");

    link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
    expect(onOpenLink).toHaveBeenCalledWith("https://example.com");

    view.dispatch({ selection: { anchor: doc.indexOf("OpenIDEA") + 2 } });
    expect(view.dom.textContent).toContain("https://example.com");
  });

  it("decorates headings and inline syntax even when tables, math, and Mermaid exist in the same document", () => {
    const doc = [
      "# Mixed Document",
      "",
      "Some **bold** and [link](https://example.com).",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "$$",
      "x + y",
      "$$",
      "",
      "End",
    ].join("\n");
    const view = createLiveView(doc, { selection: doc.length });
    expect(view.dom.querySelector(".cm-md-h1")?.textContent).toBe("Mixed Document");
    expect(view.dom.querySelector(".cm-md-strong")?.textContent).toBe("bold");
    expect(view.dom.querySelector("table.cm-md-table")).not.toBeNull();
    expect(view.dom.querySelector(".cm-md-math-block .katex")).not.toBeNull();
  });

  it("styles blockquotes, bullet lists, and fenced code blocks with collapsed fence header", () => {
    const doc = ["> Quoted line", "", "- Item one", "", "```ts", "const n = 1;", "```", "", "End"].join("\n");
    const view = createLiveView(doc, { selection: doc.length });

    expect(view.dom.querySelector(".cm-md-blockquote")?.textContent).toBe("Quoted line");
    expect(view.dom.querySelector(".cm-md-bullet")?.textContent).toBe("\u2022");
    expect(view.dom.querySelector(".cm-md-fence-badge")?.textContent).toBe("ts");

    // Moving caret into fenced code reveals raw ```ts fence.
    view.dispatch({ selection: { anchor: doc.indexOf("const n") } });
    expect(view.dom.querySelector(".cm-md-fence-badge")).toBeNull();
    expect(view.dom.querySelector(".cm-md-codeblock-start")?.textContent).toContain("```ts");
  });
});

describe("Markdown Live Preview — Phase 2 (rich WidgetType replacements)", () => {
  it("renders interactive task checkboxes and toggles [ ] <-> [x] via CM6 transactions", () => {
    const doc = "- [ ] Buy milk\n- [x] Ship PR\n\nEnd";
    const view = createLiveView(doc, { selection: doc.length });

    const checkboxes = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(false);
    expect(checkboxes[1]!.checked).toBe(true);

    checkboxes[0]!.click();
    expect(view.state.doc.toString()).toBe("- [x] Buy milk\n- [x] Ship PR\n\nEnd");

    const updated = view.dom.querySelectorAll<HTMLInputElement>("input.cm-md-task-checkbox");
    expect(updated[0]!.checked).toBe(true);

    // Undo reverts cleanly.
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("renders horizontal rules, data-URL images, and CSP-safe remote image fallbacks", () => {
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const doc = `---\n\n![dot](${pixel})\n\n![ext](https://example.com/a.png)\n\nEnd`;
    const view = createLiveView(doc, { selection: doc.length });

    expect(view.dom.querySelector(".cm-md-hr")).not.toBeNull();
    const img = view.dom.querySelector<HTMLImageElement>("img.cm-md-image");
    expect(img).not.toBeNull();
    expect(img?.alt).toBe("dot");
    expect(img?.getAttribute("src")).toBe(pixel);

    const fallback = view.dom.querySelector<HTMLElement>(".cm-md-image-fallback");
    expect(fallback?.textContent).toContain("Remote images are not loaded");
  });

  it("renders inline and display KaTeX math and shows live preview below focused display math", () => {
    const doc = "Inline $x^2 + 1$ text.\n\n$$\nE = mc^2\n$$\n\nEnd";
    const view = createLiveView(doc, { selection: doc.length });

    expect(view.dom.querySelector(".cm-md-math-inline .katex")).not.toBeNull();
    expect(view.dom.querySelector(".cm-md-math-block .katex")).not.toBeNull();
    expect(view.dom.querySelector(".cm-md-math-preview")).toBeNull();

    // Moving caret inside the display math block reveals source + live preview below.
    view.dispatch({ selection: { anchor: doc.indexOf("E = mc^2") } });
    expect(view.dom.querySelector(".cm-md-math-preview .katex")).not.toBeNull();
    expect(view.dom.textContent).toContain("E = mc^2");
  });

  it("handles multiline images/links and unterminated backslash math lines safely without errors or stalls", () => {
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const pathological = `$$${"\\".repeat(60)}`;
    const doc = `![line1\nline2](${pixel})\n\n[label](https://example.com\n "title")\n\n${pathological}\n\nEnd`;
    const started = performance.now();
    const view = createLiveView(doc, { selection: doc.length });
    expect(performance.now() - started).toBeLessThan(500);
    // Multiline link keeps its opening bracket visible when its suffix spans a line break.
    expect(view.dom.textContent).toContain("[label](https://example.com");
    expect(view.dom.textContent).toContain("line1");
  });

  it("renders Mermaid diagrams when unfocused and shows a live preview below when editing", async () => {
    const doc = "```mermaid\ngraph TD\n  A --> B\n```\n\nEnd";
    const view = createLiveView(doc, { selection: doc.length });

    await vi.waitFor(() => {
      expect(view.dom.querySelector('[data-test-mermaid="1"]')).not.toBeNull();
    });
    expect(view.dom.querySelector('[data-md-mermaid="replaced"]')).not.toBeNull();

    // Focus inside mermaid block reveals raw code + preview block underneath.
    view.dispatch({ selection: { anchor: doc.indexOf("A --> B") } });
    await vi.waitFor(() => {
      expect(view.dom.querySelector('[data-md-mermaid="preview"] [data-test-mermaid="1"]')).not.toBeNull();
    });
    expect(view.dom.textContent).toContain("A --> B");
  });
});

describe("Markdown Live Preview — Phase 3 (interactive in-place GFM tables)", () => {
  const TABLE_DOC = [
    "Intro",
    "",
    "| System | Support |",
    "| :--- | ---: |",
    "| **OpenIDEA** | `CM6` |",
    "| Winc | Rust |",
    "",
    "Outro",
  ].join("\n");

  it("renders GFM tables in place with rich inline cells and hidden toolbar until a cell is clicked", () => {
    const view = createLiveView(TABLE_DOC, { selection: TABLE_DOC.length });

    const table = view.dom.querySelector<HTMLTableElement>("table.cm-md-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("thead th")).toHaveLength(2);
    expect(table?.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(table?.querySelector("tbody strong")?.textContent).toBe("OpenIDEA");
    expect(table?.querySelector("tbody code")?.textContent).toBe("CM6");

    const toolbar = view.dom.querySelector<HTMLElement>(".cm-md-table-toolbar");
    expect(toolbar?.hidden).toBe(true);
  });

  it("edits a single cell in place losslessly, preserves sibling cells, and supports undo", () => {
    const view = createLiveView(TABLE_DOC, { selection: TABLE_DOC.length });

    const cell = view.dom.querySelector<HTMLElement>('td[data-row="2"][data-col="0"]');
    cell!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));

    const toolbar = view.dom.querySelector<HTMLElement>(".cm-md-table-toolbar");
    expect(toolbar?.hidden).toBe(false);
    expect(toolbar?.querySelector('button[aria-label="Align left"]')?.getAttribute("aria-pressed")).toBe("true");

    const input = view.dom.querySelector<HTMLTextAreaElement>("textarea.cm-md-table-input");
    expect(input).not.toBeNull();
    expect(input?.value).toBe("Winc");

    input!.value = "Winc Editor";
    input!.dispatchEvent(new Event("input", { bubbles: true }));

    expect(view.state.doc.toString()).toContain("| Winc Editor | Rust |");
    expect(view.state.doc.toString()).toContain("| **OpenIDEA** | `CM6` |");

    undo(view);
    expect(view.state.doc.toString()).toBe(TABLE_DOC);
  });

  it("navigates cells with Tab/Shift+Tab/Enter and appends a row on Tab at the final cell", () => {
    const view = createLiveView(TABLE_DOC, { selection: TABLE_DOC.length });
    const tableFrom = TABLE_DOC.indexOf("| System");

    view.dispatch({ effects: setActiveTableCell.of({ tableFrom, row: 2, col: 0 }) });
    let input = view.dom.querySelector<HTMLTextAreaElement>("textarea.cm-md-table-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(view.state.field(activeTableCellField)).toEqual({ tableFrom, row: 2, col: 1 });

    // Tab at last cell appends a new empty row and focuses (3, 0).
    input = view.dom.querySelector<HTMLTextAreaElement>("textarea.cm-md-table-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(view.state.field(activeTableCellField)).toEqual({ tableFrom, row: 3, col: 0 });
    expect(view.dom.querySelectorAll("table.cm-md-table tbody tr")).toHaveLength(3);

    // Shift+Tab steps back to (2, 1).
    input = view.dom.querySelector<HTMLTextAreaElement>("textarea.cm-md-table-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(view.state.field(activeTableCellField)).toEqual({ tableFrom, row: 2, col: 1 });
  });

  it("executes floating table toolbar mutations (align, insert/delete row/col, raw source toggle, delete table)", () => {
    const view = createLiveView(TABLE_DOC, { selection: TABLE_DOC.length });
    const tableFrom = TABLE_DOC.indexOf("| System");

    // Activate header cell (0, 0): Delete Row should be disabled.
    view.dispatch({ effects: setActiveTableCell.of({ tableFrom, row: 0, col: 0 }) });
    const clickTool = (label: string) => {
      const btn = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-table-tool-btn")].find(
        (b) => b.textContent === label || b.getAttribute("aria-label") === label,
      );
      expect(btn, label).toBeDefined();
      btn!.click();
    };
    const deleteRowBtn = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-md-table-tool-btn")].find(
      (b) => b.textContent === "Delete Row",
    )!;
    expect(deleteRowBtn.disabled).toBe(true);

    // Align center on column 0.
    clickTool("Align center");
    expect(view.state.doc.toString()).toContain("| :---: | ---: |");

    // Insert Row & Insert Column.
    clickTool("Insert Row");
    expect(view.dom.querySelectorAll("table.cm-md-table tbody tr")).toHaveLength(3);

    clickTool("Insert Column");
    expect(view.dom.querySelectorAll("table.cm-md-table thead th")).toHaveLength(3);

    // Delete newly inserted row (active row is now 1) & newly inserted column.
    clickTool("Delete Row");
    expect(view.dom.querySelectorAll("table.cm-md-table tbody tr")).toHaveLength(2);

    clickTool("Delete Column");
    expect(view.dom.querySelectorAll("table.cm-md-table thead th")).toHaveLength(2);

    // Toggle to raw source view and back.
    clickTool("Edit table source");
    expect(view.dom.querySelector("table.cm-md-table")).toBeNull();
    const doneBtn = view.dom.querySelector<HTMLButtonElement>(".cm-md-table-raw-bar button");
    expect(doneBtn?.textContent).toBe("Done editing source");
    doneBtn!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.dom.querySelector("table.cm-md-table")).not.toBeNull();

    // Delete Table removes it completely.
    view.dispatch({ effects: setActiveTableCell.of({ tableFrom, row: 1, col: 0 }) });
    clickTool("Delete Table");
    expect(view.state.doc.toString()).not.toContain("| System");
    expect(view.dom.querySelector("table.cm-md-table")).toBeNull();
  });
});
