/**
 * Editor look & feel after PyCharm's new UI (Islands): white editor island,
 * right-aligned muted line numbers (caret row darker), a hairline between the
 * gutter and the text, thin VCS bars, fold chevrons on gutter hover, caret
 * row tint across gutter and text. Colours only via tokens; editor-specific
 * ones are read through `--editor-*` locals with fallbacks to the base tokens.
 */
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { BRACKET_COLORS } from "./rainbowBrackets";
import { columnWidth, LINE_INSET, LINE_INSET_VAR } from "./lineInset";
import { GUIDE_COLORS } from "./indentGuides";
import { inlineBackground, inlineFramedFallback, inlineFramedModern } from "./inlineBg";

/** How much of its palette colour a rainbow indent guide takes. */
const RAINBOW_GUIDE_STRENGTH = "55%";

/** How much of its colour a filled indent step (Fill indent levels) takes: faint, under the text. */
const RAINBOW_FILL_STRENGTH = "15%";

/** How much of its colour the filled caret / matched-brace step takes: still a highlight. */
const RAINBOW_FILL_HIGHLIGHT_STRENGTH = "35%";

/**
 * The editor's own I-beam, for Windows: WebView2's GPU compositing drops the inverted (Aero)
 * system pointer once the editor scrolls, leaving a bar that shows on dark text only. This one
 * is drawn rather than inverted — a white bar inside a dark outline — so it reads on either
 * background and does not depend on the compositor (#8458). It is drawn at the size of the
 * system I-beam, 16x20 CSS px, so it matches the pointer the window's other inputs show.
 */
const I_BEAM =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='20' viewBox='0 0 24 32'%3E%3Cpath d='M12 4v24M7 4h10M7 28h10' fill='none' stroke='%23000' stroke-width='5' stroke-linecap='round'/%3E%3Cpath d='M12 4v24M7 4h10M7 28h10' fill='none' stroke='%23fff' stroke-width='2' stroke-linecap='round'/%3E%3C/svg%3E\") 8 10, text";

/** The CSS `cursor` the editor uses on Windows ([`I_BEAM`] with `text` as its fallback). */
export const WINDOWS_TEXT_CURSOR = I_BEAM;

const windowsTextCursor = EditorView.theme({ ".cm-content": { cursor: I_BEAM } });

/** On Windows the editor draws its I-beam ([`I_BEAM`]); elsewhere the system pointer is kept. */
export function textCursorFor(os: string): Extension {
  return os === "windows" ? windowsTextCursor : [];
}

/** The empty lines below the last one in a file's editor; Show virtual space at the bottom has its own. */
export const bottomSpace = EditorView.theme({
  ".cm-content": { paddingBottom: "calc(5 * var(--openidea-editor-line-height, var(--lh-code)))" },
});

/** The `--editor-*` locals of `findStyles`, for the `&` rule. */
export const findLocals = {
  "--editor-search": "var(--bg-search-match, color-mix(in srgb, var(--warning) 30%, transparent))",
  "--editor-search-current": "var(--bg-search-match-current, color-mix(in srgb, var(--warning) 48%, transparent))",
};

const FIND_CURRENT_FRAME = "color-mix(in srgb, var(--editor-search-current) 60%, var(--fg-strong))";

/** Find in file highlights (cm/find.ts), also for viewers with their own theme (diff). */
export const findStyles = {
  ".cm-openidea-findMatch": {
    ...inlineBackground("var(--editor-search)"),
    color: "var(--fg-search-match, inherit)",
    // Its own colour, over the text fill of an identifier highlight around the match.
    WebkitTextFillColor: "currentcolor",
    borderRadius: "2px",
  },
  ".cm-openidea-findExcluded": {
    textDecoration: "line-through",
    textDecorationColor: "var(--fg-muted)",
  },
  ".cm-openidea-findScope": inlineBackground("var(--editor-selection-inactive, var(--bg-editor-selection-inactive))"),
  ".cm-openidea-findMatch-current": {
    ...inlineFramedFallback("var(--editor-search-current)", FIND_CURRENT_FRAME),
    color: "var(--fg-search-match, inherit)",
  },
  "@supports (height: 1lh)": {
    ".cm-openidea-findMatch-current": inlineFramedModern("var(--editor-search-current)", FIND_CURRENT_FRAME),
  },
};

/** Marks colour text with an inherited text fill; widgets inside them keep their own colours. */
export const markWidgetStyles = {
  '.cm-content [contenteditable="false"]': { WebkitTextFillColor: "currentcolor" },
};

/** The caret and Settings › Editor › General › Appearance caret options (`caretExtension`), also for viewers. */
export const caretStyles = {
  ".cm-cursor, .cm-dropCursor": {
    borderLeft: "2px solid var(--caret, var(--fg-strong))",
    marginLeft: "-1px",
  },
  // Use block caret (Settings › Editor › General › Appearance)
  "&.cm-openidea-blockCaret .cm-cursor": {
    borderLeft: "none",
    width: "1ch",
    marginLeft: "0",
    background: "color-mix(in srgb, var(--caret, var(--fg-strong)) 55%, transparent)",
  },
  // Use smooth caret blinking: VS Code–style smooth / phase / expand keyframes; rounded caret.
  "@keyframes cm-blink-smooth": { "0%, 20%": { opacity: 1 }, "60%, 100%": { opacity: 0 } },
  "@keyframes cm-blink-smooth2": { "0%, 20%": { opacity: 1 }, "60%, 100%": { opacity: 0 } },
  "@keyframes cm-blink-phase": { "0%, 20%": { opacity: 1 }, "90%, 100%": { opacity: 0 } },
  "@keyframes cm-blink-phase2": { "0%, 20%": { opacity: 1 }, "90%, 100%": { opacity: 0 } },
  "@keyframes cm-blink-expand": {
    "0%, 20%": { transform: "scaleY(1)" },
    "80%, 100%": { transform: "scaleY(0)" },
  },
  "@keyframes cm-blink-expand2": {
    "0%, 20%": { transform: "scaleY(1)" },
    "80%, 100%": { transform: "scaleY(0)" },
  },
  "&.cm-openidea-caretBlink-smooth.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer": {
    animation: "cm-blink-smooth var(--openidea-caret-blink-period, 500ms) ease-in-out infinite alternate !important",
  },
  "&.cm-openidea-caretBlink-smooth.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer.cm-openidea-blinkAlt":
    {
      animationName: "cm-blink-smooth2 !important",
    },
  "&.cm-openidea-caretBlink-phase.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer": {
    animation: "cm-blink-phase var(--openidea-caret-blink-period, 500ms) ease-in-out infinite alternate !important",
  },
  "&.cm-openidea-caretBlink-phase.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer.cm-openidea-blinkAlt":
    {
      animationName: "cm-blink-phase2 !important",
    },
  "&.cm-openidea-caretBlink-expand.cm-focused > .cm-scroller > .cm-cursorLayer": {
    animation: "none !important",
  },
  "&.cm-openidea-caretBlink-expand.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer > .cm-cursor":
    {
      transformOrigin: "center",
      animation: "cm-blink-expand var(--openidea-caret-blink-period, 500ms) ease-in-out infinite alternate",
    },
  "&.cm-openidea-caretBlink-expand.cm-focused:not(.cm-openidea-scrolling) > .cm-scroller > .cm-cursorLayer.cm-openidea-blinkAlt > .cm-cursor":
    {
      animationName: "cm-blink-expand2",
    },
  "&.cm-openidea-smoothCaretBlink .cm-cursor": { borderRadius: "1px" },
  "&.cm-openidea-smoothCaretBlink.cm-openidea-blockCaret .cm-cursor": { borderRadius: "2px" },
  // Use smooth caret movement: Snappy lands at once and settles, Gliding travels visibly.
  "&.cm-openidea-caretMotion-snappy": { "--openidea-caret-motion": "110ms cubic-bezier(0.16, 1, 0.3, 1)" },
  "&.cm-openidea-caretMotion-gliding": { "--openidea-caret-motion": "180ms cubic-bezier(0.45, 0, 0.25, 1)" },
  ".cm-cursorLayer.cm-openidea-caretGlide > .cm-cursor": {
    transition:
      "left var(--openidea-caret-motion), top var(--openidea-caret-motion), width var(--openidea-caret-motion), height var(--openidea-caret-motion)",
  },
  "@media (prefers-reduced-motion: reduce)": {
    ".cm-cursorLayer.cm-openidea-caretGlide > .cm-cursor": { transition: "none" },
    "&.cm-openidea-caretBlink-expand.cm-focused > .cm-scroller > .cm-cursorLayer > .cm-cursor": { animation: "none" },
  },
  // No blink while the editor scrolls (cm/prefs.ts `caretBlinkPause`); the caret shows solid then.
  "&.cm-openidea-scrolling > .cm-scroller > .cm-cursorLayer, &.cm-openidea-scrolling > .cm-scroller > .cm-cursorLayer > .cm-cursor":
    { animation: "none !important" },
};

export const EDITOR_BRACE = "var(--bg-matched-brace, color-mix(in srgb, var(--accent) 22%, transparent))";

/** Matching-bracket marks (cm/setup.ts `braceMatching`), also for the VCS viewers. */
export const bracketStyles = {
  // IDEA's MATCHED_BRACE_ATTRIBUTES (bold in dark schemes only) and MATCHED_TAG_NAME (never bold).
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    ...inlineBackground("var(--editor-brace)"),
    color: "inherit",
    fontWeight: "var(--matched-brace-weight, var(--fw-code-bold, 700))",
    borderRadius: "1px",
  },
  ".cm-matchingTag, &.cm-focused .cm-matchingTag": {
    ...inlineBackground("var(--bg-matched-tag, var(--editor-brace))"),
    fontWeight: "inherit",
  },
  ".cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket": {
    color: "var(--danger)",
    ...inlineBackground("color-mix(in srgb, var(--danger) 14%, transparent)"),
  },
};

/** The error stripe and scrollbar lane (cm/lanes.ts), also for the VCS viewers. */
export const overviewStyles = {
  // Separate horizontal tracks: 6px error stripe on the left, 10px vertical scrollbar track on the right (#9729).
  "&.cm-openidea-withOverview": { "--cm-overview-width": "16px" },
  ".cm-openidea-overview": {
    position: "absolute",
    top: "0",
    right: "0",
    bottom: "0",
    width: "var(--cm-overview-width)",
    // Minimum-height marks at the end of the file must stay above the horizontal scrollbar.
    overflow: "hidden",
    cursor: "default",
    zIndex: "3",
  },
  ".cm-openidea-overviewMark": {
    position: "absolute",
    left: "1px",
    width: "5px",
    borderRadius: "1px",
    pointerEvents: "auto",
  },
  ".cm-openidea-overviewMark-thin": { left: "2px", width: "3px" },
  ".cm-openidea-overviewMark-full": { left: "0", width: "6px", borderRadius: "0" },
  // The scrollbar thumb wins over the marks under it (cm/lanes.ts, #752).
  ".cm-openidea-overview-onThumb .cm-openidea-overviewMark": { pointerEvents: "none" },
  // The lane owns the scrollbar and its thumb (cm/lanes.ts): the native one is hidden so a press
  // on the scrollbar can never reach the text layer and start a text selection.
  "&.cm-openidea-withOverview .cm-scroller::-webkit-scrollbar:vertical": { width: "0" },
  ".cm-openidea-overviewThumb": {
    position: "absolute",
    top: "0",
    right: "2px",
    width: "6px",
    borderRadius: "3px",
    background: "var(--scrollbar-thumb)",
    pointerEvents: "auto",
    cursor: "default",
    zIndex: "1",
    willChange: "transform",
  },
  ".cm-openidea-overview-onThumb .cm-openidea-overviewThumb": { background: "var(--scrollbar-thumb-hover)" },
  ".cm-openidea-overviewCaret": {
    position: "absolute",
    left: "1px",
    width: "5px",
    height: "2px",
    pointerEvents: "none",
    background: "color-mix(in srgb, var(--fg) 30%, transparent)",
  },
};

export const openideaTheme = EditorView.theme({
  // Not on "&": the tooltip container in `body` carries the theme classes too.
  "&.cm-editor": { height: "100%" },
  "&": {
    backgroundColor: "var(--bg-editor, var(--bg-island, var(--bg-app)))",
    color: "var(--fg-editor, var(--fg))",
    "--editor-line-number": "var(--fg-line-number, var(--fg-gutter))",
    "--editor-line-number-current": "var(--fg-line-number-current, var(--fg-muted))",
    "--editor-gutter-border": "var(--border-gutter, var(--border))",
    "--editor-caret-row": "var(--bg-current-line)",
    "--editor-selection": "var(--bg-editor-selection, color-mix(in srgb, var(--accent) 24%, transparent))",
    "--editor-selection-inactive":
      "var(--bg-editor-selection-inactive, color-mix(in srgb, var(--accent) 14%, transparent))",
    "--editor-indent-guide": "var(--border-indent-guide, var(--border))",
    "--openidea-guide": "linear-gradient(var(--editor-indent-guide), var(--editor-indent-guide))",
    // The guide the caret is on (IDEA's Selected indent guide).
    "--editor-indent-guide-active": "var(--border-indent-guide-active, var(--editor-indent-guide))",
    "--openidea-guide-active": "linear-gradient(var(--editor-indent-guide-active), var(--editor-indent-guide-active))",
    // The guide of the block whose braces match at the caret (IDEA's Matched braces indent guide).
    "--editor-indent-guide-brace":
      "var(--border-indent-guide-brace, var(--bg-matched-brace, var(--editor-indent-guide-active)))",
    "--openidea-guide-brace": "linear-gradient(var(--editor-indent-guide-brace), var(--editor-indent-guide-brace))",
    // Rainbow indent guides: one image per depth, so they follow the colour scheme. The
    // palettes are text colours; guides take them at half strength so they stay chrome.
    ...Object.fromEntries(
      Array.from({ length: GUIDE_COLORS }, (_, i) => {
        const color = `color-mix(in srgb, var(--syn-rainbow-${i + 1}, var(--editor-indent-guide)) ${RAINBOW_GUIDE_STRENGTH}, transparent)`;
        return [`--openidea-guide-${i + 1}`, `linear-gradient(${color}, ${color})`];
      }),
    ),
    // A rainbow guide of a bracket block takes its bracket's colour (rainbow brackets).
    ...Object.fromEntries(
      Array.from({ length: BRACKET_COLORS }, (_, i) => {
        const color = `color-mix(in srgb, var(--syn-bracket-${i + 1}, var(--editor-indent-guide)) ${RAINBOW_GUIDE_STRENGTH}, transparent)`;
        return [`--openidea-guide-bracket-${i + 1}`, `linear-gradient(${color}, ${color})`];
      }),
    ),
    // Fill indent levels: the same tokens as wide, fainter stripes (indentGuides.ts sets the
    // stripe width via --openidea-guide-sizes), so selection, search matches and the caret
    // row stay readable on top.
    ...Object.fromEntries(
      Array.from({ length: GUIDE_COLORS }, (_, i) => {
        const color = `color-mix(in srgb, var(--syn-rainbow-${i + 1}, var(--editor-indent-guide)) ${RAINBOW_FILL_STRENGTH}, transparent)`;
        return [`--openidea-guide-fill-${i + 1}`, `linear-gradient(${color}, ${color})`];
      }),
    ),
    ...Object.fromEntries(
      Array.from({ length: BRACKET_COLORS }, (_, i) => {
        const color = `color-mix(in srgb, var(--syn-bracket-${i + 1}, var(--editor-indent-guide)) ${RAINBOW_FILL_STRENGTH}, transparent)`;
        return [`--openidea-guide-fill-bracket-${i + 1}`, `linear-gradient(${color}, ${color})`];
      }),
    ),
    "--openidea-guide-fill-active": `linear-gradient(color-mix(in srgb, var(--editor-indent-guide-active) ${RAINBOW_FILL_HIGHLIGHT_STRENGTH}, transparent), color-mix(in srgb, var(--editor-indent-guide-active) ${RAINBOW_FILL_HIGHLIGHT_STRENGTH}, transparent))`,
    "--openidea-guide-fill-brace": `linear-gradient(color-mix(in srgb, var(--editor-indent-guide-brace) ${RAINBOW_FILL_HIGHLIGHT_STRENGTH}, transparent), color-mix(in srgb, var(--editor-indent-guide-brace) ${RAINBOW_FILL_HIGHLIGHT_STRENGTH}, transparent))`,
    ...findLocals,
    "--editor-brace": EDITOR_BRACE,
    "--editor-fold-chip": "var(--bg-fold-placeholder, color-mix(in srgb, var(--fg-muted) 14%, transparent))",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller, .cm-openidea-sticky, .cm-openidea-scopeContext": {
    fontFamily: "var(--openidea-editor-font, var(--font-mono))",
    fontWeight: "var(--fw-code, 400)",
    fontSize: "var(--openidea-editor-font-size, var(--fs-code))",
    lineHeight: "var(--openidea-editor-line-height, var(--lh-code))",
    letterSpacing: "var(--openidea-editor-letter-spacing, 0px)",
  },
  // Paint the editor's opaque background onto the composited scroll layer so Chromium/WebView2 keeps LCD subpixel text.
  // No horizontal bounce: it pulls the gutter away from the edge.
  ".cm-scroller": { overscrollBehavior: "none contain", backgroundColor: "inherit" },
  // Only macOS bounces at the top and bottom. WebView2 can leave the text drawn at the bounced
  // offset, below where clicks land (#13794).
  ":root:not([data-os='macos']) & .cm-scroller": { overscrollBehavior: "none" },
  ".cm-content": {
    // no top padding: the first line starts at the top edge, as in IDEA, and so does its selection
    padding: "0 0 8px 0",
    caretColor: "var(--caret, var(--fg-strong))",
    cursor: "text",
  },
  // CodeMirror's baseline-aligned 1em caret buffer can stretch tight lines. The buffer
  // and the line-end anchors both need a full row for caret measurements.
  ".cm-widgetBuffer": { verticalAlign: "top", height: "1lh" },
  // The right side also leaves room for the floating corner widgets (core/cm/cornerInset.ts).
  // Direct child path only so nested TextFields inside `.cm-lineInlay` widgets (e.g. inline PR
  // review comments) do not inherit the host editor's line padding or corner inset (#10221).
  "> .cm-scroller > .cm-content > .cm-line": {
    [LINE_INSET_VAR]: `${LINE_INSET}px`,
    padding: `0 calc(16px + var(--cm-corner-inset, 0px)) 0 var(${LINE_INSET_VAR})`,
  },
  ...caretStyles,
  "&.cm-openidea-methodSeparators .cm-openidea-methodSeparator": {
    boxShadow: "inset 0 1px 0 var(--border-method-separator, var(--border))",
  },
  "&.cm-openidea-hideGutter-run .cm-openidea-gutter-run, &.cm-openidea-hideGutter-bookmarks .cm-openidea-bookmarks, &.cm-openidea-hideGutter-colors .cm-openidea-gutter-colors":
    {
      display: "none !important",
    },
  // Inheritance markers share one gutter: each group hides its own icons.
  "&.cm-openidea-hideGutter-inheritors :is(.cm-openidea-lineMarker-implemented, .cm-openidea-lineMarker-overridden), &.cm-openidea-hideGutter-supers :is(.cm-openidea-lineMarker-implementing, .cm-openidea-lineMarker-overriding)":
    { display: "none" },
  // Distraction Free Mode: no gutter; the text column (n chars + line padding) is centred.
  "&.cm-openidea-distractionFree": {
    "--openidea-df-width": `calc(${columnWidth("var(--openidea-df-columns, 80)")} + ${16 + LINE_INSET}px)`,
  },
  "&.cm-openidea-distractionFree .cm-gutters": { display: "none" },
  "&.cm-openidea-distractionFree .cm-content": {
    marginInlineStart: "max(0px, calc((100% - var(--openidea-df-width)) / 2))",
  },
  "&.cm-openidea-distractionFree .cm-content.cm-lineWrapping": { maxWidth: "var(--openidea-df-width)" },
  ".cm-fat-cursor": { background: "color-mix(in srgb, var(--caret, var(--fg-strong)) 45%, transparent)" },
  ".cm-selectionBackground": { background: "var(--editor-selection-inactive)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "var(--editor-selection)",
  },
  // Row backgrounds go on a pseudo-element under the selection layer: on the line itself they would hide it.
  ".cm-activeLine": { backgroundColor: "transparent", "--openidea-line-bg": "var(--editor-caret-row)" },
  ".cm-activeLine, .cm-openidea-lineBg": { position: "relative" },
  ".cm-activeLine::before, .cm-openidea-lineBg::before": {
    content: '""',
    position: "absolute",
    inset: "0",
    zIndex: "-1000",
    background: "var(--openidea-line-bg)",
    pointerEvents: "none",
  },
  ".cm-selectionMatch": inlineBackground(
    "var(--bg-identifier-under-caret, color-mix(in srgb, var(--fg) 9%, transparent))",
  ),
  // IDEA paints these with IDENTIFIER_UNDER_CARET_ATTRIBUTES, except the selection itself.
  ".cm-selectionMatch:not(.cm-selectionMatch-main)": { WebkitTextFillColor: "var(--fg-identifier-under-caret)" },
  ...bracketStyles,
  ".cm-specialChar": { color: "var(--danger)" },

  // Gutter: numbers | VCS bar | fold chevrons | hairline
  ".cm-gutters, .cm-openidea-stickyGutter": {
    cursor: "default",
    letterSpacing: "0px",
    backgroundColor: "var(--bg-editor-gutter, var(--bg-editor, var(--bg-island, var(--bg-app))))",
    color: "var(--editor-line-number)",
    border: "none",
    borderRight: "1px solid var(--editor-gutter-border)",
    WebkitUserSelect: "none",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement, .cm-openidea-stickyNumber": {
    minWidth: "calc(max(16px, var(--openidea-editor-font-size, var(--fs-code))) + var(--space-2))",
    paddingInline: "var(--space-1)",
    fontSize: "max(1px, calc(var(--openidea-editor-font-size, var(--fs-code)) - 1px))",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--editor-caret-row)" },
  ".cm-lineNumbers .cm-activeLineGutter": { color: "var(--editor-line-number-current)" },
  ".cm-openidea-lane": { width: "4px" },
  ".cm-openidea-lane .cm-gutterElement": { padding: "0", position: "relative" },
  ".cm-openidea-laneBar": {
    position: "absolute",
    top: "0",
    bottom: "0",
    left: "0",
    width: "3px",
    borderRadius: "0 1px 1px 0",
    background: "var(--lane-color)",
  },
  ".cm-openidea-laneDeleted": {
    position: "absolute",
    left: "-4px",
    top: "-6px",
    width: "12px",
    height: "12px",
    zIndex: "1",
  },
  ".cm-openidea-laneDeleted::after": {
    content: '""',
    position: "absolute",
    left: "4px",
    top: "3px",
    width: "0",
    height: "0",
    borderTop: "3px solid transparent",
    borderBottom: "3px solid transparent",
    borderLeft: "6px solid var(--lane-color)",
  },
  ".cm-foldGutter": { width: "16px" },
  ".cm-foldGutter .cm-gutterElement": {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--fg-fold-marker, var(--fg-gutter))",
    transition: "opacity var(--dur-fast) var(--ease)",
  },
  ".cm-foldGutter .cm-openidea-foldOpen, .cm-foldGutter .cm-openidea-foldClosed": { display: "inline-flex" },
  ".cm-foldGutter .cm-openidea-foldOnHover": { opacity: "0" },
  ".cm-foldGutter button": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: "100%",
    flex: "1",
    minWidth: "0",
    padding: "0",
    border: "none",
    background: "none",
    color: "inherit",
  },
  ".cm-foldGutter button svg": { maxWidth: "100%" },
  ".cm-openidea-foldBottom svg": { transform: "rotate(180deg)" },
  ".cm-gutters:hover .cm-foldGutter .cm-openidea-foldOnHover": { opacity: "1" },
  ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--fg-secondary)" },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--editor-fold-chip)",
    border: "none",
    color: "var(--fg-muted)",
    borderRadius: "var(--radius-small)",
    padding: "0 5px",
    margin: "0 2px",
    cursor: "default",
  },
  ".cm-foldPlaceholder.cm-foldCompact": { color: "var(--fg-editor)", padding: "0", margin: "0" },
  ".cm-foldPlaceholder:hover": { backgroundColor: "color-mix(in srgb, var(--fg-muted) 24%, transparent)" },

  // Indent guides (cm/indentGuides.ts): one 1px strip per guide, positioned per guide.
  // Above the text so a selection, or a mark's background, never covers part of a guide.
  ".cm-openidea-guides, .cm-openidea-guidesOn .cm-openidea-lens": { position: "relative" },
  ".cm-openidea-guides::after, .cm-openidea-guidesOn .cm-openidea-lens::after": {
    content: '""',
    position: "absolute",
    inset: "0",
    pointerEvents: "none",
    backgroundImage: "var(--openidea-guide-images, none)",
    backgroundPosition: "var(--openidea-guide-positions, 0 0)",
    // 1px strips per guide; Fill indent levels widens them via --openidea-guide-sizes.
    backgroundSize: "var(--openidea-guide-sizes, 1px 100%)",
    backgroundRepeat: "no-repeat",
  },
  // Filled steps are wide, so they go with the row backgrounds, under the selection layer:
  // a selection, a search match and the caret row keep their own colours across the indentation.
  ".cm-openidea-guidesFill .cm-openidea-guides::after, .cm-openidea-guidesFill .cm-openidea-lens::after": {
    zIndex: "-1000",
  },

  // Rainbow brackets (cm/rainbowBrackets.ts); `*` too: the syntax highlighter's span sits inside and would win.
  ...Object.fromEntries(
    Array.from({ length: BRACKET_COLORS }, (_, i) => [
      `.cm-rainbow-bracket-${i + 1}, .cm-rainbow-bracket-${i + 1} *`,
      {
        color: `var(--syn-bracket-${i + 1})`,
        fontWeight: `var(--syn-bracket-${i + 1}-bold, inherit)`,
        fontStyle: `var(--syn-bracket-${i + 1}-italic, inherit)`,
      },
    ]),
  ),
  ".cm-rainbow-bracket-unmatched, .cm-rainbow-bracket-unmatched *": { color: "var(--syn-invalid)" },

  // Whitespace rendering
  ".cm-highlightSpace": {
    backgroundImage: "radial-gradient(circle at 50% 55%, var(--fg-whitespace, var(--fg-faint)) 11%, transparent 12%)",
    backgroundPosition: "center",
  },
  ".cm-highlightTab": { backgroundImage: "none", position: "relative" },
  ".cm-highlightTab::before": {
    content: '"→"',
    position: "absolute",
    left: "0",
    color: "var(--fg-whitespace, var(--fg-faint))",
    pointerEvents: "none",
  },

  // Find in file (cm/find.ts)
  ...findStyles,
  ...markWidgetStyles,
  // Find in Files preview matches (search/find/parts.tsx)
  ".cm-openidea-searchResult": inlineBackground("var(--bg-search-result)"),

  // Overlays
  ".cm-tooltip": {
    // Natural width, so a measurement taken while squeezed is not fed back (#1188).
    width: "max-content",
    maxWidth: "100%",
    backgroundColor: "var(--glass-popup-tint, var(--bg-popup))",
    WebkitBackdropFilter: "var(--glass-popup-backdrop, none)",
    backdropFilter: "var(--glass-popup-backdrop, none)",
    color: "var(--fg)",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
  },
  // Near the window edge CodeMirror caps the hover host's height; its sections then shrink and
  // scroll inside the popup instead of running past its border. Content tooltips still carry
  // their own `max-height` + `overflow` for the space they get when not squeezed.
  ".cm-tooltip.cm-tooltip-hover": { display: "flex", flexDirection: "column" },
  ".cm-tooltip-hover > .cm-tooltip-section": { minHeight: 0, flexShrink: 1 },
  // CodeMirror's light base theme hardcodes a `#bbb` top border here; stacked sections
  // separate with the popup border, like every other divider in the app.
  ".cm-tooltip-hover > .cm-tooltip-section:not(:first-child)": { borderTop: "1px solid var(--border-popup)" },
  ".cm-tooltip .cm-tooltip-arrow:before": {
    borderTopColor: "var(--border-popup)",
    borderBottomColor: "var(--border-popup)",
  },
  ".cm-tooltip .cm-tooltip-arrow:after": {
    borderTopColor: "var(--glass-popup-tint, var(--bg-popup))",
    borderBottomColor: "var(--glass-popup-tint, var(--bg-popup))",
  },
  ".cm-panels": { backgroundColor: "var(--bg-elev)", color: "var(--fg)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },

  ...overviewStyles,

  // Sticky lines (cm/stickyScroll.ts)
  ".cm-openidea-stickyLayer": {
    position: "absolute",
    top: "0",
    left: "0",
    // Over the gutter (200), which the rows cover too.
    zIndex: "201",
    userSelect: "none",
  },
  ".cm-openidea-stickyScope": { position: "absolute", left: "0", pointerEvents: "none" },
  ".cm-openidea-sticky": {
    position: "sticky",
    left: "0",
    boxSizing: "border-box",
    backgroundColor: "var(--bg-editor, var(--bg-island, var(--bg-app)))",
    overflow: "hidden",
    cursor: "default",
    pointerEvents: "auto",
  },
  ".cm-openidea-sticky[data-edge]": {
    boxShadow:
      "0 1px 0 var(--editor-gutter-border), 0 3px 6px -2px color-mix(in srgb, var(--fg-strong) 12%, transparent)",
  },
  ".cm-openidea-stickyLine": { display: "flex", whiteSpace: "pre" },
  ".cm-openidea-stickyLine:hover": { backgroundColor: "var(--editor-caret-row)" },
  ".cm-openidea-stickyGutter": { flex: "none", boxSizing: "border-box" },
  ".cm-openidea-stickyNumber": {
    display: "block",
    boxSizing: "border-box",
  },
  ".cm-openidea-stickyText": { flex: "1", overflow: "hidden", position: "relative" },
  ".cm-openidea-stickyInner": { position: "relative" },
  ".cm-openidea-scopeContext": {
    position: "absolute",
    zIndex: "3",
    boxSizing: "border-box",
    width: "max-content",
    overflow: "hidden",
    pointerEvents: "none",
    backgroundColor: "var(--glass-popup-tint, var(--bg-popup))",
    WebkitBackdropFilter: "var(--glass-popup-backdrop, none)",
    backdropFilter: "var(--glass-popup-backdrop, none)",
    border: "1px solid var(--border-popup)",
    borderRadius: "var(--radius-popup)",
    boxShadow: "var(--shadow-popup)",
    padding: "var(--space-0-5) var(--space-2) var(--space-0-5) 0",
  },
  ".cm-openidea-scopeLine": { display: "flex", whiteSpace: "pre" },
  ".cm-openidea-scopeCode": { minWidth: "0", overflow: "hidden", textOverflow: "ellipsis" },
  // The selection on a pinned line, under its text (as the selection layer in the editor).
  ".cm-openidea-stickySelection": {
    position: "absolute",
    top: "0",
    bottom: "0",
    background: "var(--editor-selection-inactive)",
    pointerEvents: "none",
  },
  "&.cm-focused .cm-openidea-stickySelection": { background: "var(--editor-selection)" },

  // Soft-wrap: continuation rows indent slightly, like IDEA's wrap sign column.
  "&.cm-lineWrapping .cm-line, .cm-lineWrapping .cm-line": {
    paddingRight: "calc(24px + var(--cm-corner-inset, 0px))",
  },
  // The wrapped-part indent is a negative `text-indent` on the line (prefs.ts). Widgets inherit
  // it, and a block-level box inside one (the inline blame, a line-end hint) would start its
  // text that many columns to the left, over the code.
  ".cm-line [contenteditable='false']": { textIndent: "0" },
});
