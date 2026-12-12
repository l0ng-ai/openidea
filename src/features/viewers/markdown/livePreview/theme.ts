/**
 * CodeMirror 6 theme for Markdown Live Preview.
 * Uses only OpenIDEA design tokens (`src/styles/tokens.css`) so Islands Light,
 * Islands Dark, High Contrast, and plugin themes all render cohesively.
 */
import { EditorView } from "@codemirror/view";

export const livePreviewTheme = EditorView.baseTheme({
  "&.cm-md-live .cm-content": {
    fontFamily: "var(--font-ui)",
    lineHeight: "1.65",
    padding: "16px 24px 40vh",
  },
  "&.cm-md-live .cm-line": {
    paddingLeft: "4px",
    paddingRight: "4px",
  },

  /* Revealed raw Markdown syntax tokens when caret overlaps an element */
  "&.cm-md-live .cm-md-syntax": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    color: "var(--fg-muted)",
    opacity: "0.85",
  },

  /* Headings */
  "&.cm-md-live .cm-md-heading": {
    fontWeight: "600",
    color: "var(--fg-editor, var(--fg-strong))",
    lineHeight: "1.3",
  },
  "&.cm-md-live .cm-md-h1": {
    fontSize: "1.85em",
    paddingTop: "0.35em",
    paddingBottom: "0.25em",
    borderBottom: "1px solid var(--border-strong)",
  },
  "&.cm-md-live .cm-md-h2": {
    fontSize: "1.48em",
    paddingTop: "0.3em",
    paddingBottom: "0.2em",
    borderBottom: "1px solid var(--border-strong)",
  },
  "&.cm-md-live .cm-md-h3": {
    fontSize: "1.24em",
    paddingTop: "0.2em",
  },
  "&.cm-md-live .cm-md-h4": {
    fontSize: "1.1em",
    paddingTop: "0.15em",
  },
  "&.cm-md-live .cm-md-h5": {
    fontSize: "1em",
  },
  "&.cm-md-live .cm-md-h6": {
    fontSize: "0.94em",
    color: "var(--fg-secondary)",
  },
  "&.cm-md-live .cm-md-setext-underline": {
    height: "2px",
    lineHeight: "2px",
    overflow: "hidden",
    opacity: "0",
  },

  /* Inline marks */
  "&.cm-md-live .cm-md-strong": {
    fontWeight: "650",
  },
  "&.cm-md-live .cm-md-em": {
    fontStyle: "italic",
  },
  "&.cm-md-live .cm-md-strike": {
    textDecoration: "line-through",
    color: "var(--fg-secondary)",
  },
  "&.cm-md-live .cm-md-code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    padding: "0.08em 0.35em",
    borderRadius: "var(--radius-small)",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
  },
  "&.cm-md-live .cm-md-link": {
    color: "var(--link)",
    textDecoration: "underline",
    textDecorationColor: "color-mix(in srgb, var(--link) 50%, transparent)",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  "&.cm-md-live .cm-md-link:hover": {
    color: "var(--link-hover)",
    textDecorationColor: "var(--link-hover)",
  },

  /* Blockquotes */
  "&.cm-md-live .cm-md-blockquote": {
    borderLeft: "3px solid var(--border-strong)",
    paddingLeft: "14px",
    color: "var(--fg-secondary)",
  },

  /* Lists & task lists */
  "&.cm-md-live .cm-md-bullet": {
    display: "inline-block",
    width: "1.1em",
    textAlign: "center",
    color: "var(--fg-muted)",
    fontWeight: "700",
    userSelect: "none",
  },
  "&.cm-md-live .cm-md-list-number": {
    fontFamily: "var(--font-ui)",
    color: "var(--fg-secondary)",
    fontVariantNumeric: "tabular-nums",
  },
  "&.cm-md-live .cm-md-task-checkbox": {
    appearance: "auto",
    accentColor: "var(--accent)",
    width: "14px",
    height: "14px",
    margin: "0 6px 0 0",
    verticalAlign: "-2px",
    cursor: "pointer",
  },
  "&.cm-md-live .cm-md-task-done": {
    color: "var(--fg-secondary)",
    textDecoration: "line-through",
  },

  /* Horizontal rule */
  "&.cm-md-live .cm-md-hr": {
    display: "inline-block",
    width: "100%",
    height: "1px",
    verticalAlign: "middle",
    backgroundColor: "var(--border-strong)",
    margin: "0.75em 0",
  },

  /* Fenced code blocks */
  "&.cm-md-live .cm-md-codeblock-line": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.92em",
    lineHeight: "1.5",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
    paddingLeft: "12px",
    paddingRight: "12px",
  },
  "&.cm-md-live .cm-md-codeblock-start": {
    borderTopLeftRadius: "var(--radius-control)",
    borderTopRightRadius: "var(--radius-control)",
    paddingTop: "6px",
  },
  "&.cm-md-live .cm-md-codeblock-end": {
    borderBottomLeftRadius: "var(--radius-control)",
    borderBottomRightRadius: "var(--radius-control)",
    paddingBottom: "6px",
  },
  "&.cm-md-live .cm-md-fence-badge": {
    display: "inline-block",
    fontFamily: "var(--font-mono)",
    fontSize: "11px",
    lineHeight: "1.4",
    color: "var(--fg-muted)",
    textTransform: "lowercase",
    userSelect: "none",
  },
  "&.cm-md-live .cm-md-fence-collapsed": {
    lineHeight: "0.5",
    minHeight: "6px",
  },

  /* Inline & block images */
  "&.cm-md-live .cm-md-image-wrap": {
    display: "inline-flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "var(--space-1)",
    maxWidth: "100%",
    margin: "4px 0",
    verticalAlign: "middle",
    cursor: "pointer",
  },
  "&.cm-md-live .cm-md-image-wrap-below": {
    display: "flex",
    marginTop: "6px",
    marginBottom: "6px",
  },
  "&.cm-md-live .cm-md-image": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "480px",
    height: "auto",
    borderRadius: "var(--radius-control)",
    border: "1px solid var(--border)",
  },
  "&.cm-md-live .cm-md-image-fallback": {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--space-1-5)",
    padding: "4px 8px",
    borderRadius: "var(--radius-small)",
    border: "1px dashed var(--border-strong)",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
    color: "var(--fg-secondary)",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
  },

  /* Inline & display math */
  "&.cm-md-live .cm-md-math-inline": {
    display: "inline-block",
    padding: "0 2px",
    borderRadius: "var(--radius-small)",
    cursor: "pointer",
    verticalAlign: "baseline",
  },
  "&.cm-md-live .cm-md-math-inline:hover": {
    backgroundColor: "var(--bg-hover)",
  },
  "&.cm-md-live .cm-md-math-block": {
    display: "block",
    margin: "8px 0",
    padding: "10px 14px",
    borderRadius: "var(--radius-control)",
    textAlign: "center",
    overflowX: "auto",
    cursor: "pointer",
  },
  "&.cm-md-live .cm-md-math-block:hover": {
    backgroundColor: "var(--bg-hover)",
  },
  "&.cm-md-live .cm-md-math-preview": {
    marginTop: "4px",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
  },

  /* Mermaid diagram blocks */
  "&.cm-md-live .cm-md-mermaid-block": {
    position: "relative",
    margin: "8px 0",
    padding: "12px 14px",
    borderRadius: "var(--radius-control)",
    border: "1px solid var(--border)",
    backgroundColor: "var(--bg-editor, var(--bg-app))",
    overflowX: "auto",
    textAlign: "center",
  },
  "&.cm-md-live .cm-md-mermaid-preview": {
    marginTop: "4px",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
  },
  "&.cm-md-live .cm-md-mermaid-output": {
    display: "flex",
    justifyContent: "center",
    overflowX: "auto",
  },
  "&.cm-md-live .cm-md-mermaid-output svg": {
    maxWidth: "100%",
    height: "auto",
  },
  "&.cm-md-live .cm-md-mermaid-status": {
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    color: "var(--fg-muted)",
    padding: "8px 0",
  },
  "&.cm-md-live .cm-md-mermaid-error": {
    textAlign: "left",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-code, 12px)",
    color: "var(--danger)",
    borderLeft: "3px solid var(--danger)",
    padding: "6px 10px",
    borderRadius: "var(--radius-small)",
    backgroundColor: "var(--bg-elev)",
    whiteSpace: "pre-wrap",
  },
  "&.cm-md-live .cm-md-block-edit-btn": {
    position: "absolute",
    top: "6px",
    right: "6px",
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--space-1)",
    height: "24px",
    padding: "0 8px",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-toolbar-button, 6px)",
    backgroundColor: "var(--bg-popup)",
    color: "var(--fg-secondary)",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity 120ms ease",
  },
  "&.cm-md-live .cm-md-mermaid-block:hover .cm-md-block-edit-btn, &.cm-md-live .cm-md-block-edit-btn:focus-visible": {
    opacity: "1",
  },
  "&.cm-md-live .cm-md-block-edit-btn:hover": {
    backgroundColor: "var(--bg-toolbar-hover)",
    color: "var(--fg-strong)",
  },

  /* Phase 3: Interactive GFM table widget + floating toolbar */
  "&.cm-md-live .cm-md-table-widget": {
    position: "relative",
    margin: "10px 0",
    paddingTop: "4px",
    fontFamily: "var(--font-ui)",
  },
  "&.cm-md-live .cm-md-table-toolbar": {
    display: "inline-flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "var(--space-0-5)",
    marginBottom: "6px",
    padding: "3px 4px",
    borderRadius: "var(--radius-popup, 8px)",
    border: "1px solid var(--border-popup)",
    backgroundColor: "var(--bg-popup)",
    boxShadow: "var(--shadow-popup, 0 4px 12px color-mix(in srgb, var(--fg-strong) 12%, transparent))",
  },
  "&.cm-md-live .cm-md-table-toolbar[hidden]": {
    display: "none",
  },
  "&.cm-md-live .cm-md-table-tool-sep": {
    width: "1px",
    height: "14px",
    margin: "0 3px",
    backgroundColor: "var(--border-strong)",
  },
  "&.cm-md-live .cm-md-table-tool-btn": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "24px",
    minWidth: "24px",
    padding: "0 7px",
    border: "none",
    borderRadius: "var(--radius-toolbar-button, 6px)",
    backgroundColor: "transparent",
    color: "var(--fg-secondary)",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
    lineHeight: "1",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  "&.cm-md-live .cm-md-table-tool-btn-icon": {
    padding: "0",
    width: "24px",
  },
  "&.cm-md-live .cm-md-table-tool-btn:hover:not(:disabled)": {
    backgroundColor: "var(--bg-toolbar-hover)",
    color: "var(--fg-strong)",
  },
  "&.cm-md-live .cm-md-table-tool-btn[aria-pressed='true']": {
    backgroundColor: "var(--bg-selected)",
    color: "var(--fg-strong)",
  },
  "&.cm-md-live .cm-md-table-tool-btn-danger:hover:not(:disabled)": {
    color: "var(--danger)",
  },
  "&.cm-md-live .cm-md-table-tool-btn:disabled": {
    opacity: "0.4",
    cursor: "default",
  },
  "&.cm-md-live .cm-md-table-tool-btn:focus-visible": {
    outline: "2px solid var(--focus-ring)",
    outlineOffset: "1px",
  },
  "&.cm-md-live .cm-md-table-scroll": {
    overflowX: "auto",
    borderRadius: "var(--radius-control, 4px)",
    border: "1px solid var(--border-strong)",
  },
  "&.cm-md-live .cm-md-table": {
    width: "100%",
    borderCollapse: "collapse",
    tableLayout: "auto",
    fontSize: "0.94em",
    lineHeight: "1.5",
    color: "var(--fg-editor, var(--fg))",
  },
  "&.cm-md-live .cm-md-table th, &.cm-md-live .cm-md-table td": {
    padding: "6px 10px",
    borderBottom: "1px solid var(--border-strong)",
    borderRight: "1px solid var(--border)",
    verticalAlign: "top",
    minWidth: "64px",
    cursor: "text",
  },
  "&.cm-md-live .cm-md-table tr:last-child td": {
    borderBottom: "none",
  },
  "&.cm-md-live .cm-md-table th:last-child, &.cm-md-live .cm-md-table td:last-child": {
    borderRight: "none",
  },
  "&.cm-md-live .cm-md-table th": {
    fontWeight: "600",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
    color: "var(--fg-editor, var(--fg-strong))",
  },
  "&.cm-md-live .cm-md-table td[data-active='true'], &.cm-md-live .cm-md-table th[data-active='true']": {
    boxShadow: "inset 0 0 0 1.5px var(--accent)",
    backgroundColor: "var(--bg-editor, var(--bg-app))",
  },
  "&.cm-md-live .cm-md-table-cell-render": {
    minHeight: "1.5em",
    overflowWrap: "anywhere",
  },
  "&.cm-md-live .cm-md-table-cell-render code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.88em",
    padding: "0.08em 0.3em",
    borderRadius: "var(--radius-small)",
    backgroundColor: "var(--bg-editor-inline, var(--bg-elev))",
  },
  "&.cm-md-live .cm-md-table-cell-render a": {
    color: "var(--link)",
    textDecoration: "none",
  },
  "&.cm-md-live .cm-md-table-cell-render a:hover": {
    color: "var(--link-hover)",
    textDecoration: "underline",
  },
  "&.cm-md-live .cm-md-table-input": {
    display: "block",
    width: "100%",
    minHeight: "1.5em",
    margin: "0",
    padding: "0",
    border: "none",
    outline: "none",
    resize: "none",
    overflow: "hidden",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "var(--font-mono)",
    fontSize: "0.94em",
    lineHeight: "1.5",
    textAlign: "inherit",
  },
  "&.cm-md-live .cm-md-table-raw-bar": {
    display: "flex",
    justifyContent: "flex-end",
    marginBottom: "4px",
  },
});
