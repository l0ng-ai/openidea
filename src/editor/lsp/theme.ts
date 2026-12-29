/** Editor-side styling for LSP features (CodeMirror theme; tokens only). */
import { EditorView } from "@codemirror/view";
import {
  FULL_ROW_PADDING,
  inlineBackground,
  inlineFramedFallback,
  inlineFramedModern,
  inlineTokenBackground,
} from "@/editor/core/cm/inlineBg";
import { RAINBOW_COLORS } from "./semantic";

const tooltipSurface = {
  backgroundColor: "var(--bg-popup)",
  border: "1px solid var(--border-popup)",
  borderRadius: "var(--radius-popup)",
  boxShadow: "var(--shadow-popup)",
  color: "var(--fg)",
};

const completionInsets = { edge: 4, padding: 6, icon: 16, gap: 6 };
const lookupRowHeight = "max(var(--h-list-row), calc(var(--openidea-editor-font-size, var(--fs-code)) * 1.7))";
export const completionLabelOffset =
  1 + completionInsets.edge + completionInsets.padding + completionInsets.icon + completionInsets.gap;

const completionRowMetrics = {
  // Rows grow with the editor font size (lookup text uses the editor font, as typed text does).
  "--cm-completion-row": lookupRowHeight,
  "--cm-completion-edge": `${completionInsets.edge}px`,
  "--cm-completion-inset": `${completionInsets.padding}px`,
  "--cm-completion-icon": `${completionInsets.icon}px`,
  "--cm-completion-gap": `${completionInsets.gap}px`,
};

const markdown = {
  ".cm-lsp-markdown": {
    fontFamily: "var(--font-ui)",
    fontSize: "calc(var(--fs-ui) + var(--documentation-font-zoom, 0px))",
    lineHeight: "1.55",
    color: "var(--fg-strong)",
    overflowWrap: "anywhere",
    whiteSpace: "normal",
  },
  ".cm-lsp-markdown > :first-child": { marginTop: "0" },
  ".cm-lsp-markdown > :last-child": { marginBottom: "0" },
  ".cm-lsp-markdown p, .cm-lsp-markdown ul, .cm-lsp-markdown ol": { margin: "6px 0" },
  ".cm-lsp-markdown ul, .cm-lsp-markdown ol": { paddingLeft: "18px" },
  ".cm-lsp-markdown h1, .cm-lsp-markdown h2, .cm-lsp-markdown h3, .cm-lsp-markdown h4": {
    fontSize: "calc(var(--fs-ui) + var(--documentation-font-zoom, 0px))",
    fontWeight: "600",
    color: "var(--fg-strong)",
    margin: "8px 0 4px",
  },
  ".cm-lsp-markdown hr": { border: "none", borderTop: "1px solid var(--border-popup)", margin: "10px -14px" },
  ".cm-lsp-markdown a": { color: "var(--link)", textDecoration: "none", cursor: "pointer" },
  ".cm-lsp-markdown a:hover": { color: "var(--link-hover)", textDecoration: "underline" },
  ".cm-lsp-markdown code": {
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontWeight: "var(--fw-code, 400)",
    fontSize: "calc(var(--fs-small) + var(--documentation-font-zoom, 0px))",
    color: "var(--fg-emphasis)",
  },
  ".cm-lsp-markdown pre, .cm-lsp-code": {
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontWeight: "var(--fw-code, 400)",
    fontSize: "calc(var(--fs-ui) + var(--documentation-font-zoom, 0px))",
    lineHeight: "1.5",
    margin: "6px 0",
    whiteSpace: "pre-wrap",
    color: "var(--fg-emphasis)",
  },
  ".cm-lsp-markdown pre": {
    backgroundColor: "var(--bg-popup-inline, var(--bg-elev))",
    borderRadius: "var(--radius-small)",
    padding: "6px 8px",
  },
  ".cm-lsp-markdown pre code": { fontSize: "inherit" },
  ".cm-lsp-plain": { whiteSpace: "pre-wrap" },
  ".cm-lsp-markdown table": { borderCollapse: "collapse" },
  ".cm-lsp-markdown td, .cm-lsp-markdown th": { border: "1px solid var(--border-strong)", padding: "2px 6px" },
  // Lezer classHighlighter tokens inside documentation code.
  ".tok-keyword, .tok-modifier, .tok-controlKeyword, .tok-operatorKeyword": { color: "var(--syn-keyword)" },
  ".tok-string, .tok-string2": { color: "var(--syn-string)" },
  ".tok-number, .tok-bool, .tok-atom": { color: "var(--syn-number)" },
  ".tok-typeName, .tok-className, .tok-namespace": { color: "var(--syn-type)" },
  ".tok-comment": { color: "var(--syn-comment)", fontStyle: "var(--syn-comment-italic, var(--syn-comment-style))" },
  ".tok-meta, .tok-macroName": { color: "var(--syn-annotation)" },
  ".tok-propertyName": { color: "var(--syn-property)" },
  ".tok-variableName.tok-definition": { color: "var(--syn-function)" },
  ".tok-punctuation, .tok-operator": { color: "var(--syn-punct)" },
  ".tok-invalid": { color: "var(--syn-invalid)" },
};

function semanticAttributes(token: string, fallback: string) {
  return {
    color: `var(--syn-${token}, var(--syn-${fallback}))`,
    fontWeight: `var(--syn-${token}-bold, inherit)`,
    fontStyle: `var(--syn-${token}-italic, inherit)`,
    "--openidea-token-bg": `var(--syn-${token}-bg, initial)`,
    textDecoration: `var(--syn-${token}-effect, none)`,
    WebkitTextDecoration: `var(--syn-${token}-effect, none)`,
    textDecorationThickness: `var(--syn-${token}-effect-thickness, auto)`,
  };
}

function semanticStyle(token: string, fallback: string) {
  return { ...semanticAttributes(token, fallback), ...inlineTokenBackground };
}

/** A token that shows `parent`'s colour and style while its own are unset (an `inherit` attribute). */
function inheritedStyle(token: string, parent: string) {
  const v = (suffix: string, fallback: string) =>
    `var(--syn-${token}${suffix}, var(--syn-${parent}${suffix}, ${fallback}))`;
  return {
    color: v("", "inherit"),
    fontWeight: v("-bold", "inherit"),
    fontStyle: v("-italic", "inherit"),
    "--openidea-token-bg": v("-bg", "initial"),
    ...inlineTokenBackground,
    textDecoration: v("-effect", "none"),
    WebkitTextDecoration: v("-effect", "none"),
    textDecorationThickness: v("-effect-thickness", "auto"),
  };
}

/** `token`'s style, else the first of `parents` that is set (`--syn-function-call`, then `--syn-function`). */
function fallbackStyle(token: string, parents: string[]) {
  const v = (suffix: string, fallback: string) =>
    [token, ...parents].reduceRight((inner, name) => `var(--syn-${name}${suffix}, ${inner})`, fallback);
  return {
    color: v("", "inherit"),
    fontWeight: v("-bold", "inherit"),
    fontStyle: v("-italic", "inherit"),
    "--openidea-token-bg": v("-bg", "initial"),
    ...inlineTokenBackground,
    textDecoration: v("-effect", "none"),
    WebkitTextDecoration: v("-effect", "none"),
    textDecorationThickness: v("-effect-thickness", "auto"),
  };
}

/** A reassigned variable: `parents`' style while its own is unset, underlined unless its effect is set. */
function reassignedStyle(token: string, parents: string[]) {
  const effect = `var(--syn-${token}-effect, underline var(--fg-faint))`;
  return {
    ...fallbackStyle(token, parents),
    textDecoration: effect,
    WebkitTextDecoration: effect,
    textDecorationThickness: `var(--syn-${token}-effect-thickness, auto)`,
    textUnderlineOffset: "3px",
  };
}

/** A static field kind: unset, the Language Defaults static field (italic by default), then the instance field. */
function staticFieldStyle(tokens: string[]) {
  const v = (names: string[], suffix: string, fallback: string) =>
    names.reduceRight((inner, name) => `var(--syn-${name}${suffix}, ${inner})`, fallback);
  const chain = [...tokens, "static-property"];
  return {
    color: v([...chain, "property"], "", "inherit"),
    fontWeight: v([...chain, "property"], "-bold", "inherit"),
    fontStyle: v([...chain, "static"], "-italic", "italic"),
    "--openidea-token-bg": v(chain, "-bg", "initial"),
    textDecoration: v(chain, "-effect", "none"),
    WebkitTextDecoration: v(chain, "-effect", "none"),
    textDecorationThickness: v(chain, "-effect-thickness", "auto"),
  };
}

export const lspTheme = EditorView.theme({
  // --- completion (IDEA lookup: icon column, bold blue match, grey tail/type, advertiser) ---
  ".cm-tooltip.cm-tooltip-autocomplete.cm-lsp-completion": {
    ...tooltipSurface,
    ...completionRowMetrics,
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontWeight: "var(--fw-code, 400)",
    fontSize: "var(--openidea-editor-font-size, var(--fs-code))",
    display: "flex",
    flexDirection: "column",
    width: "max-content",
    maxWidth: "min(720px, var(--cm-completion-max-width, 100vw))",
    // No overflow clipping: CodeMirror nests the documentation pane in this box and
    // positions it outside it (see `positionCompletionInfo`). The footer rounds itself.
  },
  ".cm-tooltip.cm-tooltip-autocomplete.cm-lsp-completion > ul": {
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontWeight: "var(--fw-code, 400)",
    minWidth: "0",
    maxWidth: "100%",
    height: "auto",
    maxHeight: "calc(var(--cm-completion-row) * 11 + 8px)",
    padding: "4px 0",
  },
  ".cm-tooltip.cm-tooltip-autocomplete.cm-lsp-completion > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "var(--cm-completion-gap)",
    height: "var(--cm-completion-row)",
    lineHeight: "var(--cm-completion-row)",
    margin: "0 var(--cm-completion-edge)",
    padding: "0 8px 0 var(--cm-completion-inset)",
    borderRadius: "var(--radius-small)",
    color: "var(--fg-editor, var(--fg-strong))",
    whiteSpace: "nowrap",
  },
  ".cm-tooltip.cm-tooltip-autocomplete.cm-lsp-completion > ul > li[aria-selected]": {
    backgroundColor: "var(--bg-list-selected, var(--bg-tree-selected, var(--bg-selected-strong)))",
    color: "var(--fg-editor, var(--fg-strong))",
  },
  ".cm-tooltip.cm-tooltip-autocomplete.cm-lsp-completion > ul > completion-section": {
    color: "var(--fg-subtle)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-small)",
    padding: "4px 12px 2px",
    borderBottom: "none",
  },
  ".cm-lsp-completion .cm-lsp-kind": {
    flex: "none",
    width: "var(--cm-completion-icon)",
    height: "var(--cm-completion-icon)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
  },
  // A color custom property's value (`var(--…)` completion), sized like the gutter's color swatch.
  ".cm-lsp-completion .cm-lsp-swatch::before": {
    content: '""',
    width: "12px",
    height: "12px",
    boxSizing: "border-box",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-small)",
    background: "var(--swatch)",
  },
  ".cm-lsp-completion .cm-completionLabel": {
    flex: "none",
    maxWidth:
      "calc(100% - var(--cm-completion-icon) - var(--cm-completion-gap) - var(--cm-completion-detail-gap, 0px) - var(--cm-completion-type-space, 0px))",
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-lsp-completion .cm-completionDetail": {
    // Parameters use the space left by the name and type.
    flex: "1 1 0px",
    minWidth: "0",
    marginLeft: "0",
    fontStyle: "normal",
    color: "var(--fg-subtle)",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-lsp-completion li:not(.cm-lsp-option):has(> .cm-completionDetail)": {
    "--cm-completion-detail-gap": "var(--cm-completion-gap)",
  },
  ".cm-lsp-completion li:has(> .cm-lsp-type)": {
    "--cm-completion-type-space": "calc(2 * var(--space-4) + var(--cm-completion-gap))",
  },
  ".cm-lsp-completion .cm-completionMatchedText": {
    textDecoration: "none",
    fontWeight: "var(--fw-code-bold, 700)",
    color: "var(--fg-completion-match, var(--link))",
  },
  // A server's label detail (`(a: string)`) hugs the name; template descriptions keep the gap.
  ".cm-lsp-completion .cm-lsp-option .cm-completionDetail": {
    marginLeft: "calc(-1 * var(--cm-completion-gap))",
  },
  ".cm-lsp-completion .cm-lsp-type": {
    flex: "0 1 auto",
    minWidth: "0",
    marginLeft: "auto",
    textAlign: "right",
    color: "var(--fg-subtle)",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-lsp-completion .cm-lsp-keyword-option .cm-completionLabel": { fontWeight: "var(--fw-code-bold, 700)" },
  ".cm-lsp-completion .cm-lsp-deprecated-option .cm-completionLabel": {
    textDecoration: "line-through",
    color: "var(--fg-muted)",
  },
  ".cm-lsp-completion-footer, .cm-lsp-inplace-footer": {
    flex: "none",
    alignItems: "center",
    backgroundColor: "var(--bg-popup-inline, var(--bg-elev))",
    color: "var(--fg-subtle)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-small)",
    borderRadius: "0 0 calc(var(--radius-popup) - 1px) calc(var(--radius-popup) - 1px)",
  },
  ".cm-lsp-completion-footer": {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) minmax(0, max-content)",
    gap: "var(--space-2)",
    paddingBlock: "var(--space-1) 3px",
    paddingInline: "var(--space-3) var(--space-2)",
  },
  ".cm-lsp-completion-footer > span, .cm-lsp-completion-sort": {
    minWidth: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-lsp-completion-sort": {
    padding: "0",
    border: "none",
    background: "none",
    color: "var(--fg-subtle)",
    font: "inherit",
  },
  ".cm-lsp-completion-sort:hover": { color: "var(--fg)" },
  '.cm-lsp-completion-sort[aria-pressed="true"]': { color: "var(--link)" },
  ".cm-tooltip.cm-completionInfo": {
    ...tooltipSurface,
    padding: "8px 12px",
    maxWidth: "440px",
    maxHeight: "320px",
    overflow: "auto",
  },
  ".cm-lsp-completion-doc": { whiteSpace: "normal" },
  ".cm-lsp-doc-signature": { marginTop: "0", color: "var(--fg-emphasis)" },

  // --- hover / quick documentation / signature / hints ---------------------
  // Near the window edge CodeMirror caps the tooltip's height to the space left: its sections then
  // shrink and scroll inside the popup instead of running past its border.
  ".cm-tooltip.cm-tooltip-hover": { ...tooltipSurface, display: "flex", flexDirection: "column" },
  ".cm-tooltip-hover > .cm-tooltip-section": { minHeight: 0, flexShrink: 1 },
  // CodeMirror's light base theme hardcodes a `#bbb` top border here; stacked sections
  // separate with the popup border, like every other divider in the app.
  ".cm-tooltip-hover > .cm-tooltip-section:not(:first-child)": { borderTop: "1px solid var(--border-popup)" },
  ".cm-lsp-hover": {
    maxWidth: "min(580px, var(--cm-diagnostic-hover-width, 580px))",
    maxHeight: "380px",
    overflow: "auto",
    padding: "10px 14px",
  },
  // With documentation the doc view pads its own body and keeps its toolbar at the bottom.
  ".cm-lsp-hover.cm-lsp-hover-doc": { padding: "0" },
  ".cm-lsp-hover-doc > .cm-lsp-hover-append": {
    borderTop: "1px solid var(--border-popup)",
    maxHeight: "min(11rem, 26vh)",
    overflow: "auto",
    padding: "var(--space-2)",
  },
  ".cm-lsp-hover-doc > .cm-lsp-hover-diagnostics": {
    padding: "10px 14px",
    borderBottom: "1px solid var(--border-popup)",
  },
  ".cm-lsp-diag": {
    display: "grid",
    gridTemplateColumns: "16px minmax(0, 1fr)",
    columnGap: "var(--space-2)",
    rowGap: "var(--space-1)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-ui)",
    lineHeight: "1.4",
  },
  ".cm-lsp-diag-icon": { display: "inline-flex", marginTop: "1px", alignSelf: "start" },
  ".cm-lsp-diag + .cm-lsp-diag": {
    marginTop: "var(--space-2)",
    paddingTop: "var(--space-2)",
    borderTop: "1px solid var(--border-popup)",
  },
  ".cm-lsp-diag-error .cm-lsp-diag-icon": { color: "var(--danger)" },
  ".cm-lsp-diag-warning .cm-lsp-diag-icon": { color: "var(--warning)" },
  ".cm-lsp-diag-info .cm-lsp-diag-icon, .cm-lsp-diag-hint .cm-lsp-diag-icon": { color: "var(--info)" },
  ".cm-lsp-diag-message": { color: "var(--fg-strong)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  ".cm-lsp-diag-actions": {
    gridColumn: "2",
    display: "flex",
    flexWrap: "wrap",
    columnGap: "var(--space-3)",
    rowGap: "var(--space-0-5)",
    alignItems: "baseline",
  },
  ".cm-lsp-diag-source": {
    gridColumn: "2",
    color: "var(--fg-subtle)",
    fontSize: "var(--fs-small)",
    overflowWrap: "anywhere",
  },
  ".cm-lsp-link-button": {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    columnGap: "var(--space-1)",
    minWidth: 0,
    maxWidth: "100%",
    border: "none",
    background: "none",
    padding: "0",
    font: "inherit",
    color: "var(--link)",
    cursor: "pointer",
    textAlign: "left",
    whiteSpace: "normal",
  },
  ".cm-lsp-diag-action-label": { minWidth: 0, overflowWrap: "anywhere" },
  ".cm-lsp-diag-shortcut": { color: "var(--fg-subtle)", fontSize: "var(--fs-small)", whiteSpace: "nowrap" },
  ".cm-lsp-link-button:hover .cm-lsp-diag-action-label": { color: "var(--link-hover)", textDecoration: "underline" },
  ".cm-tooltip.cm-lsp-signature": {
    fontFamily: "var(--font-ui)",
    fontWeight: "400",
    fontSize: "var(--fs-ui)",
    maxWidth: "min(640px, var(--cm-signature-width, 100%))",
    maxHeight: "min(380px, 65vh)",
    padding: "var(--space-1)",
    overflow: "auto",
    overscrollBehavior: "contain",
  },
  ".cm-lsp-signature-row": {
    color: "var(--fg-secondary)",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    lineHeight: "1.4",
    padding: "var(--space-1) var(--space-2)",
    paddingInlineStart: "calc(var(--space-2) + 2ch)",
    textIndent: "-2ch",
  },
  ".cm-lsp-signature-active": { color: "var(--fg-strong)" },
  ".cm-lsp-signature-overloads .cm-lsp-signature-row + .cm-lsp-signature-row": {
    position: "relative",
    marginBlockStart: "var(--space-1)",
  },
  ".cm-lsp-signature-overloads .cm-lsp-signature-row + .cm-lsp-signature-row::before": {
    content: '""',
    position: "absolute",
    insetInline: "var(--space-2)",
    insetBlockStart: "calc(-1 * var(--space-0-5))",
    borderBlockStart: "1px solid var(--border-popup)",
  },
  ".cm-lsp-signature-overloads .cm-lsp-signature-active": {
    backgroundColor: "var(--bg-tree-selected-inactive)",
    borderRadius: "var(--radius-selection)",
  },
  ".cm-lsp-signature-disabled": { opacity: "0.55" },
  ".cm-lsp-signature b": { fontWeight: "700", color: "var(--fg-strong)" },
  ".cm-lsp-signature-doc": {
    borderTop: "1px solid var(--border-popup)",
    marginTop: "var(--space-1)",
    padding: "var(--space-2)",
  },
  ".cm-tooltip:has(> .cm-lsp-hint)": { background: "none", border: "none", boxShadow: "none" },
  ".cm-lsp-hint": {
    backgroundColor: "var(--bg-popup)",
    color: "var(--fg-strong)",
    border: "1px solid var(--border-popup)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-ui)",
    padding: "6px 10px",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
    whiteSpace: "pre-wrap",
  },
  ".cm-lsp-import-hint": { all: "unset", cursor: "default" },
  ".cm-lsp-import-hint-keys": { color: "var(--fg-muted)", marginLeft: "var(--space-1)" },
  ".cm-lsp-hint-spinner": { display: "inline-flex", verticalAlign: "-2px", marginRight: "var(--space-2)" },
  // The hint is the tooltip element itself: beat the editor theme's `.cm-tooltip` width.
  ".cm-tooltip.cm-lsp-hint": { maxWidth: "min(480px, 100%)" },
  ".cm-lsp-hint-error": {
    backgroundColor: "var(--bg-feedback-error, color-mix(in srgb, var(--danger) 8%, var(--bg-popup)))",
    borderColor: "color-mix(in srgb, var(--danger) 35%, var(--border-popup))",
  },
  ".cm-lsp-hint-warning": {
    backgroundColor: "var(--bg-feedback-warning, color-mix(in srgb, var(--warning) 9%, var(--bg-popup)))",
    borderColor: "color-mix(in srgb, var(--warning) 35%, var(--border-popup))",
  },
  ".cm-lsp-hint-link": {
    background: "none",
    border: "none",
    padding: 0,
    font: "inherit",
    color: "var(--link)",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  ".cm-tooltip:has(> .cm-inline-prompt), .cm-tooltip:has(> .cm-inline-prompt-toolbar)": {
    background: "none",
    border: "none",
    boxShadow: "none",
  },
  ".cm-inline-prompt": {
    display: "flex",
    alignItems: "flex-start",
    gap: "var(--space-2)",
    backgroundColor: "var(--bg-popup)",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
    color: "var(--fg-strong)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-ui)",
    padding: "8px 10px",
    width: "min(560px, 100%)",
    boxSizing: "border-box",
  },
  ".cm-inline-prompt .cm-openidea-icon": { flex: "none", marginTop: "2px", color: "var(--accent)" },
  ".cm-inline-prompt-input": {
    flex: "1",
    minWidth: 0,
    border: "none",
    outline: "none",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    resize: "none",
    padding: 0,
    lineHeight: "1.4",
  },
  ".cm-inline-prompt-hint": { flex: "none", color: "var(--fg-subtle)", whiteSpace: "nowrap", marginTop: "2px" },
  ".cm-inline-prompt-spinner": { flex: "none", marginTop: "2px" },
  ".cm-inline-prompt-preview": {
    backgroundColor: "var(--accent-soft)",
    boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--accent) 55%, transparent)",
    borderRadius: "2px",
  },
  ".cm-inline-prompt-toolbar": {
    display: "flex",
    gap: "var(--space-1)",
    backgroundColor: "var(--bg-popup)",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
    padding: "4px",
  },
  ".cm-inline-prompt-toolbar button": {
    border: "none",
    borderRadius: "var(--radius-small)",
    background: "transparent",
    color: "var(--fg)",
    font: "inherit",
    fontSize: "var(--fs-ui)",
    padding: "3px 10px",
    cursor: "pointer",
  },
  ".cm-inline-prompt-toolbar .cm-inline-prompt-accept": {
    backgroundColor: "var(--bg-button-primary)",
    color: "var(--fg-on-accent)",
  },
  ".cm-inline-prompt-toolbar button:hover": { backgroundColor: "var(--bg-hover)" },
  ".cm-inline-prompt-toolbar .cm-inline-prompt-accept:hover": {
    backgroundColor: "var(--bg-button-primary-hover)",
  },

  // --- navigation ---------------------------------------------------------
  ".cm-lsp-link": {
    color: "var(--link)",
    WebkitTextFillColor: "currentcolor",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    // The pointer cursor only applies over the mark's box: grow the box to the row so the
    // gap above and below the font hovers (and clicks, via posAtCoords) as the link too.
    paddingBlock: FULL_ROW_PADDING,
    cursor: "pointer",
  },
  ".cm-lsp-occurrence, .cm-lsp-occurrence-tail": {
    "--lsp-occurrence-bg": "var(--bg-identifier-under-caret, color-mix(in srgb, var(--accent) 14%, transparent))",
  },
  ".cm-lsp-occurrence-write, .cm-lsp-occurrence-tail-write": {
    "--lsp-occurrence-bg": "var(--bg-identifier-under-caret-write, color-mix(in srgb, var(--danger) 12%, transparent))",
  },
  ".cm-line.cm-lsp-occurrence": { backgroundColor: "var(--lsp-occurrence-bg)" },
  // A fold hiding a usage: its placeholder takes the usage colour.
  ".cm-foldPlaceholder.cm-lsp-fold-occurrence": {
    backgroundColor: "var(--bg-identifier-under-caret, color-mix(in srgb, var(--accent) 14%, transparent))",
  },
  ".cm-foldPlaceholder.cm-lsp-fold-occurrence-write": {
    backgroundColor: "var(--bg-identifier-under-caret-write, color-mix(in srgb, var(--danger) 12%, transparent))",
  },
  "span.cm-lsp-occurrence": inlineBackground("var(--lsp-occurrence-bg)"),
  // Text fill, not `color`: it reaches the syntax and semantic spans nested inside, and with the
  // variable unset the declaration drops, so they keep their own colours.
  "span.cm-lsp-occurrence, .cm-lsp-occurrence-text": { WebkitTextFillColor: "var(--fg-identifier-under-caret)" },
  "span.cm-lsp-occurrence-write, .cm-lsp-occurrence-text-write": {
    WebkitTextFillColor: "var(--fg-identifier-under-caret-write)",
  },
  // First line of a highlight over several lines: from its start column to the right edge,
  // over the line's own background (the caret row's).
  ".cm-lsp-occurrence-tail": {
    backgroundImage:
      "linear-gradient(to right, transparent var(--lsp-occurrence-from), var(--lsp-occurrence-bg) var(--lsp-occurrence-from))",
  },
  // IDEA's ⌘-hover hint: a rounded popup pointing at the word. Styled here in full, as diff
  // viewers lack the editor theme and would show CodeMirror's default tooltip. A few lines at
  // most, so no scrolling, which would clip the arrow.
  ".cm-tooltip.cm-lsp-nav-info": {
    ...tooltipSurface,
    borderRadius: "var(--radius-popup-large)",
    width: "max-content",
    maxWidth: "100%",
    maxHeight: "none",
    overflow: "visible",
  },
  ".cm-lsp-nav-info .cm-lsp-code": { overflowWrap: "anywhere" },
  ".cm-tooltip.cm-lsp-nav-info .cm-tooltip-arrow:before": {
    borderTopColor: "var(--border-popup)",
    borderBottomColor: "var(--border-popup)",
  },
  ".cm-tooltip.cm-lsp-nav-info .cm-tooltip-arrow:after": {
    borderTopColor: "var(--bg-popup)",
    borderBottomColor: "var(--bg-popup)",
  },
  // Chooser highlight (tempHighlight.ts): the expression / occurrences a choice would take.
  ".cm-lsp-chooser-highlight": inlineBackground("var(--bg-text-search-result)"),
  ".cm-lsp-chooser-removed": inlineBackground("var(--diff-deleted)"),

  // --- in-place rename (inplaceRename.ts) ------------------------------------
  ".cm-lsp-inplace": {
    "--lsp-inplace-bg": "var(--bg-identifier-under-caret, color-mix(in srgb, var(--accent) 14%, transparent))",
    ...inlineBackground("var(--lsp-inplace-bg)"),
  },
  ".cm-lsp-inplace-primary": {
    ...inlineFramedFallback("var(--lsp-inplace-bg)", "var(--focus-ring)"),
    borderRadius: "2px",
  },
  "@supports (height: 1lh)": {
    ".cm-lsp-inplace-primary": inlineFramedModern("var(--lsp-inplace-bg)", "var(--focus-ring)"),
  },
  ".cm-lsp-inplace-hint": {
    color: "var(--fg-secondary)",
    fontSize: "var(--fs-small)",
    padding: "3px 8px",
    cursor: "default",
  },
  ".cm-tooltip.cm-lsp-inplace-lookup": {
    ...tooltipSurface,
    "--cm-inplace-row": lookupRowHeight,
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    width: "max-content",
    maxWidth: "min(480px, 100vw)",
    overflow: "hidden",
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontSize: "var(--openidea-editor-font-size, var(--fs-code))",
    fontWeight: "var(--fw-code, 400)",
  },
  ".cm-lsp-inplace-suggestions": {
    listStyle: "none",
    margin: "0",
    padding: "var(--space-1)",
    minHeight: "0",
    maxHeight: "calc(var(--cm-inplace-row) * 8 + var(--space-2))",
    overflowY: "auto",
    color: "var(--fg-editor, var(--fg-strong))",
  },
  ".cm-lsp-inplace-suggestions button": {
    display: "block",
    width: "100%",
    minHeight: "var(--cm-inplace-row)",
    padding: "0 var(--space-2)",
    border: "none",
    borderRadius: "var(--radius-small)",
    background: "none",
    color: "inherit",
    font: "inherit",
    textAlign: "start",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-lsp-inplace-suggestions button:hover": { backgroundColor: "var(--bg-hover)" },
  '.cm-lsp-inplace-suggestions button[aria-current="true"]': {
    backgroundColor: "var(--bg-list-selected, var(--bg-tree-selected, var(--bg-selected-strong)))",
  },
  ".cm-lsp-inplace-footer": {
    display: "flex",
    flexWrap: "wrap",
    padding: "5px 12px",
    gap: "var(--space-1) var(--space-3)",
    justifyContent: "space-between",
    overflowWrap: "anywhere",
  },

  // --- floating lightbulb (intentions.ts) -----------------------------------
  ".cm-lsp-bulb": {
    position: "absolute",
    zIndex: "2",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "18px",
    color: "var(--fg-bulb, var(--warning))",
    cursor: "default",
  },
  // Above the sticky gutters (z-index 200).
  ".cm-lsp-bulb-gutter": { zIndex: "201", backgroundColor: "var(--bg-editor-gutter, var(--bg-editor))" },
  ".cm-lsp-bulb .cm-openidea-icon": { display: "inline-flex", borderRadius: "var(--radius-small)", padding: "1px" },
  ".cm-lsp-bulb:hover .cm-openidea-icon": { backgroundColor: "var(--bg-toolbar-hover)" },
  ".cm-lsp-bulb .cm-lsp-bulb-fix-icon, .cm-lsp-bulb-fix .cm-openidea-icon:first-child": { display: "none" },
  ".cm-lsp-bulb-fix .cm-lsp-bulb-fix-icon": { display: "inline-flex" },

  // --- inlay hints (rounded grey chips) -------------------------------------
  ".cm-lsp-inlay": {
    color: "var(--fg-inlay, var(--syn-inline-value))",
    backgroundColor: "var(--bg-inlay, color-mix(in srgb, var(--fg-subtle) 12%, transparent))",
    borderRadius: "var(--radius-small)",
    padding: "1px var(--space-1-5)",
    fontSize: "max(1px, calc(1em - 1px))",
    fontFamily: "var(--font-ui)",
    lineHeight: "1",
    verticalAlign: "baseline",
    whiteSpace: "pre",
    WebkitUserSelect: "none",
    userSelect: "none",
  },
  // A part naming a declaration (⌘-click navigates there).
  ".cm-lsp-navigation-modifier .cm-lsp-inlay-part:hover": {
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  // Inline completion: the suggestion as gray text at the caret.
  ".cm-inline-ghost": { color: "var(--fg-subtle)", whiteSpace: "pre" },
  ".cm-lsp-inlay-pl": { marginLeft: "4px" },
  ".cm-lsp-inlay-pr": { marginRight: "4px" },

  ".cm-sem-python-method-call": semanticStyle("python-method-call", "function-call"),
  ".cm-sem-python-annotation": semanticStyle("python-annotation", "type"),
  ".cm-sem-python-parentheses": semanticStyle("python-parentheses", "punct"),
  ".cm-sem-python-brackets": semanticStyle("python-brackets", "punct"),
  ".cm-sem-python-braces": semanticStyle("python-braces", "punct"),
  ".cm-sem-python-definition": semanticStyle("function", "function"),
  ".cm-sem-python-nested": semanticStyle("python-nested-function", "function"),
  ".cm-sem-python-predefined-definition": semanticStyle("python-predefined-definition", "predefined"),
  ".cm-sem-python-predefined-usage": semanticStyle("python-predefined-usage", "predefined"),
  ".cm-sem-python-docstring": inlineTokenBackground,
  ".cm-sem-python-docstring, .cm-sem-python-docstring *": semanticAttributes("docstring", "string"),
  // After the docstring wildcard above so the tag's own colour wins inside it.
  ".cm-sem-python-docstring-tag": {
    ...semanticStyle("python-docstring-tag", "doc-comment-tag"),
    textDecoration: "var(--syn-python-docstring-tag-effect, var(--syn-doc-comment-tag-effect, none))",
    WebkitTextDecoration: "var(--syn-python-docstring-tag-effect, var(--syn-doc-comment-tag-effect, none))",
    textDecorationThickness:
      "var(--syn-python-docstring-tag-effect-thickness, var(--syn-doc-comment-tag-effect-thickness, auto))",
  },
  ".cm-sem-python-docstring-keyword": semanticStyle("python-docstring-keyword", "doc-comment-tag-value"),
  ".cm-sem-python-bytes": semanticStyle("python-bytes", "string"),
  ".cm-sem-python-fstring, .cm-sem-python-fstring .tok-string, .cm-sem-python-fstring .tok-string2": semanticStyle(
    "python-fstring",
    "string",
  ),
  ".cm-sem-python-escape, .cm-sem-escape": semanticStyle("escape", "escape"),
  // IDEA's Invalid escape sequence: the escape colour with an error wave.
  ".cm-sem-invalid-escape": {
    ...semanticStyle("escape", "escape"),
    textDecoration: "underline wavy var(--wave-error)",
    WebkitTextDecoration: "underline wavy var(--wave-error)",
  },
  ".cm-sem-python-format": semanticStyle("python-format", "escape"),
  ".cm-sem-python-keyword-arg": semanticStyle("keyword-arg", "param"),
  // --- semantic tokens -----------------------------------------------------
  ".cm-sem-type, .cm-sem-typeParameter": semanticStyle("type", "type"),
  // WebStorm's Interface / Type alias / Type parameter: unset, they keep the type colour.
  ".cm-sem-js-interface": inheritedStyle("javascript-interface", "type"),
  ".cm-sem-js-type-alias": inheritedStyle("javascript-type-alias", "type"),
  ".cm-sem-js-type-parameter": inheritedStyle("javascript-type-parameter", "type"),
  // IntelliJ's Java Interface / Abstract class / Enum: unset, they keep the type colour. Type parameters
  // have their own colour in the built-in themes; a theme without one keeps the type colour.
  ".cm-sem-java-interface": inheritedStyle("java-interface", "type"),
  ".cm-sem-java-abstract-class": inheritedStyle("java-abstract-class", "type"),
  ".cm-sem-java-enum": inheritedStyle("java-enum", "type"),
  ".cm-sem-java-type-parameter": inheritedStyle("java-type-parameter", "type"),
  // Rider's C# Interface / Enum / Struct / Type parameter: unset, they keep the type colour,
  // and the predefined types (`int`, `string`, …) keep the keyword colour.
  ".cm-sem-csharp-interface": inheritedStyle("csharp-interface", "type"),
  ".cm-sem-csharp-enum": inheritedStyle("csharp-enum", "type"),
  ".cm-sem-csharp-struct": inheritedStyle("csharp-struct", "type"),
  ".cm-sem-csharp-type-parameter": inheritedStyle("csharp-type-parameter", "type"),
  ".cm-sem-csharp-predefined-type": inheritedStyle("csharp-predefined-type", "keyword"),
  // Rider's C# Control flow keyword: unset, it keeps the keyword colour.
  ".cm-sem-csharp-control-flow": inheritedStyle("csharp-control-flow", "keyword"),
  // IDEA colours declarations, calls stay (nearly) plain text.
  ".cm-sem-function": semanticStyle("function-call", "function"),
  // Keep role selectors at one class so static/deprecated modifiers can override their styles.
  ".cm-sem-function:where(.cm-sem-declaration)": semanticStyle("function", "function"),
  // Kotlin's top-level function calls; a library's own stay Predefined functions (the rule below).
  ".cm-sem-kotlin-extension-call": inheritedStyle("kotlin-extension-call", "function-call"),
  ".cm-sem-kotlin-package-call": inheritedStyle("kotlin-package-call", "function-call"),
  // IntelliJ's Kotlin type parameter falls back to Java's.
  ".cm-sem-kotlin-type-parameter": inheritedStyle("kotlin-type-parameter", "java-type-parameter"),
  // Predefined function / type: unset, they keep the Predefined symbol style.
  ".cm-sem-function:where(.cm-sem-builtin)": inheritedStyle("builtin-function", "builtin"),
  ".cm-sem-function.cm-sem-python-method-call": semanticStyle("python-method-call", "function-call"),
  // WebStorm's Global function: a module-level function, its declaration and its calls.
  ".cm-sem-global-function": inheritedStyle("global-function", "function"),
  // WebStorm's Instance / Static member function: unset, a method keeps the function call or
  // declaration style. One class each, so the static modifier's italic still applies.
  ".cm-sem-js-instance-method": fallbackStyle("javascript-instance-method", ["function-call", "function"]),
  ".cm-sem-js-instance-method:where(.cm-sem-declaration)": fallbackStyle("javascript-instance-method", ["function"]),
  ".cm-sem-js-static-method": fallbackStyle("javascript-static-method", ["function-call", "function"]),
  ".cm-sem-js-static-method:where(.cm-sem-declaration)": fallbackStyle("javascript-static-method", ["function"]),
  ".cm-sem-macro": semanticStyle("annotation", "annotation"),
  ".cm-sem-annotation": semanticStyle("decorator", "annotation"),
  ".cm-sem-namespace": semanticStyle("namespace", "type"),
  ".cm-sem-constant": { ...semanticStyle("constant", "constant"), fontStyle: "var(--syn-constant-italic, italic)" },
  ".cm-sem-kotlin-enum-entry": {
    ...inheritedStyle("kotlin-enum-entry", "constant"),
    fontStyle: "var(--syn-kotlin-enum-entry-italic, var(--syn-constant-italic, italic))",
  },
  ".cm-sem-variable": semanticStyle("variable", "variable"),
  ".cm-sem-property": semanticStyle("property", "property"),
  ".cm-sem-parameter": semanticStyle("param", "variable"),
  ".cm-sem-parameter.cm-sem-unused": { color: "var(--fg-unused, var(--fg-faint))" },
  // Scala's declaration roles: unset, each keeps the colour of the role it refines.
  ".cm-sem-scala-class": inheritedStyle("scala-class", "type"),
  ".cm-sem-scala-trait": inheritedStyle("scala-trait", "type"),
  ".cm-sem-scala-object": inheritedStyle("scala-object", "type"),
  ".cm-sem-scala-enum": inheritedStyle("scala-enum", "type"),
  ".cm-sem-scala-enum-entry": inheritedStyle("scala-enum-entry", "constant"),
  ".cm-sem-scala-type-alias": inheritedStyle("scala-type-alias", "type"),
  ".cm-sem-scala-type-parameter": inheritedStyle("scala-type-parameter", "java-type-parameter"),
  ".cm-sem-scala-implicit-parameter": inheritedStyle("scala-implicit-parameter", "param"),
  ".cm-sem-self": semanticStyle("self", "keyword"),
  ".cm-sem-keyword": semanticStyle("keyword", "keyword"),
  // Before the builtin rule: library globals (`print`, `string`) keep the predefined colour.
  ".cm-sem-global:where(:not(.cm-sem-function))": semanticStyle("global", "variable"),
  // WebStorm's Exported variable: unset, it keeps the variable style.
  ".cm-sem-js-exported-variable": inheritedStyle("javascript-exported-variable", "variable"),
  ".cm-sem-builtin:where(:not(.cm-sem-function))": semanticStyle("builtin", "variable"),
  ".cm-sem-builtin:where(.cm-sem-type)": inheritedStyle("builtin-type", "builtin"),
  ".cm-sem-builtin.cm-sem-python-builtin": semanticStyle("python-builtin", "builtin"),
  ".cm-sem-php-named-argument": inheritedStyle("php-named-argument", "param"),
  ".cm-sem-php-this": inheritedStyle("php-this", "param"),
  ".cm-sem-php-promoted-property": inheritedStyle("php-promoted-property", "param"),
  ".cm-sem-php-class-reference": inheritedStyle("php-class-reference", "type"),
  ".cm-sem-php-attribute-bracket": inheritedStyle("php-attribute-bracket", "decorator"),
  ".cm-sem-php-cast": fallbackStyle("php-cast", ["builtin-type", "builtin"]),
  ".cm-sem-go-package": semanticStyle("go-package", "namespace"),
  ".cm-sem-go-type": semanticStyle("go-type", "type"),
  ".cm-sem-go-call": semanticStyle("go-call", "function-call"),
  ".cm-sem-rust-macro": inheritedStyle("rust-macro", "decorator"),
  ".cm-sem-rust-self": inheritedStyle("rust-self", "keyword"),
  ".cm-sem-rust-enum": inheritedStyle("rust-enum", "type"),
  ".cm-sem-rust-enum-variant": inheritedStyle("rust-enum-variant", "constant"),
  ".cm-sem-rust-trait": inheritedStyle("rust-trait", "type"),
  ".cm-sem-rust-type-parameter": inheritedStyle("rust-type-parameter", "type"),
  ".cm-sem-rust-lifetime": inheritedStyle("rust-lifetime", "decorator"),
  ".cm-sem-rust-format-specifier": inheritedStyle("rust-format-specifier", "escape"),
  ".cm-sem-rust-doc-comment": semanticStyle("doc-comment", "comment"),
  // RustRover's trait methods (`into`, `to_string`): italic in the function colour.
  ".cm-sem-rust-trait-method": { fontStyle: "italic" },
  ".cm-sem-static": { fontStyle: "var(--syn-static-italic, italic)" },
  '&:where([data-language="Java"]) .cm-sem-function:where(.cm-sem-static:not(.cm-sem-declaration))': {
    ...inheritedStyle("java-static-method-call", "function-call"),
    fontStyle: "var(--syn-java-static-method-call-italic, var(--syn-static-italic, italic))",
  },
  ".cm-sem-php-class-constant": {
    ...inheritedStyle("php-class-constant", "constant"),
    fontStyle: "var(--syn-php-class-constant-italic, var(--syn-constant-italic, italic))",
  },
  ".cm-sem-php-enum-case": {
    ...inheritedStyle("php-enum-case", "constant"),
    fontStyle: "var(--syn-php-enum-case-italic, var(--syn-constant-italic, italic))",
  },
  ".cm-sem-property.cm-sem-static, .cm-sem-property.cm-sem-static *": {
    color: "var(--syn-static-property, var(--syn-property))",
    fontStyle: "var(--syn-static-property-italic, var(--syn-static-italic, italic))",
    fontWeight: "var(--syn-static-property-bold, var(--syn-property-bold, inherit))",
    "--openidea-token-bg": "var(--syn-static-property-bg, initial)",
    textDecoration: "var(--syn-static-property-effect, none)",
    WebkitTextDecoration: "var(--syn-static-property-effect, none)",
    textDecorationThickness: "var(--syn-static-property-effect-thickness, auto)",
  },
  // IntelliJ's Java › Class Fields: unset, a final field keeps its field's style, and a field keeps
  // the Language Defaults instance / static field style.
  ".cm-sem-property.cm-sem-java-instance-field": fallbackStyle("java-instance-field", ["property"]),
  ".cm-sem-property.cm-sem-java-instance-final-field": fallbackStyle("java-instance-final-field", [
    "java-instance-field",
    "property",
  ]),
  ".cm-sem-property.cm-sem-static.cm-sem-java-static-field, .cm-sem-property.cm-sem-static.cm-sem-java-static-field *":
    staticFieldStyle(["java-static-field"]),
  ".cm-sem-property.cm-sem-static.cm-sem-java-constant, .cm-sem-property.cm-sem-static.cm-sem-java-constant *":
    staticFieldStyle(["java-constant", "java-static-field"]),
  ".cm-sem-python-static": { fontStyle: "var(--syn-python-static-italic, normal)" },
  ".cm-sem-mutable": {
    textDecoration: "underline",
    textDecorationColor: "var(--fg-faint)",
    textUnderlineOffset: "3px",
  },
  // Java › Reassigned local variable / parameter (Color Scheme): unset, the variable's own style, underlined.
  ".cm-sem-java-reassigned-local": reassignedStyle("java-reassigned-local", ["variable"]),
  ".cm-sem-java-reassigned-parameter": reassignedStyle("java-reassigned-parameter", ["param", "variable"]),
  ".cm-sem-python-local-variable": semanticStyle("python-local-variable", "variable"),
  ".cm-sem-global.cm-sem-python-global-variable": semanticStyle("python-global-variable", "global"),
  ".cm-sem-python-instance-attribute": semanticStyle("python-instance-attribute", "property"),
  ".cm-sem-python-class-attribute": semanticStyle("python-class-attribute", "property"),
  ".cm-sem-python-constant": semanticStyle("python-constant", "constant"),
  ".cm-sem-python-property": semanticStyle("python-property", "property"),
  ".cm-sem-python-type-parameter": semanticStyle("python-type-parameter", "type"),
  // Deprecation wins over role effects, including static fields.
  ".cm-content .cm-sem-deprecated, .cm-content .cm-sem-deprecated *": { textDecoration: "line-through" },
  // CLion's inactive preprocessor branches (clangd): the unused-code grey, over the syntax colours inside.
  ".cm-content .cm-sem-inactive, .cm-content .cm-sem-inactive *": {
    color: "var(--syn-inactive-code, var(--fg-unused, var(--fg-faint)))",
    fontWeight: "normal",
    fontStyle: "normal",
  },
  // Semantic highlighting: after the base classes so a parameter's colour gives way, and over the
  // syntax highlighter's span inside.
  ...Object.fromEntries(
    Array.from({ length: RAINBOW_COLORS }, (_, i) => [
      `.cm-sem-rainbow-${i + 1}, .cm-sem-rainbow-${i + 1} *`,
      {
        color: `var(--syn-rainbow-${i + 1})`,
        fontWeight: `var(--syn-rainbow-${i + 1}-bold, inherit)`,
        fontStyle: `var(--syn-rainbow-${i + 1}-italic, inherit)`,
      },
    ]),
  ),
  // Java's unterminated string or char literal, over the spans the parser's error recovery left inside.
  ".cm-sem-java-unterminated-string, .cm-sem-java-unterminated-string *": {
    color: "var(--syn-string)",
    fontWeight: "var(--syn-string-bold, normal)",
    fontStyle: "var(--syn-string-italic, normal)",
  },
  // After the semantic classes: the link wraps their (innermost) spans, and its colour must win.
  ".cm-lsp-link *": { color: "var(--link)" },

  ...markdown,
});
