/**
 * Frontend shape of the Editor settings added for IDEA's Editor group
 * (mirrors `ide-core::editor_settings`). Validation is structural: every
 * value is coerced to the type of its default, so a malformed TOML entry
 * falls back to the default instead of reaching the editor.
 */
import { BUNDLED_MONO_FAMILY, monoFontFamily } from "./fonts";
import { useProject } from "./project";

export interface TextAttributesOverride {
  foreground?: string;
  background?: string;
  bold?: boolean;
  italic?: boolean;
  effect?: "underline" | "boldUnderline" | "boldDotted" | "wave" | "strikeout" | "none";
  effectColor?: string;
  /** IDEA's ERROR_STRIPE_COLOR: the diff overview-lane marker of a change type. */
  errorStripeColor?: string;
}

export interface CustomColorScheme {
  name: string;
  parent: "dark" | "light";
  attributes: Record<string, TextAttributesOverride>;
}

export type CustomColorSchemes = Record<string, CustomColorScheme>;

/** Python docstring markup formats (PyCharm's Python Integrated Tools › Docstring format). */
export const DOCSTRING_FORMATS = ["plain", "rest", "epytext", "google", "numpy"] as const;
export type DocstringFormat = (typeof DOCSTRING_FORMATS)[number];

/** PyCharm's Python preferred import style, when a server offers both forms. */
export const PREFERRED_IMPORT_STYLES = ["from", "import"] as const;
export type PreferredImportStyle = (typeof PREFERRED_IMPORT_STYLES)[number];

export interface SqlWrapping {
  keepExistingLineBreaks: boolean;
  wrapColumns: boolean;
  wrapValues: boolean;
  alignColumns: boolean;
  subqueryIndentation: "align" | "indent";
  cteIndentation: "align" | "indent";
  closingParenthesis: "auto" | "parent";
  joinIndentation: "indent" | "from";
  selectColumnsWrapping: "always" | "ifLong";
  blankLinesAroundUnion: "remove" | "preserve";
}

export interface LanguageCodeStyle extends Partial<SqlWrapping> {
  /** Java formatter; relative XML paths start at the project root. */
  formatter?: "default" | "intellij" | "custom";
  formatterPath?: string;
  useTab?: boolean;
  tabSize?: number;
  indent?: number;
  hardWrapAt?: number;
  /** SQL: optional formatting preset; `intellij` aligns columns and compacts short subqueries. */
  preset?: "default" | "intellij";
  /** Code Generation › Comment Code (unset: the language's default, see `lineCommentDefaults`). */
  lineCommentAtFirstColumn?: boolean;
  lineCommentAddSpace?: boolean;
  /** PHP: align `=>` in multi-line arrays after formatting (PhpStorm's option; off by default). */
  alignKeyValuePairs?: boolean;
  /** PHP: align `=` of consecutive assignment statements after formatting. */
  alignConsecutiveAssignments?: boolean;
  /** SQL › Case: Reformat Code's case for keywords and unquoted identifiers. */
  keywordCase?: SqlWordCase;
  identifierCase?: SqlWordCase;
  /** Java: organize imports switches to a wildcard import once this many classes of one package are used (jdtls passthrough). */
  classCountToUseImportWithStar?: number;
  /** Java: organize imports switches to a wildcard static import once this many names are used (jdtls passthrough). */
  namesCountToUseStaticImportWithStar?: number;
  /** JavaScript / TypeScript › Punctuation (unset: tsserver's default, `ignore` / `auto`). */
  semicolons?: "ignore" | "insert" | "remove";
  quotes?: "auto" | "single" | "double";
  /** JavaScript / TypeScript › Spaces, by tsserver format option (`insertSpaceAfterCommaDelimiter`). */
  spaces?: Record<string, boolean>;
  /** JavaScript / TypeScript › Imports (unset: tsserver's default, `shortest` / `auto`). */
  importModuleSpecifier?: "shortest" | "relative" | "non-relative" | "project-relative";
  importModuleSpecifierEnding?: "auto" | "minimal" | "index" | "js";
  /** Do not auto-import from these globs / specifiers matching these regular expressions. */
  autoImportFileExcludePatterns?: string[];
  autoImportSpecifierExcludeRegexes?: string[];
}

/** IDEA's SQL word case: To upper / To lower / Do not change. */
export type SqlWordCase = "upper" | "lower" | "keep";

export interface SqlCaseStyle {
  keywords: SqlWordCase;
  identifiers: SqlWordCase;
}

/** Older schemes keep compact INSERT lists and inherit the editor margin. */
export function sqlStyleOf(own: LanguageCodeStyle | undefined, margin: number) {
  const pick = (v: unknown, def: SqlWordCase): SqlWordCase =>
    v === "upper" || v === "lower" || v === "keep" ? v : def;
  const inRange = (n: number | undefined, max: number): n is number =>
    n !== undefined && Number.isInteger(n) && n >= 1 && n <= max;
  const indent = own?.indent ?? own?.tabSize;
  const preset: "default" | "intellij" = own?.preset === "intellij" ? "intellij" : "default";
  const intellij = preset === "intellij";
  return {
    preset,
    keywords: pick(own?.keywordCase, "upper"),
    identifiers: pick(own?.identifierCase, "keep"),
    hardWrapAt: inRange(own?.hardWrapAt, 999)
      ? own.hardWrapAt
      : inRange(margin, 999)
        ? margin
        : EDITOR_EXTRA_DEFAULTS.codeStyle.hardWrapAt,
    keepExistingLineBreaks: typeof own?.keepExistingLineBreaks === "boolean" ? own.keepExistingLineBreaks : intellij,
    wrapColumns: typeof own?.wrapColumns === "boolean" ? own.wrapColumns : intellij,
    wrapValues: typeof own?.wrapValues === "boolean" ? own.wrapValues : intellij,
    alignColumns: own?.alignColumns !== false,
    indent: inRange(indent, 16) ? indent : 4,
    subqueryIndentation: own?.subqueryIndentation === "indent" ? "indent" : "align",
    cteIndentation: own?.cteIndentation === "indent" ? "indent" : "align",
    closingParenthesis: own?.closingParenthesis === "parent" ? "parent" : "auto",
    joinIndentation: own?.joinIndentation === "from" ? "from" : "indent",
    selectColumnsWrapping:
      own?.selectColumnsWrapping === "ifLong" || (own?.selectColumnsWrapping === undefined && intellij)
        ? "ifLong"
        : "always",
    blankLinesAroundUnion: own?.blankLinesAroundUnion === "preserve" ? "preserve" : "remove",
  } satisfies SqlCaseStyle & SqlWrapping & { indent: number; hardWrapAt: number; preset: "default" | "intellij" };
}

/**
 * IDEA's per-language Comment Code defaults: line comments at the first column
 * without a space, except where the language's code
 * style says otherwise (Python's indented `# `; Go and Rust's indented `// `).
 */
const LINE_COMMENT_DEFAULTS: Record<string, { atFirstColumn: boolean; addSpace: boolean }> = {
  python: { atFirstColumn: false, addSpace: true },
  go: { atFirstColumn: false, addSpace: true },
  rust: { atFirstColumn: false, addSpace: true },
};

export function lineCommentDefaults(language: string | undefined): { atFirstColumn: boolean; addSpace: boolean } {
  return (language && LINE_COMMENT_DEFAULTS[language]) || { atFirstColumn: true, addSpace: false };
}

/** Effective Comment Code style of a language: Code Style override, else the language default. */
export function lineCommentStyleFor(
  prefs: EditorExtras,
  language: string | undefined,
): { atFirstColumn: boolean; addSpace: boolean } {
  const base = lineCommentDefaults(language);
  const own = language ? prefs.codeStyle.languages[language] : undefined;
  return {
    atFirstColumn:
      typeof own?.lineCommentAtFirstColumn === "boolean" ? own.lineCommentAtFirstColumn : base.atFirstColumn,
    addSpace: typeof own?.lineCommentAddSpace === "boolean" ? own.lineCommentAddSpace : base.addSpace,
  };
}

/** Editor › Font › Line height as a multiple of the font height (0 = pixels). */
export const LINE_SPACING_LIMITS = { min: 0.5, max: 5, step: 0.1 } as const;

export const MAX_CODE_INSIGHT_FILE_SIZE_MB = 50;
export const MAX_VERTICAL_SCROLL_OFFSET = 100;

const WORD_MOVE_STOPS = ["current", "neighbor", "start", "end", "both"] as const;
export type WordMoveStops = (typeof WORD_MOVE_STOPS)[number];

export const EDITOR_EXTRA_DEFAULTS = {
  maxCodeInsightFileSizeMb: 5,
  customSchemes: {} as CustomColorSchemes,
  colorOverrides: {} as Record<string, Record<string, TextAttributesOverride>>,
  /** Color Scheme › Language Defaults › Semantic highlighting (rainbow locals / parameters). */
  semanticHighlighting: false,
  /** Color Scheme › Language Defaults › Dim inactive preprocessor code (clangd's #if branches). */
  dimInactiveCode: true,
  /** Docstring markup format the Python editor highlights (`plain` disables tag parsing). */
  docstringFormat: "rest" as DocstringFormat,
  /** Settings › Python › Docstrings: write the signature's annotations into the stub as type placeholders. */
  docstringTypePlaceholders: false,
  /** Color Scheme › Language Defaults › Rainbow brackets. */
  rainbowBrackets: false,
  /** The bracket kinds rainbow brackets colour; angle: generics and markup tags. */
  rainbowBracketKinds: { round: true, square: true, curly: true, angle: false },
  /** Colours the rainbow bracket depth cycles through (2–5). */
  rainbowBracketColors: 3,
  ligatures: false,
  /** Editor › Font / Tools › Terminal › Font: the font pickers list only monospaced fonts. */
  onlyMonospacedFonts: true,
  fallbackFont: "",
  /** Typography Settings › Main / Bold font weight (CSS weights, IDEA's Regular / Bold). */
  fontWeight: 400,
  boldFontWeight: 700,
  /** Editor › Font › Line height multiplier of the font's own height; 0 keeps the pixel value. */
  lineSpacing: 0,
  /** Editor › Font › Round character width to whole pixels (IDEA's integer font metrics). */
  wholePixelWidth: false,
  general: {
    wheelZoom: false,
    wheelZoomScope: "active" as "active" | "all",
    markdownImageFolder: "assets",
    markdownImageNamePattern: "image-{timestamp}",
    dragAndDrop: true,
    caretScroll: "minimize",
    /** Lines kept visible above and below the caret when it is scrolled into view. */
    verticalScrollOffset: 0,
    /** Caret Movement › When moving by words: the word boundaries ⌥← / ⌥→ (Ctrl+← / Ctrl+→) stop at. */
    wordMoveStops: "current" as WordMoveStops,
    softWrapFiles: "*.md; *.txt; *.rst; *.adoc",
    softWrapIndent: true,
    softWrapAtMargin: false,
    scrollPastEnd: false,
    stripTrailingScope: "modified",
    keepTrailingOnCaretLine: true,
    removeTrailingBlankLines: false,
    richTextCopy: true,
    /** Gutter › Highlight modified lines in the gutter / in error stripe on the scrollbar. */
    highlightModifiedLines: true,
    highlightModifiedLinesInScrollbar: true,
  },
  appearance: {
    caretBlinking: true,
    caretBlinkPeriod: 500,
    smoothCaretBlinking: false,
    blockCaret: false,
    smoothCaretMovement: false,
    caretMovementStyle: "snappy",
    lineNumbers: true,
    lineNumberMode: "absolute",
    methodSeparators: false,
    colorPreviewBackground: false,
    whitespaceLeading: true,
    whitespaceInner: true,
    whitespaceTrailing: true,
    indentGuides: true,
    rainbowIndentGuides: false,
    /** Rainbow indent guides › Fill indent levels: draw each guide as a faint filled step. */
    rainbowIndentGuidesFill: false,
    hardWrapGuides: true,
    intentionBulb: true,
    agentSelectionButton: true,
    renderDocComments: false,
    distractionFreeWidth: 80,
  },
  breadcrumbs: { show: true, placement: "bottom", disabledLanguages: [] as string[] },
  completion: {
    matchCase: true,
    caseSensitivity: "first",
    autoPopup: true,
    insertOnSpecialKeys: false,
    autoInsertSingle: true,
    sortAlphabetically: false,
    insertParentheses: true,
    showDocumentation: false,
    documentationDelay: 500,
    parameterInfo: true,
    parameterInfoDelay: 1000,
    /** Parameter Info › Show full method signatures: the name and return type along with the parameters. */
    showFullMethodSignatures: false,
  },
  autoImport: {
    addUnambiguous: false,
    optimizeOnTheFly: false,
    importsOnPaste: "ask" as "ask" | "always" | "never",
    showImportPopup: false,
    preferredImportStyle: "from" as PreferredImportStyle,
  },
  folding: {
    showOutline: true,
    showBottomArrows: true,
    outlineVisibility: "hover" as "hover" | "always",
    fileHeader: true,
    imports: true,
    docComments: false,
    methodBodies: false,
    goShortBlocks: true,
  },
  tabs: {
    placement: "top",
    groupByModule: false,
    multipleRows: false,
    oneRowOverflow: "scroll",
    pinnedSeparateRow: false,
    smallLabels: false,
    showFileIcon: true,
    showExtension: true,
    showDirectoryForNonUnique: true,
    markModified: false,
    showFullPathOnHover: true,
    showCloseButton: true,
    closeButtonPosition: "right",
    sortAlphabetically: false,
    previewTab: false,
    openAtEnd: false,
    tabLimit: 30,
    closingPolicy: "lru",
    activateOnClose: "left",
  },
  smartKeys: {
    smartHome: true,
    endOnBlankLine: false,
    camelHumps: false,
    pairBrackets: true,
    pairQuotes: true,
    surroundSelection: true,
    tabOutOfPair: true,
    semicolonAtStatementEnd: true,
    simultaneousTagEditing: true,
    reformatBlockOnTypingBrace: true,
    reformatOnPaste: "indentEachLine",
    /** Advanced Settings: Copy/Cut with no selection copies the caret lines. */
    copyLineWhenNoSelection: true,
    /** Advanced Settings: Copy selects the lines it copied. */
    selectCopiedLine: true,
    /** Advanced Settings: linewise paste above the caret, at the caret, or trimmed at mid-line. */
    linePasteMode: "above" as LinePasteMode,
    escapeOnPaste: true,
    /** JavaScript: typing `${` in a quoted string turns it into a template string. */
    templateStringOnBrace: true,
    smartIndent: true,
    insertDocStub: true,
    closeJavadocTags: true,
    /** Ruby: `#` typed in a string that interpolates starts `#{}`. */
    rubyInterpolationOnHash: false,
    jsonCommaOnEnter: true,
    jsonQuoteNames: true,
    insertPythonSelf: true,
    markdownTableNavigation: true,
    yamlExpandKeysOnPaste: true,
    parenthesizePythonOnEnter: true,
    backspaceUnindent: "autoindent",
    /** The styles Cycle Identifier Case goes through. */
    cycleCase: { snake: true, screaming: true, kebab: true, camel: true, pascal: true },
  },
  codeEditing: {
    highlightUsages: true,
    highlightBraces: true,
    highlightSelection: true,
    quickDocOnHover: true,
    quickDocDelay: 500,
    nextErrorErrorsOnly: true,
    showDiagnosticSourceOnHover: true,
    stickyLinesMax: 5,
    stickyLinesDisabledLanguages: [] as string[],
  },
  inlay: {
    types: true,
    jsTsTypes: true,
    parameters: true,
    other: true,
    closingLabels: true,
    urlPaths: true,
    disabledLanguages: [] as string[],
    codeVision: true,
    codeVisionUsages: true,
    codeVisionAuthor: true,
    codeVisionInheritors: true,
    codeVisionNoUsages: true,
    codeVisionUsagesPosition: "top" as "top" | "right",
    codeVisionInheritorsPosition: "top" as "top" | "right",
    codeVisionAuthorPosition: "top" as "top" | "right",
  },
  inlineCompletion: { enabled: true, onlyOnPause: false, pauseMs: 500, disabledLanguages: [] as string[] },
  inlinePrompt: { enabled: true, disabledLanguages: [] as string[] },
  gutterIconsDisabled: [] as string[],
  /** Opt-in gutter icon groups (off by default) that were turned on. */
  gutterIconsEnabled: [] as string[],
  showGutterIcons: true,
  codeStyle: {
    lineSeparator: "system",
    hardWrapAt: 120,
    visualGuides: [] as number[],
    detectIndents: true,
    editorconfig: true,
    languages: {} as Record<string, LanguageCodeStyle>,
    /** Formatter › Do not format: globs Reformat Code skips. */
    doNotFormat: [] as string[],
    /** Formatter › Turn formatter on/off with markers in code comments. */
    formatterTagsEnabled: false,
    formatterOffTag: "@formatter:off",
    formatterOnTag: "@formatter:on",
    formatterTagsRegexp: false,
  },
  encodings: {
    global: "utf-8",
    project: "utf-8",
    properties: "iso-8859-1",
    nativeToAscii: false,
    utf8Bom: "never",
    /** Project-relative path of a file or folder (`/` separators) to its encoding label. */
    mappings: {} as Record<string, string>,
  },
};

export type EditorExtras = typeof EDITOR_EXTRA_DEFAULTS;

/** Gutter icon groups that stay off until turned on, as IDEA's Lambda option. */
export const OPT_IN_GUTTER_ICON_GROUPS: readonly string[] = ["lambda"];

/** Whether a group is on in Settings › Gutter Icons, the master switch aside: an opt-in group is off unless enabled. */
export function gutterIconGroupOn(
  prefs: Pick<EditorExtras, "gutterIconsDisabled"> & Partial<Pick<EditorExtras, "gutterIconsEnabled">>,
  group: string,
): boolean {
  return OPT_IN_GUTTER_ICON_GROUPS.includes(group)
    ? (prefs.gutterIconsEnabled ?? []).includes(group)
    : !prefs.gutterIconsDisabled.includes(group);
}

/** JetBrains Advanced Settings: behavior when pasting text copied linewise. */
export type LinePasteMode = "above" | "caret" | "trim";
export type LineClipboardOptions = Pick<
  EditorExtras["smartKeys"],
  "copyLineWhenNoSelection" | "selectCopiedLine" | "linePasteMode"
>;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Coerces `raw` to the shape of `def`; `{}` defaults are free-form maps kept as given. */
export function coerceLike<T>(raw: unknown, def: T): T {
  if (Array.isArray(def)) {
    if (!Array.isArray(raw)) return [...def] as T;
    const sample = def[0];
    return raw.filter((x) =>
      sample === undefined ? typeof x === "string" || typeof x === "number" : typeof x === typeof sample,
    ) as T;
  }
  if (isObj(def)) {
    const keys = Object.keys(def);
    if (!keys.length) return (isObj(raw) ? { ...raw } : {}) as T;
    const src = isObj(raw) ? raw : {};
    const out: Obj = {};
    for (const k of keys) out[k] = coerceLike(src[k], (def as Obj)[k]);
    return out as T;
  }
  if (typeof def === "number") return (typeof raw === "number" && Number.isFinite(raw) ? raw : def) as T;
  if (typeof def === "boolean") return (typeof raw === "boolean" ? raw : def) as T;
  if (typeof def === "string") return (typeof raw === "string" ? raw : def) as T;
  return def;
}

/** IDEA's named font weights (Typography Settings). */
export const FONT_WEIGHTS: ReadonlyArray<readonly [number, string]> = [
  [100, "Thin"],
  [200, "ExtraLight"],
  [300, "Light"],
  [400, "Regular"],
  [500, "Medium"],
  [600, "SemiBold"],
  [700, "Bold"],
  [800, "ExtraBold"],
  [900, "Black"],
];

/** CSS weight from 100 to 900, rounded to the nearest 50. */
export function fontWeightOf(raw: unknown, def: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return def;
  return Math.min(900, Math.max(100, Math.round(raw / 50) * 50));
}

/** `--fw-code` / `--fw-code-bold`: what editor-font text and its bold runs render with. */
export function fontWeightVars(main: unknown, bold: unknown): Record<"--fw-code" | "--fw-code-bold", string> {
  return {
    "--fw-code": String(fontWeightOf(main, EDITOR_EXTRA_DEFAULTS.fontWeight)),
    "--fw-code-bold": String(fontWeightOf(bold, EDITOR_EXTRA_DEFAULTS.boldFontWeight)),
  };
}

/**
 * Editor › Font's family (with its fallback), size and line height, which file text draws with
 * wherever it is shown. An empty value leaves the theme's `--font-mono`, `--fs-code`, `--lh-code`.
 */
export function editorFontVars(
  settings: unknown,
): Record<"--openidea-editor-font" | "--openidea-editor-font-size" | "--openidea-editor-line-height", string> {
  const editor = isObj(settings) && isObj(settings.editor) ? settings.editor : {};
  const family = typeof editor.fontFamily === "string" ? editor.fontFamily : undefined;
  const fallback = editorPrefs(settings).fallbackFont.trim();
  const px = (v: unknown) => (typeof v === "number" && v > 0 ? `${v}px` : "");
  return {
    "--openidea-editor-font":
      (family && family !== BUNDLED_MONO_FAMILY) || fallback
        ? monoFontFamily(family, fallback, "var(--font-mono)")
        : "",
    "--openidea-editor-font-size": px(editor.fontSize),
    "--openidea-editor-line-height": px(editor.lineHeight),
  };
}

export function validateEditorExtras(raw: unknown): EditorExtras {
  const out = coerceLike(raw, EDITOR_EXTRA_DEFAULTS);
  const limit = out.maxCodeInsightFileSizeMb;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CODE_INSIGHT_FILE_SIZE_MB) {
    out.maxCodeInsightFileSizeMb = EDITOR_EXTRA_DEFAULTS.maxCodeInsightFileSizeMb;
  }
  if (!["active", "all"].includes(out.general.wheelZoomScope)) out.general.wheelZoomScope = "active";
  out.general.verticalScrollOffset = Math.min(
    MAX_VERTICAL_SCROLL_OFFSET,
    Math.max(0, Math.round(out.general.verticalScrollOffset)),
  );
  if (!WORD_MOVE_STOPS.includes(out.general.wordMoveStops)) out.general.wordMoveStops = "current";
  if (!["ask", "always", "never"].includes(out.autoImport.importsOnPaste)) out.autoImport.importsOnPaste = "ask";
  if (!PREFERRED_IMPORT_STYLES.includes(out.autoImport.preferredImportStyle))
    out.autoImport.preferredImportStyle = "from";
  if (!["above", "caret", "trim"].includes(out.smartKeys.linePasteMode)) out.smartKeys.linePasteMode = "above";
  if (!["hover", "always"].includes(out.folding.outlineVisibility)) out.folding.outlineVisibility = "hover";
  if (!DOCSTRING_FORMATS.includes(out.docstringFormat)) out.docstringFormat = "rest";
  for (const k of ["codeVisionUsagesPosition", "codeVisionInheritorsPosition", "codeVisionAuthorPosition"] as const)
    if (!["top", "right"].includes(out.inlay[k])) out.inlay[k] = "top";
  out.encodings.mappings = Object.fromEntries(
    Object.entries(out.encodings.mappings).filter(([, label]) => typeof label === "string"),
  );
  out.rainbowBracketColors = Math.min(5, Math.max(2, Math.round(out.rainbowBracketColors)));
  out.fontWeight = fontWeightOf(out.fontWeight, EDITOR_EXTRA_DEFAULTS.fontWeight);
  out.boldFontWeight = fontWeightOf(out.boldFontWeight, EDITOR_EXTRA_DEFAULTS.boldFontWeight);
  out.lineSpacing =
    typeof out.lineSpacing === "number" && Number.isFinite(out.lineSpacing) && out.lineSpacing > 0
      ? Math.min(LINE_SPACING_LIMITS.max, Math.max(LINE_SPACING_LIMITS.min, Math.round(out.lineSpacing * 100) / 100))
      : 0;
  return out;
}

let cache: { raw: unknown; powerSave: boolean; value: EditorExtras } | null = null;

/** File › Power Save Mode (`general.powerSaveMode`). */
export function isPowerSaveMode(settings: unknown = useProject.getState().settings): boolean {
  const general = settings && typeof settings === "object" ? (settings as Obj).general : undefined;
  return isObj(general) && general.powerSaveMode === true;
}

/** Power Save Mode turns off the editor's automatic popups and background highlighting. */
export function powerSaveExtras(p: EditorExtras): EditorExtras {
  return {
    ...p,
    completion: { ...p.completion, autoPopup: false, parameterInfo: false, showDocumentation: false },
    autoImport: { ...p.autoImport, showImportPopup: false },
    codeEditing: { ...p.codeEditing, quickDocOnHover: false, highlightUsages: false },
    inlay: { ...p.inlay, codeVisionUsages: false, codeVisionInheritors: false },
    inlineCompletion: { ...p.inlineCompletion, enabled: false },
    inlinePrompt: { ...p.inlinePrompt, enabled: false },
  };
}

/** Effective Editor-group settings (validated, memoised per settings object). */
export function editorPrefs(settings: unknown = useProject.getState().settings): EditorExtras {
  const raw = settings && typeof settings === "object" ? (settings as Obj).editor : undefined;
  const powerSave = isPowerSaveMode(settings);
  if (cache && cache.raw === raw && cache.powerSave === powerSave) return cache.value;
  const valid = validateEditorExtras(raw);
  const value = powerSave ? powerSaveExtras(valid) : valid;
  cache = { raw, powerSave, value };
  return value;
}

/** How the caret moves by word: by hump or whole word, and the boundaries it stops at. */
export function wordMoveMode(prefs = editorPrefs()): { camelHumps: boolean; stops: WordMoveStops } {
  return { camelHumps: prefs.smartKeys.camelHumps, stops: prefs.general.wordMoveStops };
}

/** Reactive variant of `editorPrefs`. */
export function useEditorPrefs(): EditorExtras {
  return editorPrefs(useProject((s) => s.settings));
}

/** Encodings offered by File Encodings and the status-bar widget (WHATWG label, display name). */
export const ENCODING_CHOICES: ReadonlyArray<readonly [string, string]> = [
  ["utf-8", "UTF-8"],
  ["utf-16le", "UTF-16LE"],
  ["utf-16be", "UTF-16BE"],
  ["gbk", "GBK"],
  ["gb18030", "GB18030"],
  ["big5", "Big5"],
  ["shift_jis", "Shift_JIS"],
  ["euc-kr", "EUC-KR"],
  ["windows-1252", "windows-1252"],
  ["iso-8859-1", "ISO-8859-1"],
  ["iso-8859-15", "ISO-8859-15"],
  ["koi8-r", "KOI8-R"],
];
