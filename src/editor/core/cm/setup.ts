/**
 * The base extension set of every text editor, with compartments for the
 * parts that change at runtime (language, settings, contributions).
 */
import { Compartment, EditorState, Facet, Prec, type StateEffect, type Extension, type Range } from "@codemirror/state";
import { touchReadMode } from "./touchReadMode";
import { readOnlyHintExtension } from "./readOnlyHint";
import {
  Decoration,
  EditorView,
  dropCursor,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  tooltips,
} from "@codemirror/view";
import {
  bracketMatching,
  indentOnInput,
  indentUnit,
  type LanguageSupport,
  type MatchResult,
} from "@codemirror/language";
import { history, indentWithTab } from "@codemirror/commands";
import { closeBrackets } from "@codemirror/autocomplete";
import type { EditorConfigProps } from "@/bindings";
import type { EditorSettings } from "@/platform/ipc";
import { editorPrefs, lineCommentStyleFor, type EditorExtras } from "@/platform/editorSettings";
import { usePlatform } from "@/platform/platformInfo";
import { editorContributions, HEAVY_LIMIT, type EditorContribution, type EditorDocContext } from "@/editor/api";
import { distractionFreeWidth, isDistractionFree } from "@/workbench/distractionFree";
import { boundedSyntaxHighlighting } from "./boundedHighlighting";
import { bottomSpace, openideaTheme, textCursorFor } from "./theme";
import { caretRowHighlight } from "./caretRow";
import { selectionMatches } from "./selectionMatches";
import { changeLane, overviewLane } from "./lanes";
import { cornerInset } from "./cornerInset";
import { foldingExtension } from "./folding";
import { syntaxHighlightField } from "./syntaxHighlight";
import { highlightingLevelField } from "./localAppearance";
import { indentGuides, rainbowIndentGuides, rainbowIndentGuidesFill } from "./indentGuides";
import { rainbowBrackets } from "./rainbowBrackets";
import { scopeContext } from "./scopeContext";
import { stickyMaxLines, stickyScroll } from "./stickyScroll";
import { findExtension } from "./find";
import { codeLensExtension } from "./codeLens";
import { iconAreaExtension } from "./iconArea";
import { documentLanguage, renderedDocsExtension } from "./renderedDocs";
import {
  caretExtension,
  effectiveAppearance,
  fontZoom,
  localAppearanceField,
  methodLinesField,
  prefsExtension,
  codeSoftWraps,
  softWrapActive,
  type LocalAppearanceOverride,
} from "./prefs";
import { jsxCodeComments } from "./comments";
import { bracketSyntax, commentTokens } from "./languages";
import { multiCaretMouse } from "./multiCaret";
import { columnModeExtension } from "./columnMode";
import { bracketBlockSelect } from "./bracketBlockSelect";
import { visibleGoalColumns } from "./verticalMotion";
import { deletePairBackward, tabKeymap } from "./smartKeys";
import { joinBraceReformat } from "./reformatOnBrace";
import { saveCleanupHistory } from "./saveCleanupHistory";
import { editorBaseKeymap } from "./baseKeymap";
import { recordedInput } from "./inputRecorder";
import { occurrenceSearch } from "./editing";
import { gutterLineDrag } from "./gutterDrag";
import { overwriteField } from "./overwrite";
import { imeSyllableSpaces } from "./imeCommit";
import { stickySelectionField } from "./stickySelection";
import { horizontalScrollHold } from "./horizontalScrollHold";
import { shownLineNumbers } from "./lineNumberOptions";
import { lineNumberMarkersOnly, relativeLineNumbers } from "./relativeLineNumbers";
import { clipboardDocumentPath, clipboardFilesExtension } from "./clipboard";
import { primarySelectionYield } from "./primarySelection";
import { zeroWidthJoiners } from "./joiners";
import { longLineGuard } from "./longLineGuard";
import type { LanguageInfo } from "../backend";
import { tx } from "@/platform/i18n";

export const compartments = {
  language: new Compartment(),
  comments: new Compartment(),
  indent: new Compartment(),
  readOnly: new Compartment(),
  wrap: new Compartment(),
  sticky: new Compartment(),
  font: new Compartment(),
  heavy: new Compartment(),
  contributions: new Compartment(),
  lineNumbers: new Compartment(),
  folding: new Compartment(),
  caret: new Compartment(),
  prefs: new Compartment(),
  distractionFree: new Compartment(),
  /** The lezer highlighter, so the None highlighting level can take all syntax colouring out. */
  highlighting: new Compartment(),
};

/** Editor-group settings of an `editor` settings object (validated, with defaults). */
export function prefsOf(settings: EditorSettings | undefined): EditorExtras {
  return editorPrefs({ editor: settings });
}

export interface EffectiveIndent {
  tabSize: number;
  insertSpaces: boolean;
  /** Indent width when it differs from the tab size (Code Style › Indent). */
  indentSize?: number;
}

/** Max characters inspected per line during indent detection (avoids copying multi-MB lines). */
const DETECT_INDENT_LINE_PREFIX = 256;

/** Indentation found in a file's text (Detect and use existing file indents for editing). */
export function detectIndent(text: string): { insertSpaces: boolean; size?: number } | null {
  let tabs = 0;
  let spaces = 0;
  const deltas = new Map<number, number>();
  let prev = 0;
  let n = 0;
  let start = 0;
  for (let scanned = 0; scanned < 4000 && start <= text.length; scanned++) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const lineLen = end - start;
    const sample = text.slice(start, start + Math.min(lineLen, DETECT_INDENT_LINE_PREFIX));
    start = nl === -1 ? text.length + 1 : nl + 1;
    if (lineLen <= DETECT_INDENT_LINE_PREFIX && !sample.trim()) continue;
    let i = 0;
    let hasTab = false;
    while (i < sample.length) {
      const ch = sample.charCodeAt(i);
      if (ch === 9) hasTab = true;
      else if (ch !== 32) break;
      i++;
    }
    n++;
    if (i > 0 && sample.charCodeAt(0) === 9) tabs++;
    else if (i >= 2) spaces++;
    if (!hasTab) {
      const d = i - prev;
      if (d >= 2 && d <= 8) deltas.set(d, (deltas.get(d) ?? 0) + 1);
      prev = i;
    }
  }
  if (n < 2 || (tabs === 0 && spaces === 0)) return null;
  if (tabs > spaces) return { insertSpaces: false };
  let best: number | undefined;
  for (const [d, c] of deltas)
    if (best === undefined || c > deltas.get(best)! || (c === deltas.get(best)! && d < best)) best = d;
  return { insertSpaces: true, size: best };
}

/**
 * Indentation: `.editorconfig` first (when EditorConfig support is on), then the
 * file's detected indents, then Code Style (per-language override, language
 * definition, defaults).
 */
export function effectiveIndent(
  settings: EditorSettings | undefined,
  info: LanguageInfo | undefined,
  editorconfig?: EditorConfigProps | null,
  detected?: { insertSpaces: boolean; size?: number } | null,
): EffectiveIndent {
  const prefs = prefsOf(settings);
  const lang = info ? prefs.codeStyle.languages[info.id] : undefined;
  const fallback = info?.indent
    ? { tabSize: info.indent.tabSize, insertSpaces: info.indent.insertSpaces }
    : { tabSize: settings?.tabSize ?? 4, insertSpaces: settings?.insertSpaces ?? true };
  let base: EffectiveIndent = {
    tabSize: lang?.tabSize ?? fallback.tabSize,
    insertSpaces: lang?.useTab !== undefined ? !lang.useTab : fallback.insertSpaces,
  };
  const indentSize = lang?.indent;
  if (indentSize !== undefined && indentSize !== base.tabSize) base.indentSize = indentSize;
  if (detected && prefs.codeStyle.detectIndents) {
    base = detected.insertSpaces
      ? { tabSize: detected.size ?? base.indentSize ?? base.tabSize, insertSpaces: true }
      : { tabSize: base.tabSize, insertSpaces: false };
  }
  if (!editorconfig || !prefs.codeStyle.editorconfig) return base;
  return {
    tabSize: editorconfig.indentSize ?? editorconfig.tabWidth ?? base.tabSize,
    insertSpaces: editorconfig.indentStyle ? editorconfig.indentStyle === "space" : base.insertSpaces,
  };
}

/** Hard wrap column of a language (Code Style override, else General). */
export function hardWrapAt(settings: EditorSettings | undefined, info: LanguageInfo | undefined): number {
  const style = prefsOf(settings).codeStyle;
  return (info && style.languages[info.id]?.hardWrapAt) || style.hardWrapAt;
}

/** `format`: the indent Reformat Code asks for (see `formatIndentFacet`); `null` keeps the editor's. */
export function indentExtension(indent: EffectiveIndent, format: EffectiveIndent | null = null): Extension {
  return [
    formatIndentFacet.of(format),
    EditorState.tabSize.of(indent.tabSize),
    indentUnit.of(indent.insertSpaces ? " ".repeat(Math.max(1, indent.indentSize ?? indent.tabSize)) : "\t"),
  ];
}

/**
 * Indentation explicit reformat requests use: the Code Style without the file's
 * detected indents (detection affects editing, reformatting uses the configured
 * style, as in IDEA), or the indent chosen for the file in the status bar.
 * Unset (editors outside a document model), formatting keeps the editor's indent.
 */
export const formatIndentFacet = Facet.define<EffectiveIndent | null>({
  combine: (values) => [values.find((v) => v !== null) ?? null],
});

/**
 * The size and line height a view's font zoom (`fontZoom`) adds to. The font itself, ligatures
 * included, is the root's (`editorFontVars`, `data-ligatures`), which every view inherits.
 */
export function fontExtension(settings: EditorSettings | undefined): Extension {
  const vars: string[] = [];
  if (settings?.fontSize) vars.push(`--openidea-editor-base-size: ${settings.fontSize}px`);
  if (settings?.lineHeight) vars.push(`--openidea-editor-base-line: ${settings.lineHeight}px`);
  return vars.length ? EditorView.editorAttributes.of({ style: vars.join("; ") }) : [];
}

export function readOnlyExtension(readOnly: boolean): Extension {
  // Like IDEA: the caret stays visible and text can be selected/copied, but every edit
  // attempt is refused (commands and the DOM observer both check state.readOnly) and
  // reported with a "File is read-only" balloon above the caret. Do not set
  // EditorView.editable.of(false): that hides the caret and makes the view unfocusable.
  return readOnly ? [EditorState.readOnly.of(true), readOnlyHintExtension] : [];
}

/** Soft wraps per settings (file patterns), unless toggled for the file (`override`). */
export function wrapExtension(
  settings: EditorSettings | undefined,
  path: string,
  override?: boolean | null,
): Extension {
  const prefs = prefsOf(settings);
  return codeSoftWraps(override ?? softWrapActive(settings?.softWrap, prefs, path), prefs.general.softWrapIndent);
}

export function stickyExtension(settings: EditorSettings | undefined, language: string): Extension {
  const { stickyLinesMax, stickyLinesDisabledLanguages } = prefsOf(settings).codeEditing;
  return settings?.stickyScroll === false || isDistractionFree() || stickyLinesDisabledLanguages.includes(language)
    ? []
    : [stickyScroll, stickyMaxLines.of(stickyLinesMax)];
}

const matchingBracket = Decoration.mark({ class: "cm-matchingBracket" });
const matchingTag = Decoration.mark({ class: "cm-matchingBracket cm-matchingTag" });
const nonmatchingBracket = Decoration.mark({ class: "cm-nonmatchingBracket" });

/** Like the default, but matched tag names (HTML / XML / JSX) get their own mark, as IDEA's MATCHED_TAG_NAME. */
function renderMatch(match: MatchResult, state: EditorState): readonly Range<Decoration>[] {
  const mark = (from: number, to: number) =>
    !match.matched ? nonmatchingBracket : /^[()[\]{}]$/.test(state.sliceDoc(from, to)) ? matchingBracket : matchingTag;
  const out = [mark(match.start.from, match.start.to).range(match.start.from, match.start.to)];
  if (match.end) out.push(mark(match.end.from, match.end.to).range(match.end.from, match.end.to));
  return out;
}

/** Matching-bracket highlight alone, for panes that lack the editor's scope preview (VCS viewers). */
export const braceMatching: Extension = bracketMatching({ renderMatch });

export function heavyExtension(
  docLength: number,
  settings?: EditorSettings,
  appearanceOverride?: LocalAppearanceOverride | null,
): Extension {
  if (docLength > HEAVY_LIMIT) return [];
  const prefs = prefsOf(settings);
  const appearance = effectiveAppearance(prefs, settings?.showWhitespace, appearanceOverride);
  return [
    prefs.codeEditing.highlightBraces ? [braceMatching, scopeContext] : [],
    appearance.indentGuides
      ? prefs.appearance.rainbowIndentGuides
        ? prefs.appearance.rainbowIndentGuidesFill
          ? rainbowIndentGuidesFill
          : rainbowIndentGuides
        : indentGuides
      : [],
    prefs.rainbowBrackets
      ? rainbowBrackets({ ...prefs.rainbowBracketKinds, colors: prefs.rainbowBracketColors, syntax: bracketSyntax() })
      : [],
    prefs.codeEditing.highlightSelection ? selectionMatches({ minSelectionLength: 2, maxMatches: 500 }) : [],
  ];
}

export function lineNumbersExtension(settings: EditorSettings | undefined, override?: boolean | null): Extension {
  const a = shownLineNumbers(prefsOf(settings).appearance);
  if (isDistractionFree()) return [];
  if (!(override ?? a.lineNumbers)) return lineNumberMarkersOnly();
  return a.lineNumberMode === "relative" || a.lineNumberMode === "hybrid"
    ? relativeLineNumbers(a.lineNumberMode === "hybrid")
    : lineNumbers();
}

/**
 * Distraction Free Mode: no gutter, text column centred at the configured
 * width (see `cm-openidea-distractionFree` in theme.ts).
 */
export function distractionFreeExtension(
  settings: EditorSettings | undefined,
  active = isDistractionFree(),
): Extension {
  if (!active) return [];
  const columns = distractionFreeWidth(prefsOf(settings).appearance.distractionFreeWidth);
  return EditorView.editorAttributes.of({
    class: "cm-openidea-distractionFree",
    style: `--openidea-df-columns: ${columns}`,
  });
}

export function foldingFor(settings: EditorSettings | undefined): Extension {
  const { showOutline, outlineVisibility, showBottomArrows } = prefsOf(settings).folding;
  return foldingExtension(showOutline, outlineVisibility, showBottomArrows);
}

export function caretFor(settings: EditorSettings | undefined): Extension {
  return caretExtension(prefsOf(settings));
}

export function prefsFor(o: {
  settings: EditorSettings | undefined;
  path: string;
  info: LanguageInfo | undefined;
  readOnly: boolean;
  renderedDocsOverride?: boolean | null;
  appearanceOverride?: LocalAppearanceOverride | null;
}): Extension {
  return prefsExtension({
    prefs: prefsOf(o.settings),
    path: o.path,
    renderedDocsOverride: o.renderedDocsOverride,
    appearanceOverride: o.appearanceOverride,
    showWhitespace: o.settings?.showWhitespace,
    hardWrapAt: hardWrapAt(o.settings, o.info),
    readOnly: o.readOnly,
    distractionFree: isDistractionFree(),
    language: o.info?.id,
    commentStyle: lineCommentStyleFor(prefsOf(o.settings), o.info?.id),
  });
}

export interface AppearanceOptions {
  settings: EditorSettings | undefined;
  path: string;
  info: LanguageInfo | undefined;
  readOnly: boolean;
  docLength: number;
  appearanceOverride?: LocalAppearanceOverride | null;
  renderedDocsOverride?: boolean | null;
}

/** The single reconfiguration path for all four active-editor appearance overrides. */
export function appearanceEffects(o: AppearanceOptions): StateEffect<unknown>[] {
  return [
    compartments.lineNumbers.reconfigure(lineNumbersExtension(o.settings, o.appearanceOverride?.lineNumbers)),
    compartments.heavy.reconfigure(heavyExtension(o.docLength, o.settings, o.appearanceOverride)),
    compartments.prefs.reconfigure(
      prefsFor({
        settings: o.settings,
        path: o.path,
        info: o.info,
        readOnly: o.readOnly,
        appearanceOverride: o.appearanceOverride,
        renderedDocsOverride: o.renderedDocsOverride,
      }),
    ),
  ];
}

/** What each contribution built for one editor. */
export type BuiltContributions = Map<EditorContribution, Extension>;

/**
 * The extensions of every contribution for `ctx`. Those `built` has already are taken from it, so
 * an editor keeps their state (an open popup, a hover being answered) when another one registers.
 */
export function contributionExtensions(ctx: EditorDocContext, built?: BuiltContributions): Extension {
  const out: BuiltContributions = new Map();
  for (const c of editorContributions()) {
    try {
      out.set(c, built?.get(c) ?? c.extensions(ctx));
    } catch (e) {
      console.error(`editor contribution ${c.id} failed`, e);
    }
  }
  if (built) {
    built.clear();
    for (const [c, extension] of out) built.set(c, extension);
  }
  return [...out.values()];
}

export interface SetupOptions {
  ctx: EditorDocContext;
  settings: EditorSettings | undefined;
  info: LanguageInfo | undefined;
  language: LanguageSupport | null;
  docLength: number;
  /** Effective indentation of the document (detected / overridden); computed when absent. */
  indent?: EffectiveIndent;
  /** Indentation for Reformat Code (`formatIndentFacet`); the editor's when absent. */
  formatIndent?: EffectiveIndent | null;
  /** Soft wraps toggled for this file (View › Active Editor › Soft-Wrap). */
  wrapOverride?: boolean | null;
  /** Rendered doc comments toggled for this file (View › Active Editor › Render Documentation Comments). */
  renderedDocsOverride?: boolean | null;
  /** Extra extensions owned by the slot (update listeners, focus handlers). */
  extra?: Extension;
  /** Standalone value editors supply their own extensions without file-backed contributions. */
  contributions?: Extension;
}

/**
 * Tooltips (hints, docs, completion) stay inside the editor horizontally and
 * below its top edge. WebKit positions them `absolute` within `.cm-editor`, so
 * a window-wide right bound makes CodeMirror skip the shift left and the
 * browser squeezes the box into the space left of the editor's edge.
 *
 * They are parented to the body (#2310): tooltips are `position: fixed` but
 * appended inside the editor by default, whose `.content{isolation:isolate}`
 * stacking context paints as one unit below the later bottom toolwindow — so
 * completion popups got covered where they overflowed the editor's bottom
 * edge. At the body level their z-index (500) sits above panels
 * (`--z-panel: 10`) while staying below dialogs (`--z-dialog: 900`).
 */
export function tooltipBounds(view: { scrollDOM: Element; dom: Element }) {
  const { top } = view.scrollDOM.getBoundingClientRect();
  const { left, right } = view.dom.getBoundingClientRect();
  return {
    top,
    left: Math.max(0, left),
    right: Math.min(window.innerWidth, right),
    bottom: window.innerHeight,
  };
}

const tooltipSpace = tooltips({
  parent: typeof document === "undefined" ? undefined : document.body,
  tooltipSpace: tooltipBounds,
});

export function baseExtensions(o: SetupOptions): Extension {
  return [
    recordedInput,
    tooltipSpace,
    localAppearanceField,
    compartments.font.of(fontExtension(o.settings)),
    bottomSpace,
    // Windows: WebView2 loses the system (inverted) I-beam after a scroll; the editor draws its own.
    // Before the theme, whose `cursor` it replaces: of two themes the earlier extension wins.
    textCursorFor(usePlatform.getState().os),
    openideaTheme,
    compartments.lineNumbers.of(lineNumbersExtension(o.settings)),
    // New UI order: numbers | contributed icon gutters | VCS bar | fold chevrons.
    Prec.lowest(changeLane),
    compartments.folding.of(foldingFor(o.settings)),
    highlightActiveLineGutter(),
    longLineGuard,
    highlightSpecialChars(),
    zeroWidthJoiners,
    history({ joinToEvent: joinBraceReformat }),
    saveCleanupHistory,
    compartments.caret.of(caretFor(o.settings)),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    multiCaretMouse,
    columnModeExtension,
    bracketBlockSelect,
    visibleGoalColumns,
    occurrenceSearch,
    overwriteField,
    imeSyllableSpaces,
    stickySelectionField,
    horizontalScrollHold,
    gutterLineDrag,
    clipboardDocumentPath.of(o.ctx.path),
    documentLanguage.of(o.ctx.language ?? ""),
    clipboardFilesExtension,
    primarySelectionYield,
    indentOnInput(),
    syntaxHighlightField,
    highlightingLevelField,
    compartments.highlighting.of(boundedSyntaxHighlighting()),
    closeBrackets(),
    caretRowHighlight,
    fontZoom,
    methodLinesField,
    findExtension(),
    overviewLane,
    cornerInset,
    codeLensExtension,
    iconAreaExtension,
    renderedDocsExtension,
    EditorView.contentAttributes.of({
      spellcheck: "false",
      autocorrect: "off",
      autocapitalize: "off",
      "aria-label": tx`Editor for ${o.ctx.path}`,
    }),
    tabKeymap,
    keymap.of([{ key: "Backspace", run: deletePairBackward }, ...editorBaseKeymap, indentWithTab]),
    compartments.language.of(o.language ?? []),
    jsxCodeComments,
    compartments.comments.of(commentTokens(o.info, o.ctx.language, o.ctx.path)),
    compartments.indent.of(indentExtension(o.indent ?? effectiveIndent(o.settings, o.info), o.formatIndent)),
    compartments.readOnly.of(readOnlyExtension(o.ctx.readOnly)),
    touchReadMode,
    compartments.wrap.of(wrapExtension(o.settings, o.ctx.path, o.wrapOverride)),
    compartments.sticky.of(stickyExtension(o.settings, o.ctx.language)),
    compartments.heavy.of(heavyExtension(o.docLength, o.settings)),
    compartments.prefs.of(
      prefsFor({
        settings: o.settings,
        path: o.ctx.path,
        info: o.info,
        readOnly: o.ctx.readOnly,
        renderedDocsOverride: o.renderedDocsOverride,
      }),
    ),
    compartments.contributions.of(o.contributions ?? contributionExtensions(o.ctx)),
    compartments.distractionFree.of(distractionFreeExtension(o.settings)),
    o.extra ?? [],
  ];
}
