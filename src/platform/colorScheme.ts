/**
 * Editor colour schemes (Settings › Editor › Color Scheme). A scheme is the
 * editor part of a theme's tokens (`--syn-*`, editor surfaces, gutter,
 * search, diagnostics), read from `styles/tokens.css` so the scheme list never
 * drifts from the themes. Choosing a scheme other than the theme's own, or
 * editing an attribute, injects those variables into one stylesheet.
 *
 * Attribute ids are stable (they key `editor.colorOverrides[scheme][id]`).
 */
import tokensCss from "@/styles/tokens.css?raw";
import type { CustomColorSchemes, TextAttributesOverride } from "./editorSettings";
import {
  BUILTIN_THEMES,
  contributedScheme,
  isBuiltinTheme,
  schemeGroups,
  themeKind,
  useContributedSchemes,
  type BuiltinThemeId,
  type ContributedScheme,
} from "./themes";

export type SchemeId = BuiltinThemeId;

export const SCHEMES: ReadonlyArray<{ id: SchemeId; name: string }> = BUILTIN_THEMES.map((t) => ({
  id: t.id,
  name: t.label,
}));

export interface AttributeDef {
  id: string;
  name: string;
  /** Tree path below the root, e.g. ["Language Defaults", "Comments"]. */
  path: string[];
  /** CSS variable of the foreground / background / effect colour, if editable. */
  fg?: string;
  /** `fg` paints over the syntax colours: without one, they show through. */
  fgOverlay?: true;
  bg?: string;
  effect?: string;
  /** CSS variable of the diff overview-lane marker (IDEA ERROR_STRIPE_COLOR), if editable. */
  stripe?: string;
  /** Syntax token: bold / italic / background / effect come from `--syn-<token>-*`. */
  token?: string;
  /** A semantic modifier whose only configurable attribute is italic. */
  italicOnly?: boolean;
  /** The attribute's renderer applies font style and effects (tokens, the Git surfaces,
   * Errors and Warnings): overrides land on `--<fg|effect>-*`. */
  fontStyle?: true;
  defaultBold?: boolean;
  defaultItalic?: boolean;
  defaultEffect?: TextAttributesOverride["effect"];
  /** CodeMirror language name; unset attributes are language defaults. */
  language?: string;
  /**
   * A token whose `--syn-<inherit>-*` values show while this one's are unset, as a JetBrains key falls
   * back to another. Resolved where the text is drawn, so a language's own override of it shows through.
   */
  inherit?: string;
}

const syn = (
  id: string,
  name: string,
  path: string[],
  token: string,
  defaults: Pick<AttributeDef, "defaultBold" | "defaultItalic" | "defaultEffect" | "inherit"> = {},
): AttributeDef => ({
  id,
  name,
  path,
  token,
  fontStyle: true,
  fg: `--syn-${token}`,
  ...defaults,
});

const LD = "Language Defaults";

/** A Python page attribute: language-scoped, so its overrides apply to Python editors only. */
const py = (
  id: string,
  name: string,
  token: string,
  defaults: Pick<AttributeDef, "defaultBold" | "defaultItalic" | "defaultEffect"> = {},
): AttributeDef => ({ ...syn(id, name, ["Python"], token, defaults), language: "Python" });

/** A JSON page attribute: language-scoped, so its overrides apply to JSON editors only. */
const json = (id: string, name: string, token: string, inherit?: string): AttributeDef => ({
  ...syn(id, name, ["JSON"], token, inherit ? { inherit } : {}),
  language: "JSON",
});

/** IDEA-style attribute tree: General, Language Defaults, then languages. */
const BASE_ATTRIBUTES: readonly AttributeDef[] = [
  { id: "text", name: "Default text", path: ["General", "Text"], fg: "--fg-editor", bg: "--bg-editor" },
  { id: "caret", name: "Caret", path: ["General", "Editor"], fg: "--caret" },
  { id: "caretRow", name: "Caret row", path: ["General", "Editor"], bg: "--bg-current-line" },
  {
    id: "selection",
    name: "Selection background",
    path: ["General", "Editor"],
    bg: "--bg-editor-selection",
  },
  {
    id: "selectionForeground",
    name: "Selection foreground",
    path: ["General", "Editor"],
    fg: "--fg-editor-selection",
  },
  {
    id: "selectionInactive",
    name: "Selection background (inactive)",
    path: ["General", "Editor"],
    bg: "--bg-editor-selection-inactive",
  },
  { id: "whitespaces", name: "Whitespaces", path: ["General", "Editor"], fg: "--fg-whitespace" },
  { id: "indentGuide", name: "Indent guide", path: ["General", "Editor"], fg: "--border-indent-guide" },
  { id: "rightMargin", name: "Hard wrap guide", path: ["General", "Editor"], fg: "--border-right-margin" },
  {
    id: "methodSeparator",
    name: "Method separator color",
    path: ["General", "Editor"],
    fg: "--border-method-separator",
  },
  { id: "lineNumber", name: "Line number", path: ["General", "Code"], fg: "--fg-line-number" },
  {
    id: "lineNumberCaret",
    name: "Line number on caret row",
    path: ["General", "Code"],
    fg: "--fg-line-number-current",
  },
  { id: "gutter", name: "Gutter background", path: ["General", "Code"], bg: "--bg-editor-gutter" },
  {
    id: "injectedFragment",
    name: "Injected language fragment",
    path: ["General", "Code"],
    bg: "--bg-injected-fragment",
  },
  { id: "matchedBrace", name: "Matched brace", path: ["General", "Code"], bg: "--bg-matched-brace" },
  {
    id: "identifierUnderCaret",
    name: "Identifier under caret",
    path: ["General", "Code"],
    fg: "--fg-identifier-under-caret",
    fgOverlay: true,
    bg: "--bg-identifier-under-caret",
  },
  {
    id: "identifierUnderCaretWrite",
    name: "Identifier under caret (write)",
    path: ["General", "Code"],
    fg: "--fg-identifier-under-caret-write",
    fgOverlay: true,
    bg: "--bg-identifier-under-caret-write",
  },
  { id: "inlay", name: "Inlay hints", path: ["General", "Code"], fg: "--fg-inlay", bg: "--bg-inlay" },
  {
    id: "folded",
    name: "Folded text",
    path: ["General", "Code"],
    fg: "--fg-fold-placeholder",
    bg: "--bg-fold-placeholder",
  },
  {
    id: "searchResult",
    name: "Search result",
    path: ["General", "Search Results"],
    bg: "--bg-search-match",
  },
  {
    id: "searchResultCurrent",
    name: "Current search result",
    path: ["General", "Search Results"],
    bg: "--bg-search-match-current",
  },
  {
    id: "error",
    name: "Error",
    path: ["General", "Errors and Warnings"],
    effect: "--wave-error",
    defaultEffect: "wave",
    fontStyle: true,
  },
  {
    id: "warning",
    name: "Warning",
    path: ["General", "Errors and Warnings"],
    effect: "--wave-warning",
    defaultEffect: "wave",
    fontStyle: true,
  },
  { id: "weakWarning", name: "Weak warning", path: ["General", "Errors and Warnings"], fg: "--fg-weak-warning" },
  {
    id: "typo",
    name: "Typo",
    path: ["General", "Errors and Warnings"],
    effect: "--wave-typo",
    defaultEffect: "wave",
    fontStyle: true,
  },
  {
    id: "unused",
    name: "Unused symbol",
    path: ["General", "Errors and Warnings"],
    fg: "--fg-unused",
    fontStyle: true,
  },
  {
    id: "deprecated",
    name: "Deprecated symbol",
    path: ["General", "Errors and Warnings"],
    effect: "--fg-deprecated",
    defaultEffect: "strikeout",
    fontStyle: true,
  },
  syn("invalid", "Bad character", ["General", "Errors and Warnings"], "invalid"),
  syn("todo", "TODO defaults", ["General", "Code"], "todo"),
  { id: "inlineValue", name: "Inline debugger values", path: ["Debugger"], fg: "--syn-inline-value" },
  { id: "executionPoint", name: "Execution point", path: ["Debugger"], bg: "--bg-debug-line" },
  { id: "breakpointLine", name: "Breakpoint line", path: ["Debugger"], bg: "--bg-breakpoint-line" },

  // Console / terminal: IDEA's Console Colors (background + 16 ANSI). `--ansi-*` is mirrored
  // to `--terminal-ansi-*` in overrideDeclarations so the terminal picks up edits.
  {
    id: "consoleBackground",
    name: "Console background",
    path: ["Console Colors"],
    bg: "--bg-console",
  },
  { id: "ansiBlack", name: "Black", path: ["Console Colors"], fg: "--ansi-black" },
  { id: "ansiRed", name: "Red", path: ["Console Colors"], fg: "--ansi-red" },
  { id: "ansiGreen", name: "Green", path: ["Console Colors"], fg: "--ansi-green" },
  { id: "ansiYellow", name: "Yellow", path: ["Console Colors"], fg: "--ansi-yellow" },
  { id: "ansiBlue", name: "Blue", path: ["Console Colors"], fg: "--ansi-blue" },
  { id: "ansiMagenta", name: "Magenta", path: ["Console Colors"], fg: "--ansi-magenta" },
  { id: "ansiCyan", name: "Cyan", path: ["Console Colors"], fg: "--ansi-cyan" },
  { id: "ansiWhite", name: "White", path: ["Console Colors"], fg: "--ansi-white" },
  { id: "ansiBrightBlack", name: "Dark gray", path: ["Console Colors"], fg: "--ansi-bright-black" },
  { id: "ansiBrightRed", name: "Bright red", path: ["Console Colors"], fg: "--ansi-bright-red" },
  { id: "ansiBrightGreen", name: "Bright green", path: ["Console Colors"], fg: "--ansi-bright-green" },
  { id: "ansiBrightYellow", name: "Bright yellow", path: ["Console Colors"], fg: "--ansi-bright-yellow" },
  { id: "ansiBrightBlue", name: "Bright blue", path: ["Console Colors"], fg: "--ansi-bright-blue" },
  { id: "ansiBrightMagenta", name: "Bright magenta", path: ["Console Colors"], fg: "--ansi-bright-magenta" },
  { id: "ansiBrightCyan", name: "Bright cyan", path: ["Console Colors"], fg: "--ansi-bright-cyan" },
  { id: "ansiBrightWhite", name: "Bright white", path: ["Console Colors"], fg: "--ansi-bright-white" },

  // Color Scheme › Git: inline blame segments and project view branch decorations.
  // The inline blame widget and the project root suffix read these variables directly;
  // only the blame segments render font style, so the branch decorations opt out.
  {
    id: "gitBlameAuthor",
    name: "Editor inline blame › Author",
    path: ["Git"],
    fg: "--git-blame-author",
    bg: "--git-blame-author-bg",
    fontStyle: true,
  },
  {
    id: "gitBlameDate",
    name: "Editor inline blame › Date time",
    path: ["Git"],
    fg: "--git-blame-date",
    bg: "--git-blame-date-bg",
    fontStyle: true,
  },
  {
    id: "gitBlameIssue",
    name: "Editor inline blame › Issue link",
    path: ["Git"],
    fg: "--git-blame-issue",
    bg: "--git-blame-issue-bg",
    fontStyle: true,
  },
  {
    id: "gitBlameSubject",
    name: "Editor inline blame › Subject",
    path: ["Git"],
    fg: "--git-blame-subject",
    bg: "--git-blame-subject-bg",
    fontStyle: true,
  },
  {
    id: "gitAnnotationsLastCommit",
    name: "Annotations › Last commit",
    path: ["Git"],
    fg: "--git-annotations-last-commit",
  },
  {
    id: "gitBranchChanged",
    name: "Project View › Changed decoration",
    path: ["Git"],
    fg: "--git-branch-changed",
    fontStyle: true,
  },
  {
    id: "gitHeadTags",
    name: "Project View › HEAD tags decoration",
    path: ["Git"],
    fg: "--git-head-tags",
    fontStyle: true,
  },
  {
    id: "gitLocalBranch",
    name: "Project View › Local branch decoration",
    path: ["Git"],
    fg: "--git-local-branch",
    fontStyle: true,
  },
  {
    id: "gitMasterWithRemote",
    name: "Project View › master/main with remote",
    path: ["Git"],
    fg: "--git-master-with-remote",
    fontStyle: true,
  },
  {
    id: "gitMasterWithoutRemote",
    name: "Project View › master/main without remote",
    path: ["Git"],
    fg: "--git-master-without-remote",
    fontStyle: true,
  },
  {
    id: "gitTrackingBranch",
    name: "Project View › Tracking branch decoration",
    path: ["Git"],
    fg: "--git-tracking-branch",
    fontStyle: true,
  },

  // Color Scheme › Diff & Merge: IDEA's DiffColors attributes (the four change types) and
  // the DIFF_SEPARATOR_WAVE color key. The change types paint the diff and merge line strips
  // (`--diff-*`) and their overview-lane markers (`--diff-*-stripe`); the wave is the separator
  // drawn where IDEA folds an unchanged fragment. Names/keys mirror DiffColorsPageFactory + DiffBundle.
  {
    id: "diffChanged",
    name: "Changed lines › Changed",
    path: ["Diff & Merge"],
    bg: "--diff-modified",
    stripe: "--diff-modified-stripe",
  },
  {
    id: "diffConflict",
    name: "Changed lines › Conflict",
    path: ["Diff & Merge"],
    bg: "--diff-conflict",
    stripe: "--diff-conflict-stripe",
  },
  {
    id: "diffDeleted",
    name: "Changed lines › Deleted",
    path: ["Diff & Merge"],
    bg: "--diff-deleted",
    stripe: "--diff-deleted-stripe",
  },
  {
    id: "diffInserted",
    name: "Changed lines › Inserted",
    path: ["Diff & Merge"],
    bg: "--diff-inserted",
    stripe: "--diff-inserted-stripe",
  },
  {
    id: "diffSeparatorWave",
    name: "Folded unchanged fragments › Wave",
    path: ["Diff & Merge"],
    fg: "--diff-separator-wave",
  },

  // Color Scheme › Database: IDEA's DataGridColors GRID_NULL_VALUE and GRID_STRIPE_COLOR. The data grids
  // read the variables directly; their defaults follow the muted text and the caret row in tokens.css.
  syn("dbNull", "Null data", ["Database"], "db-null", { defaultItalic: true }),
  { id: "dbRowStripe", name: "Alternating row color", path: ["Database"], bg: "--bg-grid-row-stripe" },

  syn("keyword", "Keyword", [LD], "keyword"),
  // `true`, `false`, `null`: keywords in JetBrains schemes, which have no key of their own for them.
  syn("literalKeyword", "Literal keyword", [LD], "literal", { inherit: "keyword" }),
  syn("identifier", "Identifiers › Local variable", [LD], "variable"),
  syn("parameter", "Identifiers › Parameter", [LD], "param"),
  syn("globalVariable", "Identifiers › Global variable", [LD], "global"),
  syn("packageReference", "Identifiers › Package reference", [LD], "namespace"),
  syn("constant", "Identifiers › Constant", [LD], "constant", { defaultItalic: true }),
  syn("field", "Identifiers › Instance field", [LD], "property"),
  syn("staticField", "Identifiers › Static field", [LD], "static-property", {
    inherit: "property",
    defaultItalic: true,
  }),
  {
    id: "staticSymbol",
    name: "Identifiers › Static symbol",
    path: [LD],
    token: "static",
    italicOnly: true,
    defaultItalic: true,
  },
  syn("functionDeclaration", "Identifiers › Function declaration", [LD], "function"),
  syn("functionCall", "Identifiers › Function call", [LD], "function-call"),
  syn("predefined", "Identifiers › Predefined symbol", [LD], "builtin"),
  // A standard library's types and functions (String, let), apart from its other symbols.
  syn("predefinedType", "Identifiers › Predefined type", [LD], "builtin-type", { inherit: "builtin" }),
  syn("predefinedFunction", "Identifiers › Predefined function", [LD], "builtin-function", { inherit: "builtin" }),
  syn("className", "Classes › Class name", [LD], "type"),
  syn("number", "Number", [LD], "number"),
  syn("string", "String › String text", [LD], "string"),
  syn("escape", "String › Valid escape sequence", [LD], "escape"),
  syn("lineComment", "Comments › Line comment", [LD], "comment"),
  syn("docComment", "Comments › Doc comment › Text", [LD], "doc-comment", { defaultItalic: true }),
  syn("docCommentTag", "Comments › Doc comment › Tag", [LD], "doc-comment-tag"),
  syn("docCommentTagValue", "Comments › Doc comment › Tag value", [LD], "doc-comment-tag-value"),
  { ...syn("docCommentMarkup", "Comments › Doc comment › Markup", [LD], "doc-markup"), bg: "--syn-doc-markup-bg" },
  // The line beside a rendered doc comment (IDEA's DOC_COMMENT_GUIDE).
  { id: "docCommentGuide", name: "Comments › Doc comment › Guide", path: [LD], fg: "--border-doc-comment-guide" },
  syn("metadata", "Metadata", [LD], "decorator"),
  syn("operator", "Braces and Operators", [LD], "punct"),
  syn("markupTag", "Markup › Tag", [LD], "tag"),
  syn("markupAttribute", "Markup › Attribute", [LD], "attribute"),
  ...[1, 2, 3, 4, 5].map((n) => syn(`semantic${n}`, `Semantic highlighting › Color ${n}`, [LD], `rainbow-${n}`)),
  ...[1, 2, 3, 4, 5].map((n) => syn(`bracket${n}`, `Rainbow brackets › Level ${n}`, [LD], `bracket-${n}`)),

  // Python's tree mirrors PyCharm's colour page (PythonColorsPage.java): every key the editor can
  // restyle, in the page's order. Language-scoped like java.*: shared-token attributes reuse the
  // Language Defaults token, so an override shadows it inside Python editors only and unset values
  // keep falling back to the scheme default, as JetBrains' fallback keys do.
  py("pyNumber", "Number", "number"),
  py("pyKeyword", "Keyword", "keyword"),
  py("pyLineComment", "Line comment", "comment"),
  py("pyBytes", "String › Binary (bytes)", "python-bytes"),
  py("pyString", "String › Text (unicode)", "string"),
  py("pyValidEscape", "String › Escape sequence › Valid", "escape"),
  py("pyInvalidEscape", "String › Escape sequence › Invalid", "invalid"),
  py("pyFString", "String › f-string › Expression braces", "python-fstring"),
  py("pyFormat", "String › f-string › Format spec number", "python-format"),
  py("pyDocstring", "Docstring › Text", "docstring", { defaultItalic: true }),
  py("pyDocstringTag", "Docstring › Tag", "python-docstring-tag"),
  py("pyDocstringKeyword", "Docstring › Keyword", "python-docstring-keyword"),
  py("pyOperationSign", "Braces and Operators › Operation sign", "punct"),
  py("pyParentheses", "Braces and Operators › Parentheses", "python-parentheses"),
  py("pyBrackets", "Braces and Operators › Brackets", "python-brackets"),
  py("pyBraces", "Braces and Operators › Braces", "python-braces"),
  py("pyFunctionDeclaration", "Functions › Function definition", "function"),
  py("pyNestedFunction", "Functions › Nested function definition", "python-nested-function"),
  py("pyFunctionCall", "Functions › Function call", "function-call"),
  py("pyMethodCall", "Functions › Method call", "python-method-call"),
  py("pyParameter", "Parameters › Parameter", "param"),
  py("pySelf", "Parameters › 'self' parameter", "self"),
  py("pyKeywordArg", "Keyword argument", "keyword-arg"),
  py("pyPredefinedDefinition", "Special names › Definition", "python-predefined-definition"),
  py("pyPredefinedUsage", "Special names › Usage", "python-predefined-usage"),
  py("pyBuiltin", "Special names › Built-in name", "python-builtin"),
  py("pyDecorator", "Special names › Decorator", "annotation"),
  py("pyClassDefinition", "Classes › Class definition", "type"),
  py("pyAnnotation", "Type annotation", "python-annotation"),
  py("pyLocalVariable", "Identifiers › Local variables", "python-local-variable"),
  py("pyTypeParameter", "Identifiers › Type parameters", "python-type-parameter"),
  py("pyGlobalVariable", "Identifiers › Global variable", "python-global-variable"),
  py("pyInstanceAttribute", "Identifiers › Instance attribute", "python-instance-attribute"),
  py("pyClassAttribute", "Identifiers › Class attribute", "python-class-attribute"),
  py("pyConstant", "Identifiers › Constant", "python-constant"),
  py("pyProperty", "Identifiers › Property", "python-property"),
  {
    id: "pyStaticSymbol",
    name: "Identifiers › Static symbol",
    path: ["Python"],
    language: "Python",
    token: "python-static",
    italicOnly: true,
    defaultItalic: false,
  },
  syn("shellCommand", "Command", ["Shell Script"], "shell-command"),
  syn("mdHeading", "Heading", ["Markdown"], "markup-heading", { defaultBold: true }),
  syn("mdCode", "Code span", ["Markdown"], "markup-code"),
  syn("mdLink", "Link", ["Markdown"], "link", { defaultEffect: "underline" }),
  syn("regexp", "Regular expression", ["RegExp"], "regexp"),
  // IntelliJ's JSON page (JsonSyntaxHighlighterFactory): punctuation and property keys have colours of
  // their own, unset they keep the Language Defaults' punctuation and property; the rest shadow the
  // Language Defaults token inside JSON editors only.
  json("jsonBraces", "Braces", "json-braces", "punct"),
  json("jsonBrackets", "Brackets", "json-brackets", "punct"),
  json("jsonColon", "Colon", "json-colon", "punct"),
  json("jsonComma", "Comma", "json-comma", "punct"),
  json("jsonKeyword", "Keyword", "keyword"),
  json("jsonNumber", "Number", "number"),
  json("jsonPropertyKey", "Property key", "json-property-key", "property"),
  json("jsonString", "String", "string"),
  json("jsonValidEscape", "Valid escape sequence", "escape"),
  json("jsonInvalidEscape", "Invalid escape sequence", "invalid"),
];

const JS = "JavaScript and TypeScript";
const SCHEME_LANGUAGES = {
  csharp: "C#",
  cpp: "C/C++",
  go: "Go",
  java: "Java",
  javascript: JS,
  julia: "Julia",
  kotlin: "Kotlin",
  php: "PHP",
  rust: "Rust",
  sql: "SQL",
} as const;
/** Languages that scope their overrides into a per-language editor block; Python and JSON ship their own attributes. */
const SCHEME_LANGUAGE_SCOPES = { ...SCHEME_LANGUAGES, json: "JSON", python: "Python", scala: "Scala" } as const;
/** `data-language` of the editors a page styles, where they are not the page's own name. */
const SCHEME_EDITORS: Record<string, readonly string[]> = {
  [JS]: ["JavaScript", "JSX", "TypeScript", "TSX", "Angular TypeScript", "Svelte"],
  "C/C++": ["C", "C++"],
};

const GO_SCHEME_TOKENS = new Map([
  ["packageReference", "go-package"],
  ["className", "go-type"],
  ["functionCall", "go-call"],
]);

export const ATTRIBUTES: readonly AttributeDef[] = [
  ...BASE_ATTRIBUTES,
  ...Object.entries(SCHEME_LANGUAGES).flatMap(([id, language]) =>
    BASE_ATTRIBUTES.filter(
      // WebStorm's page has a Decorator instead of Metadata.
      (a) => a.path[0] === LD && !/^(semantic|bracket)\d$/.test(a.id) && !(language === JS && a.id === "metadata"),
    ).map((a) => {
      const token = id === "go" ? GO_SCHEME_TOKENS.get(a.id) : undefined;
      return {
        ...a,
        ...(token && { token, fg: `--syn-${token}` }),
        id: `${id}.${a.id}`,
        path: [language, ...a.path.slice(1)],
        language,
      };
    }),
  ),
  // WebStorm's JavaScript / TypeScript page: the whole `@Name` of a decorator, and module-level functions.
  { ...syn("javascript.decorator", "Decorator", [JS], "decorator"), language: JS },
  {
    ...syn("javascript.globalFunction", "Identifiers › Global function", [JS], "global-function", {
      inherit: "function",
    }),
    language: JS,
  },
  // WebStorm's Exported variable: a module variable that is imported or exported.
  {
    ...syn("javascript.exportedVariable", "Identifiers › Exported variable", [JS], "javascript-exported-variable", {
      inherit: "identifier",
    }),
    language: JS,
  },
  // WebStorm's Instance / Static member function: a method's declaration and its calls.
  ...(
    [
      ["instanceMethod", "Identifiers › Instance method", "javascript-instance-method"],
      ["staticMethod", "Identifiers › Static method", "javascript-static-method"],
    ] as const
  ).map(([id, name, token]) => ({
    ...syn(`javascript.${id}`, name, [JS], token, { inherit: "function", defaultItalic: id === "staticMethod" }),
    language: JS,
  })),
  // WebStorm's TypeScript kinds of type: unset, they keep the class name's colour.
  ...(
    [
      ["interface", "Classes › Interface name", "javascript-interface"],
      ["typeAlias", "Classes › Type alias", "javascript-type-alias"],
      ["typeParameter", "Classes › Type parameter", "javascript-type-parameter"],
    ] as const
  ).map(([id, name, token]) => ({
    ...syn(`javascript.${id}`, name, [JS], token, { inherit: "type" }),
    language: JS,
  })),
  // IntelliJ's Java kinds of type: unset, they keep the class name's colour (type parameters have
  // their own in the built-in themes).
  ...(
    [
      ["interface", "Classes › Interface name", "java-interface"],
      ["abstractClass", "Classes › Abstract class name", "java-abstract-class"],
      ["enum", "Classes › Enum name", "java-enum"],
      ["typeParameter", "Classes › Type parameter", "java-type-parameter"],
    ] as const
  ).map(([id, name, token]) => ({
    ...syn(`java.${id}`, name, ["Java"], token, { inherit: "type" }),
    language: "Java",
  })),
  // Rider's C# kinds of type: unset, they keep the class name's colour.
  ...(
    [
      ["interface", "Classes › Interface name", "csharp-interface"],
      ["enum", "Classes › Enum name", "csharp-enum"],
      ["struct", "Classes › Struct name", "csharp-struct"],
      ["typeParameter", "Classes › Type parameter", "csharp-type-parameter"],
    ] as const
  ).map(([id, name, token]) => ({
    ...syn(`csharp.${id}`, name, ["C#"], token, { inherit: "type" }),
    language: "C#",
  })),
  // Rider colours the predefined types (`int`, `string`, `bool`, …) as keywords.
  {
    ...syn("csharp.predefinedKeyword", "Classes › Predefined type", ["C#"], "csharp-predefined-type", {
      inherit: "keyword",
    }),
    language: "C#",
  },
  // Rider colours the control-flow keywords (`if`, `return`, `throw`, …) apart from other keywords.
  {
    ...syn("csharp.controlFlowKeyword", "Keyword › Control flow keyword", ["C#"], "csharp-control-flow", {
      inherit: "keyword",
    }),
    language: "C#",
  },
  // IntelliJ's Java › Reassigned local variable / parameter: underlined, otherwise the variable's own style.
  ...(
    [
      ["reassignedLocal", "Variables › Reassigned local variable", "java-reassigned-local", "variable"],
      ["reassignedParameter", "Parameters › Reassigned parameter", "java-reassigned-parameter", "param"],
    ] as const
  ).map(([id, name, token, inherit]) => ({
    ...syn(`java.${id}`, name, ["Java"], token, { inherit, defaultEffect: "underline" }),
    language: "Java",
  })),
  // RustRover's own Rust keys: unset, each keeps the colour the generic mapping gives it.
  ...(
    [
      ["rust.macro", "Functions › Macro", "rust-macro", "decorator"],
      ["rust.self", "Parameters › Self parameter", "rust-self", "keyword"],
      ["rust.enum", "Types › Enum", "rust-enum", "type"],
      ["rust.enumVariant", "Types › Enum variant", "rust-enum-variant", "constant"],
      ["rust.trait", "Types › Trait", "rust-trait", "type"],
      ["rust.typeParameter", "Types › Type parameter", "rust-type-parameter", "type"],
      ["rust.lifetime", "Lifetime", "rust-lifetime", "decorator"],
      ["rust.formatSpecifier", "Format specifier", "rust-format-specifier", "escape"],
    ] as const
  ).map(([id, name, token, inherit]) => ({ ...syn(id, name, ["Rust"], token, { inherit }), language: "Rust" })),
  {
    id: "sqlStatementToExecute",
    name: "Statement to execute",
    path: ["SQL"],
    effect: "--border-sql-statement",
    bg: "--bg-sql-statement",
  },
  // DataGrip's SQL names.
  ...(
    [
      ["table", "Table", "sql-table", "type"],
      ["column", "Column", "sql-column", "property"],
      ["alias", "Alias", "sql-alias", "variable"],
    ] as const
  ).map(([id, name, token, inherit]) => ({ ...syn(`sql.${id}`, name, ["SQL"], token, { inherit }), language: "SQL" })),
  {
    ...syn("java.staticMethodCall", "Identifiers › Static method call", ["Java"], "java-static-method-call", {
      inherit: "function-call",
      defaultItalic: true,
    }),
    language: "Java",
  },
  // IntelliJ's Java › Class Fields: unset, each keeps the Language Defaults instance / static field style.
  ...(
    [
      ["instanceField", "Class Fields › Instance field", "java-instance-field", "property", false],
      ["instanceFinalField", "Class Fields › Instance final field", "java-instance-final-field", "property", false],
      ["staticField", "Class Fields › Static field", "java-static-field", "static-property", true],
      ["staticFinalField", "Class Fields › Constant (static final field)", "java-constant", "static-property", true],
    ] as const
  ).map(([id, name, token, inherit, italic]) => ({
    ...syn(`java.${id}`, name, ["Java"], token, { inherit, defaultItalic: italic }),
    language: "Java",
  })),
  // IntelliJ's Scala page: declaration roles with their own colours. Unset, each keeps the
  // Language Defaults token its `inherit` names; the built-in themes alias every token to it.
  ...(
    [
      ["class", "Classes › Class", "scala-class", "type"],
      ["trait", "Classes › Trait", "scala-trait", "type"],
      ["object", "Classes › Object", "scala-object", "type"],
      ["enum", "Classes › Enum", "scala-enum", "type"],
      ["enumEntry", "Classes › Enum entry", "scala-enum-entry", "constant"],
      ["typeAlias", "Classes › Type alias", "scala-type-alias", "type"],
      ["typeParameter", "Classes › Type parameter", "scala-type-parameter", "java-type-parameter"],
      ["val", "Identifiers › Value (val)", "scala-val", "property"],
      ["var", "Identifiers › Variable (var)", "scala-var", "property"],
      ["localVariable", "Identifiers › Local variable", "scala-local-variable", "variable"],
      ["patternVariable", "Identifiers › Pattern variable", "scala-pattern-variable", "variable"],
      ["implicitParameter", "Parameters › Implicit parameter", "scala-implicit-parameter", "param"],
      ["docCommentTag", "Comments › Scaladoc tag", "scala-doc-comment-tag", "doc-comment-tag"],
    ] as const
  ).map(([id, name, token, inherit]) => ({
    ...syn(`scala.${id}`, name, ["Scala"], token, { inherit, defaultItalic: id === "enumEntry" }),
    language: "Scala",
  })),
  // IntelliJ's Kotlin page: calls of top-level functions, and enum entries (IntelliJ falls back to
  // static method and static field, which are a function call and a constant here).
  ...(
    [
      ["extensionCall", "Identifiers › Extension function call", "kotlin-extension-call", "function-call"],
      ["packageCall", "Identifiers › Package-level function call", "kotlin-package-call", "function-call"],
      ["enumEntry", "Classes › Enum entry", "kotlin-enum-entry", "constant"],
      ["typeParameter", "Classes › Type parameter", "kotlin-type-parameter", "java-type-parameter"],
    ] as const
  ).map(([id, name, token, inherit]) => ({
    ...syn(`kotlin.${id}`, name, ["Kotlin"], token, { inherit, defaultItalic: id === "enumEntry" }),
    language: "Kotlin",
  })),
  ...[
    ["brackets", "Brackets", "bracket"],
    ["separator", "Comma and semicolon", "separator"],
    ["scriptTag", "PHP tags", "processing-instruction"],
    ["staticField", "Static field", "static-property"],
  ].map(([id, name, token]) => ({
    ...syn(`php.${id}`, name!, ["PHP"], token!, id === "staticField" ? { defaultItalic: true } : {}),
    language: "PHP",
  })),
  // PHP-specific roles inherit the broader role until the scheme distinguishes them.
  ...(
    [
      ["namedArgument", "Identifiers › Named argument", "php-named-argument", "param"],
      ["this", "Identifiers › $this", "php-this", "param"],
      ["promotedProperty", "Identifiers › Promoted property", "php-promoted-property", "param"],
      ["enumCase", "Classes › Enum case", "php-enum-case", "constant"],
      ["classConstant", "Identifiers › Class constant", "php-class-constant", "constant"],
      ["classReference", "Classes › Class reference", "php-class-reference", "type"],
      ["cast", "Braces and Operators › Cast", "php-cast", "builtin-type"],
      ["attributeBracket", "Attributes › Attribute brackets", "php-attribute-bracket", "decorator"],
    ] as const
  ).map(([id, name, token, inherit]) => ({
    ...syn(`php.${id}`, name, ["PHP"], token, { inherit, defaultItalic: inherit === "constant" }),
    language: "PHP",
  })),
];

// --- scheme base values ------------------------------------------------------

/** Variables a scheme sets: every attribute variable plus the editor tokens derived from them. */
const SCHEME_VARS = new Set<string>([
  ...ATTRIBUTES.flatMap((a) => [a.fg, a.bg, a.effect, a.stripe].filter((v): v is string => !!v)),
  // Font style of token-less attributes (`overrideDeclarations` writes them for custom schemes too).
  ...ATTRIBUTES.flatMap((a) => {
    const base = a.fg ?? a.effect;
    return !a.token && a.fontStyle && base
      ? [`${base}-bold`, `${base}-italic`, `${a.effect ?? base}-effect`, `${a.effect ?? base}-effect-thickness`]
      : [];
  }),
  "--syn-comment-style",
  "--syn-doc-comment-tag-effect",
  "--editor-error-decoration",
  "--editor-error-decoration-thickness",
  "--editor-warning-decoration",
  "--editor-warning-decoration-thickness",
  "--editor-warning-background",
  "--border-gutter",
  "--border-indent-guide-active",
  "--fg-fold-marker",
  "--bg-editor-inline",
  "--fg-completion-match",
  "--fg-search-match",
  // The Find in Files preview's match colour (IntelliJ's SEARCH_RESULT_ATTRIBUTES), on the scheme's text.
  "--bg-search-result",
  "--matched-brace-weight",
  "--bg-matched-tag",
]);

/**
 * Whether a theme's tokens paint the editor: the variables a colour scheme declares (`--syn-*`
 * and the attribute variables). A theme contributing only interface colours has no scheme to offer.
 */
export function isEditorPalette(tokens: Record<string, string> | undefined): boolean {
  if (!tokens) return false;
  return Object.keys(tokens).some((name) => name.startsWith("--syn-") || SCHEME_VARS.has(name));
}

type Vars = Map<string, string>;

/** Top-level `selector { decls }` blocks of a stylesheet (nested at-rules skipped). */
function blocks(css: string): Array<{ selectors: string[]; decls: Vars }> {
  const out: Array<{ selectors: string[]; decls: Vars }> = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0;
  let start = 0;
  let selector = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0) {
        selector = text.slice(start, i).trim();
        start = i + 1;
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        if (!selector.startsWith("@")) {
          const decls: Vars = new Map();
          for (const m of text.slice(start, i).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) decls.set(m[1]!, m[2]!.trim());
          out.push({ selectors: splitSelectors(selector), decls });
        }
        start = i + 1;
      }
    }
  }
  return out;
}

/** A selector list split at its top-level commas, not those inside `:not(…)`. */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out;
}

/** One probe for every red-green match. A fresh document per selector piled up detached documents. */
let redGreenProbe: HTMLElement | undefined;

/** Whether a `[data-red-green]` rule of tokens.css applies to a window showing built-in scheme `id`. */
function redGreenApplies(id: SchemeId, selector: string): boolean {
  if (!selector.includes("[data-red-green]") || typeof document === "undefined") return false;
  const root = (redGreenProbe ??= document.implementation.createHTMLDocument("").documentElement);
  root.removeAttribute("data-theme");
  root.removeAttribute("data-red-green");
  root.removeAttribute("data-contrast");
  root.removeAttribute("data-color-theme");
  root.dataset.theme = themeKind(id);
  root.dataset.redGreen = "";
  if (id === "dark-hc") root.dataset.contrast = "high";
  else if (id !== "light" && id !== "dark") root.dataset.colorTheme = id;
  try {
    return root.matches(selector);
  } catch {
    return false;
  }
}

function themeSelectors(id: SchemeId): string[] {
  if (id === "light") return [':root[data-theme="light"]'];
  if (id === "dark-hc") return [':root[data-theme="dark-hc"]', ':root[data-theme="dark"][data-contrast="high"]'];
  if (id === "dark") return [':root[data-theme="dark"]'];
  return [`:root[data-theme="${themeKind(id)}"]`, ":root[data-color-theme]", `:root[data-color-theme="${id}"]`];
}

let source: string = tokensCss;
let parsed: ReturnType<typeof blocks> | null = null;
const resolvedCache = new Map<string, Vars>();

/** Replaces the token source (tests: CSS `?raw` imports are empty under vitest). */
export function _setSchemeSource(css: string) {
  source = css;
  parsed = null;
  resolvedCache.clear();
}

/**
 * All tokens of a theme with `var()` references resolved (so they survive under another theme);
 * with `redGreen`, as Adjust colors for red-green vision deficiency recolours it. `fixed` values
 * replace the theme's own and are kept as written, and the tokens derived from them follow them.
 */
export function schemeTokens(id: SchemeId, css: string = source, redGreen = false, fixed?: Vars): Vars {
  const key = redGreen ? `${id}+red-green` : id;
  const cacheable = css === source && !fixed?.size;
  const cached = cacheable ? resolvedCache.get(key) : undefined;
  if (cached) return cached;
  const merged = declaredSchemeTokens(id, css, redGreen);
  const resolve = (value: string, depth = 0): string =>
    depth > 8
      ? value
      : value.replace(
          /var\((--[\w-]+)(?:\s*,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g,
          (_m, name: string, fallback?: string) => {
            const own = fixed?.get(name);
            if (own !== undefined) return own;
            const v = merged.get(name);
            return v !== undefined
              ? resolve(v, depth + 1)
              : fallback !== undefined
                ? resolve(fallback.trim(), depth + 1)
                : `var(${name})`;
          },
        );
  const out: Vars = new Map();
  for (const [k, v] of merged) out.set(k, fixed?.get(k) ?? resolve(v));
  for (const [k, v] of fixed ?? []) out.set(k, v);
  if (cacheable) resolvedCache.set(key, out);
  return out;
}

/** The tokens of a theme as tokens.css declares them, `var()` references kept. */
function declaredSchemeTokens(id: SchemeId, css: string = source, redGreen = false): Vars {
  const all = css === source ? (parsed ??= blocks(css)) : blocks(css);
  const own = themeSelectors(id);
  const merged: Vars = new Map();
  for (const b of all) if (b.selectors.includes(":root")) for (const [k, v] of b.decls) merged.set(k, v);
  for (const b of all) if (b.selectors.some((s) => own.includes(s))) for (const [k, v] of b.decls) merged.set(k, v);
  if (redGreen)
    for (const b of all)
      if (b.selectors.some((s) => redGreenApplies(id, s))) for (const [k, v] of b.decls) merged.set(k, v);
  return merged;
}

/**
 * Python tokens that fall back to another token (`--syn-python-method-call: var(--syn-function-call)`)
 * get their value on `:root`, so a Python block overriding that token alone never reaches them.
 * Returns `[token, fallback]` pairs to re-declare there, in dependency order, for the tokens of
 * scheme `id` whose fallback `declared` overrides and that `declared` does not set itself: a
 * Python Function call override then also colours method calls, as PY.METHOD_CALL falls back to
 * PY.FUNCTION_CALL in PyCharm.
 */
function pythonFallbacks(
  id: string,
  customs: CustomColorSchemes,
  redGreen: boolean,
  declared: Iterable<string>,
): Array<[string, string]> {
  const builtin = isBuiltinTheme(id);
  const base = builtin ? id : (contributedScheme(id)?.kind ?? customs[id]?.parent ?? "light");
  const tokens = declaredSchemeTokens(base, source, redGreen && builtin);
  const set = new Set(declared);
  const out: Array<[string, string]> = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const [key, value] of tokens) {
      const fallback = /^var\((--syn-[\w-]+)\)$/.exec(value.trim())?.[1];
      if (!key.startsWith("--syn-python-") || set.has(key) || !fallback || !set.has(fallback)) continue;
      out.push([key, fallback]);
      set.add(key);
      grew = true;
    }
  }
  return out;
}

/** The scheme the editor shows for `setting` under the current theme. */
export function effectiveScheme(
  setting: string | undefined,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
  customs: CustomColorSchemes = {},
): string {
  if (setting && (isBuiltinTheme(setting) || Object.hasOwn(customs, setting) || contributedScheme(setting)))
    return setting;
  return themeScheme(root);
}

/** Light or dark: a built-in scheme's theme kind, a custom scheme's parent, a theme plugin's theme kind (null: unknown). */
export function schemeKind(id: string | undefined, customs: CustomColorSchemes = {}): "light" | "dark" | null {
  if (isBuiltinTheme(id)) return themeKind(id);
  const palette = contributedScheme(id);
  if (palette) return palette.kind;
  return (id && customSchemes(customs)[id]?.parent) || null;
}

/**
 * The scheme setting once the IDE theme has turned `kind`, or null to keep it: a chosen scheme
 * of the other kind gives way to the theme's own, so a light theme doesn't keep a dark editor.
 */
export function schemeAfterThemeChange(
  setting: string | undefined,
  kind: "light" | "dark",
  customs: CustomColorSchemes = {},
): string | null {
  const current = schemeKind(setting, customs);
  return current && current !== kind ? "theme-default" : null;
}

/** Scheme belonging to the active IDE theme (`data-theme` / `data-contrast`). */
export function themeScheme(
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): SchemeId {
  if (!root) return "light";
  if (isBuiltinTheme(root.dataset.colorTheme)) return root.dataset.colorTheme;
  if (root.dataset.theme === "light") return "light";
  return root.dataset.contrast === "high" || root.dataset.theme === "dark-hc" ? "dark-hc" : "dark";
}

/** An explicit Bold / regular attribute: the editor's configured bold or main weight. */
export function boldWeight(bold: boolean): string {
  return bold ? "var(--fw-code-bold, 700)" : "var(--fw-code, 400)";
}

export const EFFECT_CSS: Record<string, (c: string) => string> = {
  underline: (c) => `underline ${c}`,
  boldUnderline: (c) => `underline ${c}`,
  boldDotted: (c) => `underline dotted ${c}`,
  wave: (c) => `underline wavy ${c}`,
  strikeout: (c) => `line-through ${c}`,
  none: () => "none",
};

type LanguageAttributes = Record<string, TextAttributesOverride>;

const plain = { bold: false, italic: false };

/** Rider's C# colours (its Rider Islands Dark / Rider Light schemes: DEFAULT_* and ReSharper keys). */
function riderCsharp(c: {
  keyword: string;
  text: string;
  member: string;
  method: string;
  type: string;
  valueType: string;
  number: string;
  string: string;
  escape: string;
  comment: string;
  docTag: string;
  predefined: string;
}): LanguageAttributes {
  const attrs: LanguageAttributes = {
    keyword: { foreground: c.keyword, ...plain },
    literalKeyword: { foreground: c.keyword, ...plain },
    identifier: { foreground: c.text, ...plain },
    parameter: { foreground: c.text, ...plain },
    globalVariable: { foreground: c.text, ...plain },
    operator: { foreground: c.text, ...plain },
    packageReference: { foreground: c.type, ...plain },
    className: { foreground: c.type, ...plain },
    interface: { foreground: c.type, ...plain },
    typeParameter: { foreground: c.type, ...plain },
    metadata: { foreground: c.type, ...plain },
    enum: { foreground: c.valueType, ...plain },
    struct: { foreground: c.valueType, ...plain },
    constant: { foreground: c.member, bold: true, italic: false },
    field: { foreground: c.member, ...plain },
    staticField: { foreground: c.member, ...plain },
    functionDeclaration: { foreground: c.method, ...plain },
    functionCall: { foreground: c.method, ...plain },
    predefined: { foreground: c.predefined },
    number: { foreground: c.number, ...plain },
    string: { foreground: c.string, ...plain },
    docCommentTagValue: { foreground: c.string },
    escape: { foreground: c.escape, ...plain },
    lineComment: { foreground: c.comment, bold: false, italic: true },
    docComment: { foreground: c.comment, bold: false, italic: true },
    docCommentTag: { foreground: c.docTag },
    docCommentMarkup: { foreground: c.docTag },
  };
  return scopedTo("csharp", attrs);
}

const scopedTo = (language: string, attrs: LanguageAttributes): LanguageAttributes =>
  Object.fromEntries(Object.entries(attrs).map(([id, value]) => [`${language}.${id}`, value]));

/**
 * RustRover's Rust colours: the Islands Dark / IntelliJ Light DEFAULT_* keys under its org.rust.*
 * keys (RustDarcula and RustIslandsDark, the parent and own keys of Islands Dark / RustDefault).
 * Complete, so an imported scheme's base (Rider's) leaves Rust editors as RustRover shows them.
 */
function rustRover(c: {
  keyword: string;
  text: string;
  crate: string;
  member: string;
  function: string;
  type: string;
  number: string;
  string: string;
  escape: string;
  comment: { foreground: string; italic: boolean };
  docComment: string;
  docTag: string;
  docTagValue: string;
  metadata: string;
  macro: string;
  self: string;
  static: string;
  enumVariant: string;
  trait: string;
  typeParameter: string;
}): LanguageAttributes {
  return scopedTo("rust", {
    keyword: { foreground: c.keyword, ...plain },
    literalKeyword: { foreground: c.keyword, ...plain },
    predefinedType: { foreground: c.keyword, ...plain },
    identifier: { foreground: c.text, ...plain },
    parameter: { foreground: c.text, ...plain },
    globalVariable: { foreground: c.text, ...plain },
    operator: { foreground: c.text, ...plain },
    packageReference: { foreground: c.crate, ...plain },
    className: { foreground: c.type, ...plain },
    constant: { foreground: c.member, bold: false, italic: true },
    field: { foreground: c.member, ...plain },
    staticField: { foreground: c.static, ...plain },
    functionDeclaration: { foreground: c.function, ...plain },
    functionCall: { foreground: c.function, ...plain },
    number: { foreground: c.number, ...plain },
    string: { foreground: c.string, ...plain },
    escape: { foreground: c.escape, ...plain },
    lineComment: { ...c.comment, bold: false },
    docComment: { foreground: c.docComment, bold: false, italic: true },
    docCommentTag: { foreground: c.docTag },
    docCommentTagValue: { foreground: c.docTagValue },
    docCommentMarkup: { foreground: c.docTag },
    metadata: { foreground: c.metadata, ...plain },
    macro: { foreground: c.macro, ...plain },
    self: { foreground: c.self, ...plain },
    // Italic, unlike Rider's C# enums and structs: RustRover's own default for enums and their variants.
    enum: { foreground: c.type, bold: false, italic: true },
    enumVariant: { foreground: c.enumVariant, bold: false, italic: true },
    trait: { foreground: c.trait, ...plain },
    typeParameter: { foreground: c.typeParameter, ...plain },
    lifetime: { foreground: c.typeParameter, bold: false, italic: true },
  });
}

/** Rider's SQL colours, as it shows SQL injected into a C# string (Rider Islands Dark / Rider Light). */
function riderSql(c: {
  keyword: string;
  text: string;
  table: string;
  column: string;
  function: string;
  number: string;
  string: string;
  comment: string;
}): LanguageAttributes {
  return scopedTo("sql", {
    keyword: { foreground: c.keyword, ...plain },
    literalKeyword: { foreground: c.keyword, ...plain },
    identifier: { foreground: c.text, ...plain },
    parameter: { foreground: c.text, ...plain },
    operator: { foreground: c.text, ...plain },
    predefinedType: { foreground: c.keyword, ...plain },
    functionCall: { foreground: c.function, ...plain },
    predefinedFunction: { foreground: c.function, ...plain },
    number: { foreground: c.number, ...plain },
    string: { foreground: c.string, ...plain },
    lineComment: { foreground: c.comment, ...plain },
    table: { foreground: c.table, ...plain },
    column: { foreground: c.column, ...plain },
    alias: { foreground: c.column, bold: false, italic: true },
  });
}

/**
 * The colours Rider gives C# and RustRover gives Rust in the built-in schemes: the defaults of those
 * pages, scoped to that language's editors.
 */
const LANGUAGE_DEFAULTS: Partial<Record<string, LanguageAttributes>> = {
  dark: {
    ...riderCsharp({
      keyword: "#6c95eb",
      text: "#bdbdbd",
      member: "#66c3cc",
      method: "#39cc9b",
      type: "#c191ff",
      valueType: "#e1bfff",
      number: "#ed94c0",
      string: "#c9a26d",
      escape: "#d688d4",
      comment: "#85c46c",
      docTag: "#487d34",
      predefined: "#f0f0f0",
    }),
    ...rustRover({
      keyword: "#cf8e6d",
      text: "#bcbec4",
      crate: "#8d91dc",
      member: "#c77dbb",
      function: "#56a8f5",
      type: "#86985d",
      number: "#2aacb8",
      string: "#6aab73",
      escape: "#cf8e6d",
      comment: { foreground: "#7a7e85", italic: false },
      docComment: "#5f826b",
      docTag: "#67a37c",
      docTagValue: "#abadb3",
      metadata: "#b3ae60",
      macro: "#4eade5",
      self: "#d98eb3",
      static: "#9876aa",
      enumVariant: "#6da1ab",
      trait: "#8d91dc",
      typeParameter: "#20999d",
    }),
  },
  light: {
    ...riderCsharp({
      keyword: "#0f54d6",
      text: "#383838",
      member: "#0093a1",
      method: "#00855f",
      type: "#6b2fba",
      valueType: "#300073",
      number: "#ab2f6b",
      string: "#8c6c41",
      escape: "#941290",
      comment: "#248700",
      docTag: "#8bc775",
      predefined: "#000000",
    }),
    ...rustRover({
      keyword: "#0033b3",
      text: "#080808",
      crate: "#835dda",
      member: "#871094",
      function: "#00627a",
      type: "#a04908",
      number: "#1750eb",
      string: "#067d17",
      escape: "#0037a6",
      comment: { foreground: "#8c8c8c", italic: true },
      docComment: "#8c8c8c",
      docTag: "#8c8c8c",
      docTagValue: "#3d3d3d",
      metadata: "#9e880d",
      macro: "#c27203",
      self: "#1c5dfe",
      static: "#871094",
      enumVariant: "#0e7fc5",
      trait: "#835dda",
      typeParameter: "#007e8a",
    }),
  },
};

/**
 * Rider's SQL colours in the built-in schemes. Rider shows them on SQL injected into a C# string, so they
 * apply to such a fragment only, in C# and Go (see `EMBEDDED_SQL`): SQL files and consoles keep the
 * Language Defaults.
 */
const EMBEDDED_SQL_DEFAULTS: Partial<Record<string, LanguageAttributes>> = {
  dark: riderSql({
    keyword: "#6c95eb",
    text: "#bdbdbd",
    table: "#c191ff",
    column: "#6c95eb",
    function: "#39cc9b",
    number: "#ed94c0",
    string: "#c9a26d",
    comment: "#85c46c",
  }),
  light: riderSql({
    keyword: "#0f54d6",
    text: "#383838",
    table: "#6b2fba",
    column: "#0f54d6",
    function: "#00855f",
    number: "#ab2f6b",
    string: "#8c6c41",
    comment: "#248700",
  }),
};

/**
 * The built-in defaults of `table` for scheme `id`: its own or, imported, its parent's. The red-green
 * variant and followed plugin themes supply their own syntax palettes over a built-in scheme.
 */
function builtInDefaults(
  table: Partial<Record<string, LanguageAttributes>>,
  id: string,
  customs: CustomColorSchemes,
  useThemePalette: boolean,
): LanguageAttributes | undefined {
  const custom = customs[id];
  if (!custom) return useThemePalette ? undefined : table[id];
  return table[custom.parent];
}

function withCustom(
  defaults: LanguageAttributes | undefined,
  custom: CustomColorSchemes[string] | undefined,
): LanguageAttributes | undefined {
  if (!custom) return defaults;
  return defaults ? { ...defaults, ...custom.attributes } : custom.attributes;
}

/**
 * The language-scoped attributes a scheme gives a file of the language before user overrides: the colours
 * of the language's JetBrains IDE (Rider's C#, RustRover's Rust) for the scheme or, imported, its parent,
 * under the imported scheme's own. What the settings resolve and preview.
 */
export function fileLanguageAttributes(
  id: string,
  customs: CustomColorSchemes = {},
  useThemePalette = false,
): LanguageAttributes | undefined {
  return withCustom(builtInDefaults(LANGUAGE_DEFAULTS, id, customs, useThemePalette), customs[id]);
}

/**
 * Every language-scoped attribute the scheme's CSS carries: {@link fileLanguageAttributes} and, for the SQL
 * fragment of a C# string, Rider's SQL colours under the imported scheme's own.
 */
export function schemeLanguageAttributes(
  id: string,
  customs: CustomColorSchemes = {},
  useThemePalette = false,
): LanguageAttributes | undefined {
  const defaults = builtInDefaults(LANGUAGE_DEFAULTS, id, customs, useThemePalette);
  const sql = builtInDefaults(EMBEDDED_SQL_DEFAULTS, id, customs, useThemePalette);
  return withCustom(defaults || sql ? { ...defaults, ...sql } : undefined, customs[id]);
}

/** Rider's SQL colours are its look of SQL injected into a C# string: the fragment, not SQL files or consoles. */
const EMBEDDED_SQL = '.cm-editor .cm-embedded-sql[data-language="SQL"]';

/**
 * The line weight of an effect, for `text-decoration-thickness`. WebKit before Safari 26.2 rejects a
 * `text-decoration` shorthand that carries a thickness, so the weight travels in its own variable,
 * `<effect variable>-thickness`, which every renderer of an effect reads after the shorthand.
 */
const EFFECT_THICKNESS: Record<string, string> = { boldUnderline: "2px", boldDotted: "2px" };

/** An effect variable and its thickness. Both are always written: an `auto` resets a bold value set below. */
function effectDeclarations(name: string, effect: string, color: string): Array<[string, string]> {
  return [
    [name, EFFECT_CSS[effect]?.(color) ?? "none"],
    [`${name}-thickness`, EFFECT_THICKNESS[effect] ?? "auto"],
  ];
}

/** Explicitly removes a scheme colour; unlike an unset field, this must survive as an override. */
export const CLEAR_COLOR = "transparent";

const setOrCleared = (value: string | undefined) => isHexColor(value) || value === CLEAR_COLOR;

/** Declarations for the overrides of one scheme. */
export function overrideDeclarations(
  overrides: Record<string, TextAttributesOverride> | undefined,
  language?: string,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!overrides) return out;
  for (const attr of ATTRIBUTES) {
    if (attr.language !== language) continue;
    const o = overrides[attr.id];
    if (!o) continue;
    if (setOrCleared(o.foreground) && attr.fg) {
      // No foreground means the default text colour, not invisible text.
      const cleared = attr.fgOverlay ? "inherit" : attr.id === "text" ? CLEAR_COLOR : "var(--fg-editor)";
      const fg = o.foreground === CLEAR_COLOR ? cleared : o.foreground!;
      out.push([attr.fg, fg]);
      // Terminal prefers `--terminal-ansi-*`; keep it in sync with console `--ansi-*`.
      if (attr.fg.startsWith("--ansi-")) out.push([`--terminal-ansi-${attr.fg.slice("--ansi-".length)}`, fg]);
    }
    if (setOrCleared(o.background) && attr.bg) out.push([attr.bg, o.background]);
    if (setOrCleared(o.errorStripeColor) && attr.stripe) out.push([attr.stripe, o.errorStripeColor]);
    if (setOrCleared(o.effectColor) && attr.effect) out.push([attr.effect, o.effectColor]);
    if (attr.effect && (setOrCleared(o.effectColor) || o.effect)) {
      const style = o.effect ?? attr.defaultEffect ?? "wave";
      const color = setOrCleared(o.effectColor) ? o.effectColor! : `var(${attr.effect})`;
      if (attr.id === "error") out.push(...effectDeclarations("--editor-error-decoration", style, color));
      if (attr.id === "warning") out.push(...effectDeclarations("--editor-warning-decoration", style, color));
    }
    if (attr.token) {
      const t = attr.token;
      if (o.bold !== undefined) out.push([`--syn-${t}-bold`, boldWeight(o.bold)]);
      if (o.italic !== undefined) {
        out.push([`--syn-${t}-italic`, o.italic ? "italic" : "normal"]);
        if (t === "comment") out.push(["--syn-comment-style", o.italic ? "italic" : "normal"]);
      }
      if (setOrCleared(o.background)) out.push([`--syn-${t}-bg`, o.background]);
      if (o.effect)
        out.push(
          ...effectDeclarations(
            `--syn-${t}-effect`,
            o.effect,
            setOrCleared(o.effectColor) ? o.effectColor! : "currentColor",
          ),
        );
    } else if (attr.fontStyle) {
      // Token-less attributes whose renderer applies font style (the Git blame segments)
      // carry it on `--<fg>-*`, mirroring the token scheme's `--syn-<token>-*` family.
      const base = attr.fg ?? attr.effect;
      if (base) {
        if (o.bold !== undefined) out.push([`${base}-bold`, boldWeight(o.bold)]);
        if (o.italic !== undefined) out.push([`${base}-italic`, o.italic ? "italic" : "normal"]);
        if (o.effect)
          out.push(
            ...effectDeclarations(
              `${attr.effect ?? base}-effect`,
              o.effect,
              setOrCleared(o.effectColor) ? o.effectColor! : attr.effect ? `var(${attr.effect})` : "currentColor",
            ),
          );
      }
    }
  }
  return out;
}

export const isHexColor = (value: unknown): value is string =>
  typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);

/** Validate persisted imports too: settings files are user editable. */
export function customSchemes(raw: unknown): CustomColorSchemes {
  const out: CustomColorSchemes = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!/^custom-[\w-]+$/.test(id) || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    if (typeof v.name !== "string" || !v.name.trim() || (v.parent !== "light" && v.parent !== "dark")) continue;
    const attributes: Record<string, TextAttributesOverride> = {};
    if (v.attributes && typeof v.attributes === "object") {
      for (const attr of ATTRIBUTES) {
        const a = (v.attributes as Record<string, TextAttributesOverride>)[attr.id];
        if (!a || typeof a !== "object") continue;
        const safe: TextAttributesOverride = {};
        for (const key of ["foreground", "background", "effectColor", "errorStripeColor"] as const)
          if (isHexColor(a[key])) safe[key] = a[key];
        for (const key of ["bold", "italic"] as const) if (typeof a[key] === "boolean") safe[key] = a[key];
        if (a.effect && Object.hasOwn(EFFECT_CSS, a.effect)) safe.effect = a.effect;
        attributes[attr.id] = safe;
      }
    }
    out[id] = { name: v.name, parent: v.parent, attributes };
  }
  return out;
}

export interface SchemeListItem {
  id: string;
  name: string;
  /** A theme plugin's scheme: the contributing plugin, so a picker can group by it. */
  pluginId?: string;
  origin?: string;
  kind?: "light" | "dark";
}

/**
 * Every selectable scheme: the built-in ones, the imported ones, then the live theme plugins'
 * (grouped by plugin).
 */
export function listSchemes(
  customs: CustomColorSchemes = {},
  contributed: readonly ContributedScheme[] = useContributedSchemes.getState().schemes,
): SchemeListItem[] {
  return [
    ...SCHEMES,
    ...Object.entries(customSchemes(customs)).map(([id, s]) => ({ id, name: s.name })),
    ...schemeGroups(contributed).flatMap((group) =>
      group.schemes.map((s) => ({
        id: s.id,
        name: s.label,
        pluginId: group.pluginId,
        origin: group.origin,
        kind: s.kind,
      })),
    ),
  ];
}

/**
 * A scheme's tokens with a custom scheme's attributes and then `overrides` applied; tokens that
 * tokens.css derives from an overridden one follow it unless they are overridden themselves. With
 * `redGreen`, a built-in scheme's red-green variant; a custom scheme keeps its parent's own colours.
 * A theme plugin's scheme brings its theme's editor tokens over the built-in base, and those still
 * show when the theme changes. `themeTokens` are those of a plugin theme the scheme follows.
 */
export function resolvedSchemeTokens(
  id: string,
  customs: CustomColorSchemes = {},
  redGreen = false,
  overrides?: Record<string, TextAttributesOverride>,
  themeTokens?: Record<string, string>,
): Vars {
  const custom = customSchemes(customs)[id];
  const builtin = isBuiltinTheme(id);
  const palette = builtin ? undefined : contributedScheme(id);
  const base = builtin ? id : (palette?.kind ?? custom?.parent ?? "light");
  // A plugin theme the scheme follows paints over the built-in one, as its stylesheet does in the editor;
  // a theme plugin's own scheme does the same with its theme's editor tokens.
  const fixed: Vars = new Map([
    ...Object.entries(palette?.tokens ?? themeTokens ?? {}),
    ...overrideDeclarations(custom?.attributes),
    ...overrideDeclarations(overrides),
  ]);
  return new Map(schemeTokens(base, source, redGreen && builtin, fixed));
}

const hexIn = (value: string | undefined): string | undefined =>
  value?.match(/#(?:[0-9a-f]{3}|[0-9a-f]{6})\b/i)?.[0]?.toLowerCase();

/** The effect a scheme's CSS draws; `thickness` is its `-thickness` companion, which tells a bold line apart. */
const effectFromCss = (value: string | undefined, thickness?: string): TextAttributesOverride["effect"] => {
  if (!value) return undefined;
  if (/line-through/i.test(value)) return "strikeout";
  if (/wavy/i.test(value)) return "wave";
  if (/dotted/i.test(value)) return "boldDotted";
  if (/underline/i.test(value)) return thickness && thickness !== "auto" ? "boldUnderline" : "underline";
  if (/none/i.test(value)) return "none";
  return undefined;
};

const boldFromCss = (value: string | undefined): boolean | undefined => {
  if (!value) return undefined;
  if (/bold|[6-9]00/i.test(value)) return true;
  if (/normal|[1-5]00/i.test(value)) return false;
  return undefined;
};

const italicFromCss = (value: string | undefined): boolean | undefined => {
  if (!value) return undefined;
  if (/italic|oblique/i.test(value)) return true;
  if (/normal/i.test(value)) return false;
  return undefined;
};

/**
 * An attribute's token, then the tokens it falls back to: its `inherit`, then that Language Defaults
 * attribute's own `inherit` (Java's Constant → Static field → Instance field).
 */
export function inheritChain(attr: AttributeDef, suffix = ""): string[] {
  // A doc comment has its own colours and effects but sits inside the block comment's font.
  if (attr.token === "doc-comment" && (suffix === "-bold" || suffix === "-italic")) return ["doc-comment", "comment"];
  // Static calls take their colour from Function call, but their italic from Static symbol.
  if (attr.token === "java-static-method-call" && suffix === "-italic") return [attr.token, "static"];
  const chain = attr.token ? [attr.token] : [];
  for (let parent = attr.inherit; parent && !chain.includes(parent);) {
    chain.push(parent);
    parent = ATTRIBUTES.find((a) => a.token === parent && !a.language)?.inherit;
  }
  return chain;
}

/**
 * The attributes an editor shows for a scheme before the user's change of this
 * one: imported values where the scheme sets them, otherwise the theme token
 * and the editor's built-in defaults.
 */
export function resolvedAttribute(
  id: string,
  attrId: string,
  customs: CustomColorSchemes = {},
  redGreen = false,
  themeTokens?: Record<string, string>,
  baseOverrides?: Record<string, TextAttributesOverride>,
): TextAttributesOverride {
  const attr = ATTRIBUTES.find((a) => a.id === attrId);
  if (!attr) return {};
  const custom = customSchemes(customs)[id];
  const own = custom?.attributes[attr.id];
  // The user's other changes show where the attribute follows them: Language Defaults in a language, the caret
  // row's colour in a data grid's stripes. Its own change is no part of what it falls back to.
  const { [attr.id]: _own, ...others } = baseOverrides ?? {};
  const vars = resolvedSchemeTokens(id, customs, redGreen, others, themeTokens);
  if (attr.language) {
    // Match the PHP editor's language-scoped aliases before applying its own overrides.
    if (attr.language === "PHP") {
      for (const role of ["variable", "function-call"]) {
        const color = vars.get(`--syn-php-${role}`);
        if (color) vars.set(`--syn-${role}`, color);
      }
    }
    const scoped = overrideDeclarations(
      fileLanguageAttributes(id, customSchemes(customs), redGreen || !!themeTokens),
      attr.language,
    );
    for (const [key, value] of scoped) vars.set(key, value);
    // Pending edits of the page's other attributes, so an inheriting attribute shows the parent
    // colour the page shows; the attribute's own edit stays its value, not its base.
    if (attr.inherit && baseOverrides) {
      for (const [key, value] of overrideDeclarations(baseOverrides, attr.language))
        if (key !== attr.fg && !key.startsWith(`${attr.fg}-`)) vars.set(key, value);
    }
    if (attr.language === "Python")
      for (const [key, fallback] of pythonFallbacks(
        id,
        customSchemes(customs),
        redGreen,
        scoped.map(([k]) => k),
      ))
        vars.set(key, vars.get(fallback)!);
  }

  const token = attr.token;
  // An inheriting token's own value, else its parent's, and so on up the chain.
  const syn = (suffix: string) =>
    inheritChain(attr, suffix)
      .map((t) => vars.get(`--syn-${t}${suffix}`))
      .find((value) => value !== undefined);
  const foreground = attr.fg ? (attr.inherit ? syn("") : vars.get(attr.fg)) : undefined;
  const background = attr.bg ? vars.get(attr.bg) : token ? syn("-bg") : undefined;
  const stripe = attr.stripe ? vars.get(attr.stripe) : undefined;
  const effectCss = attr.effect ? vars.get(attr.effect) : token ? syn("-effect") : undefined;
  const effectThickness = !attr.effect && token ? syn("-effect-thickness") : undefined;
  const effect = own?.effect ?? effectFromCss(effectCss, effectThickness) ?? attr.defaultEffect;
  const out: TextAttributesOverride = {};
  if (isHexColor(foreground)) out.foreground = foreground.toLowerCase();
  if (isHexColor(background)) out.background = background.toLowerCase();
  if (attr.stripe) {
    if (own?.errorStripeColor && isHexColor(own.errorStripeColor))
      out.errorStripeColor = own.errorStripeColor.toLowerCase();
    else {
      const stripeColor = hexIn(stripe);
      if (stripeColor) out.errorStripeColor = stripeColor;
    }
  }
  if (own?.effectColor && isHexColor(own.effectColor)) out.effectColor = own.effectColor.toLowerCase();
  else {
    const effectColor = hexIn(effectCss);
    if (effectColor) out.effectColor = effectColor;
  }
  // The preview uses the accent for both its outline and its translucent fill by default.
  if (attr.id === "sqlStatementToExecute") {
    const accent = hexIn(vars.get("--accent"));
    out.effectColor ??= accent;
    out.background ??= accent;
  }
  if (token) {
    if (!attr.italicOnly) out.bold = own?.bold ?? boldFromCss(syn("-bold")) ?? attr.defaultBold ?? false;
    const italicCss = syn("-italic") ?? (token === "comment" ? vars.get("--syn-comment-style") : undefined);
    out.italic = own?.italic ?? italicFromCss(italicCss) ?? attr.defaultItalic ?? false;
    if (effect) out.effect = effect;
  } else {
    // Token-less attributes whose renderer applies font style (the Git segments, Errors and
    // Warnings) carry their overrides on `--<fg|effect>-*`, the same declarations
    // `overrideDeclarations` emits.
    if (attr.fontStyle) {
      const base = attr.fg ?? attr.effect;
      const bold = base ? vars.get(`${base}-bold`) : undefined;
      const italic = base ? vars.get(`${base}-italic`) : undefined;
      out.bold = boldFromCss(bold) ?? attr.defaultBold ?? false;
      out.italic = italicFromCss(italic) ?? attr.defaultItalic ?? false;
    }
    if (effect) out.effect = effect;
  }
  return out;
}

const SAFE = /^[^;{}<>]*$/;

/**
 * Stylesheet text for the chosen scheme and its overrides: a `:root` block unless the theme's own colours are
 * used unchanged, then a block per language with anything to set — the built-in scheme's language defaults
 * (Rider's C#, RustRover's Rust, and Rider's SQL on the SQL fragment of a C# or Go string only), the imported
 * scheme's own and the user's language overrides. "" only when none of these applies.
 */
export function schemeCss(
  setting: string | undefined,
  overrides: Record<string, Record<string, TextAttributesOverride>> | undefined,
  root?: HTMLElement | null,
  customs: CustomColorSchemes = {},
): string {
  const valid = customSchemes(customs);
  const id = effectiveScheme(setting, root, valid);
  const decls: Array<[string, string]> = [];
  // A plugin theme brings its own editor colours: an explicit scheme replaces them even on the same base.
  const el = root === undefined ? (typeof document !== "undefined" ? document.documentElement : null) : root;
  const pluginTheme = !!el?.dataset.pluginTheme && id === setting;
  if (id !== themeScheme(root) || pluginTheme) {
    const tokens = resolvedSchemeTokens(id, valid, !!el?.hasAttribute("data-red-green"), overrides?.[id]);
    for (const [k, v] of tokens)
      if (SCHEME_VARS.has(k) || k.startsWith("--syn-")) {
        decls.push([k, v]);
        // Terminal reads `--terminal-ansi-*`; keep it aligned with console `--ansi-*`.
        if (k.startsWith("--ansi-")) decls.push([`--terminal-ansi-${k.slice("--ansi-".length)}`, v]);
      }
    // The editor surface follows the scheme, not the island colour of the UI theme.
    const bg = tokens.get("--bg-editor") ?? tokens.get("--bg-island");
    // An imported scheme's gutter keeps its editor background unless it sets one of its own.
    const custom = valid[id];
    const gutter = custom ? (custom.attributes.gutter?.background ?? bg) : (tokens.get("--bg-editor-gutter") ?? bg);
    if (bg) decls.push(["--bg-editor", bg], ["--bg-editor-gutter", gutter ?? bg]);
  }
  decls.push(...overrideDeclarations(overrides?.[id]));
  const body = [...new Map(decls)]
    .filter(([k, v]) => /^--[\w-]+$/.test(k) && SAFE.test(v))
    .map(([k, v]) => `  ${k}: ${v} !important;`);
  let css = body.length ? `:root {\n${body.join("\n")}\n}\n` : "";
  // A plugin theme keeps its own editor colours in every language, unless a scheme was chosen over it.
  const useThemePalette = !!el?.hasAttribute("data-red-green") || (!!el?.dataset.pluginTheme && !pluginTheme);
  const builtIn = builtInDefaults(LANGUAGE_DEFAULTS, id, valid, useThemePalette);
  const builtInSql = builtInDefaults(EMBEDDED_SQL_DEFAULTS, id, valid, useThemePalette);
  for (const language of Object.values(SCHEME_LANGUAGE_SCOPES)) {
    const own = [
      ...overrideDeclarations(valid[id]?.attributes, language),
      ...overrideDeclarations(overrides?.[id], language),
    ];
    // Built-in defaults first, so the imported scheme's and the user's values replace them.
    const scoped = [...overrideDeclarations(builtIn, language), ...own];
    if (language === "Python" && scoped.length) {
      const redGreen = !!el?.hasAttribute("data-red-green");
      for (const [key, fallback] of pythonFallbacks(
        id,
        valid,
        redGreen,
        scoped.map(([k]) => k),
      ))
        scoped.push([key, `var(${fallback})`]);
    }
    // The editor of that language, and a block of it in another editor (a Markdown code fence).
    const selectors = (SCHEME_EDITORS[language] ?? [language]).flatMap((name) => [
      `.cm-editor[data-language="${name}"]`,
      `.cm-editor [data-language="${name}"]`,
    ]);
    css += languageRule(selectors, scoped);
    // The SQL fragment in a C# string matches the SQL rule too: its own, more specific rule carries Rider's
    // defaults under everything that rule sets, so the imported scheme's and the user's values still win.
    const embedded = language === "SQL" ? overrideDeclarations(builtInSql, language) : [];
    if (embedded.length) css += languageRule([EMBEDDED_SQL], [...embedded, ...own]);
  }
  return css;
}

function languageRule(selectors: string[], decls: Array<[string, string]>): string {
  const body = [...new Map(decls)]
    .filter(([k, v]) => /^--[\w-]+$/.test(k) && SAFE.test(v))
    .map(([k, v]) => `  ${k}: ${v} !important;`);
  return body.length ? `${selectors.join(", ")} {\n${body.join("\n")}\n}\n` : "";
}
