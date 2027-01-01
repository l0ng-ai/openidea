import { SCHEME_SUBPAGES, languagePageId } from "./colorSchemeMeta";
/**
 * Editor › Color Scheme: scheme chooser, the IDEA attribute tree (General,
 * Language Defaults, languages) with a foreground / background / bold /
 * italic / effects editor, and a live preview. Edits are staged in
 * `editor.colorOverrides[scheme][attribute]`; `editor/core` injects them.
 */
import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  Checkbox,
  Icon,
  IconButton,
  Input,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
  T,
} from "@/ui";
import { fontWeightVars, type CustomColorSchemes, type TextAttributesOverride } from "@/platform/editorSettings";
import {
  ATTRIBUTES,
  EFFECT_CSS,
  overrideDeclarations,
  effectiveScheme,
  resolvedSchemeTokens,
  fileLanguageAttributes,
  resolvedAttribute,
  CLEAR_COLOR,
  SCHEMES,
  listSchemes,
  customSchemes,
  inheritChain,
  type AttributeDef,
} from "@/platform/colorScheme";
import { HEX_COLOR } from "../../model/schema";
import { Row, Select } from "../../components/Form";
import { useSetting } from "../../components/context";
import styles from "./Editor.module.css";
import { executeAction, registerActions } from "@/platform/actions";
import { readDesktopText, writeDesktopText } from "@/platform/desktopFiles";
import { ask, confirm, showError } from "@/workbench/messages";
import { useContributions } from "@/workbench/contributions";
import { parseIcls, SchemeParseError, importScheme, deleteScheme, exportIcls } from "@/platform/icls";
import { tx, txPart, useTx } from "@/platform/i18n";
import { selectPage } from "../../model/staging";
import { usePlugins } from "@/features/plugins/store";
import { useContributedSchemes } from "@/platform/themes";
import { schemeSelectOptions } from "@/workbench/theme";

type Overrides = Record<string, Record<string, TextAttributesOverride>>;

interface Node {
  key: string;
  label: string;
  attr?: AttributeDef;
  children?: Node[];
}

/** Tree segments of an attribute: its scope path plus any "›" groups in its display name. */
function attrSegs(attr: AttributeDef): string[] {
  const parts = attr.name.split(" › ");
  return [...attr.path, ...parts.slice(0, -1)];
}

/** Tree keys of every ancestor group of an attribute, from the scope root down. */
function ancestorKeys(attr: AttributeDef): string[] {
  const keys: string[] = [];
  let key = "";
  for (const seg of attrSegs(attr)) {
    key += `/${seg}`;
    keys.push(key);
  }
  return keys;
}

function buildTree(): Node[] {
  const roots: Node[] = [];
  for (const attr of ATTRIBUTES) {
    const parts = attr.name.split(" › ");
    let level = roots;
    let key = "";
    for (const seg of attrSegs(attr)) {
      key += `/${seg}`;
      let n = level.find((x) => x.key === key);
      if (!n) level.push((n = { key, label: seg, children: [] }));
      level = n.children!;
    }
    level.push({ key: attr.id, label: parts.at(-1)!, attr });
  }
  return roots;
}

const TREE = buildTree();

/** Roots of one page's attribute tree, in JetBrains fashion: scopes are pages, not tree panes. */
function pageTree(scopes: readonly string[]): Node[] {
  return TREE.filter((n) => scopes.includes(n.label));
}

function firstLeafId(nodes: readonly Node[]): string {
  const n = nodes[0]!;
  return n.attr ? n.attr.id : firstLeafId(n.children!);
}

function treeIds(nodes: readonly Node[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.attr) out.add(n.attr.id);
    if (n.children) treeIds(n.children, out);
  }
  return out;
}

/** Settings sub-page that owns an attribute, for preview clicks that cross pages. */
function attrPageId(attr: AttributeDef): string {
  return languagePageId(attr.path[0]!);
}

/** Preview click on another sub-page: the target page selects and reveals the attribute. */
let crossPageReveal: string | null = null;

/**
 * CSS custom properties of a scheme plus pending overrides (for the preview); with
 * `language`, that language's own colours on top, as its editors show them.
 */
function previewVars(
  id: string,
  o: Record<string, TextAttributesOverride> | undefined,
  customs: CustomColorSchemes,
  language?: string,
  redGreen = false,
  themeTokens?: Record<string, string>,
): CSSProperties {
  const vars: Record<string, string> = {};
  const tokens = resolvedSchemeTokens(id, customs, redGreen, o, themeTokens);
  for (const [k, v] of tokens)
    if (
      k.startsWith("--syn-") ||
      k.startsWith("--fg-") ||
      k.startsWith("--bg-") ||
      k.startsWith("--border-") ||
      k.startsWith("--ansi-") ||
      k.startsWith("--git-") ||
      k.startsWith("--diff-") ||
      k.startsWith("--wave-") ||
      k.startsWith("--editor-") ||
      k === "--caret"
    )
      vars[k] = v;
  vars["--bg-editor"] = tokens.get("--bg-editor") ?? tokens.get("--bg-island") ?? "";
  for (const [key, value] of overrideDeclarations(o)) vars[key] = value;
  if (language) {
    if (language === "PHP") {
      vars["--syn-variable"] = "var(--syn-php-variable)";
      vars["--syn-function-call"] = "var(--syn-php-function-call)";
    }
    for (const [key, value] of overrideDeclarations(
      fileLanguageAttributes(id, customs, redGreen || !!themeTokens),
      language,
    ))
      vars[key] = value;
    for (const [key, value] of overrideDeclarations(o, language)) vars[key] = value;
  }
  return vars as CSSProperties;
}

/** Text styled like an attribute in the preview. */
function tokenStyle(attr: AttributeDef | undefined): CSSProperties {
  const base = attr?.fg ?? attr?.effect;
  if (!attr?.token) {
    const colour: CSSProperties = {
      ...(attr?.fg ? { color: `var(${attr.fg})` } : null),
      ...(attr?.bg ? { backgroundColor: `var(${attr.bg})` } : null),
    };
    // Token-less attributes with a font-style renderer carry it on `--<fg|effect>-*`, the same
    // declarations `overrideDeclarations` emits for their overrides.
    if (!attr?.fontStyle || !base) return colour;
    const effectColor = `var(${attr.effect ?? attr.fg ?? "--fg-muted"})`;
    const effect: TextAttributesOverride["effect"] = attr.defaultEffect ?? (attr.effect ? "wave" : undefined);
    const decoration =
      effect && effect !== "none"
        ? `var(${attr.effect ?? base}-effect, ${EFFECT_CSS[effect]?.(effectColor) ?? "none"})`
        : undefined;
    return {
      ...colour,
      fontWeight: `var(${base}-bold, ${
        attr.defaultBold ? "var(--fw-code-bold, 700)" : "inherit"
      })` as CSSProperties["fontWeight"],
      fontStyle: `var(${base}-italic, ${attr.defaultItalic ? "italic" : "inherit"})`,
      ...(decoration
        ? {
            textDecoration: decoration,
            ...({ WebkitTextDecoration: decoration } as CSSProperties),
            textDecorationThickness: `var(${attr.effect ?? base}-effect-thickness, auto)`,
          }
        : null),
    };
  }
  if (attr.italicOnly)
    return { fontStyle: `var(--syn-${attr.token}-italic, ${attr.defaultItalic === false ? "normal" : "italic"})` };
  const t = attr.token;
  const italic = t === "comment" ? "var(--syn-comment-style)" : attr.defaultItalic ? "italic" : "inherit";
  const bold = attr.defaultBold ? "var(--fw-code-bold, 700)" : "inherit";
  const effect = attr.defaultEffect === "underline" ? "underline" : "none";
  // An inheriting token shows its parent's values while its own are unset, and so on up the chain.
  const v = (suffix: string, fallback?: string) =>
    inheritChain(attr, suffix).reduceRight<string | undefined>(
      (inner, name) => `var(--syn-${name}${suffix}${inner ? `, ${inner}` : ""})`,
      fallback,
    )!;
  return {
    color: v(""),
    fontWeight: v("-bold", bold) as CSSProperties["fontWeight"],
    fontStyle: v("-italic", italic),
    backgroundColor: v("-bg", "transparent"),
    textDecoration: v("-effect", effect),
    // WebKit takes a decoration with a style or colour only through the prefixed property.
    ...({ WebkitTextDecoration: v("-effect", effect) } as CSSProperties),
    textDecorationThickness: v("-effect-thickness", "auto"),
  };
}

const A = (id: string) => ATTRIBUTES.find((a) => a.id === id);

/** Preview click: reveal in this page, or switch to the attribute's own page. */
function revealPreviewAttr(attrId: string, ids: Set<string>, reveal: (id: string) => void): void {
  const attr = A(attrId);
  if (!attr) return;
  if (ids.has(attrId)) reveal(attrId);
  else {
    crossPageReveal = attrId;
    selectPage(attrPageId(attr));
  }
}

type Seg = [string, string?];

/**
 * Text of one preview segment. Samples sometimes keep spaces inside a coloured segment
 * ("import ", '    """', blame suffixes); the inner span lets the hover outline hug the
 * token itself rather than the whitespace around it.
 */
function SegmentText({ text }: { text: string }) {
  const core = text.trim();
  if (!core) return <>{text}</>;
  const start = text.indexOf(core);
  return (
    <>
      {text.slice(0, start)}
      <span className={styles.tokenCore}>{core}</span>
      {text.slice(start + core.length)}
    </>
  );
}

interface CodeSample {
  code: Seg[][];
  /** Line shown with the caret-row background. */
  caret?: number;
}

/** One sample per page, each covering as much of that scope's token set as possible. */
const SAMPLES: Record<string, CodeSample> = {
  General: {
    code: [
      [["# General: text, gutter, hints and matches", "lineComment"]],
      [
        ["TODO", "todo"],
        [" check the wave decorations below", "text"],
      ],
      [
        ["erroneous", "error"],
        ["   ", "text"],
        ["suspicious", "warning"],
        ["   ", "text"],
        ["could be const", "weakWarning"],
        ["   ", "text"],
        ["legacyCall", "unused"],
      ],
      [
        ["typo", "typo"],
        ["   ", "text"],
        ["deprecatedCall", "deprecated"],
      ],
      [
        ["bad\u203dchar", "invalid"],
        ["   \u00b7   ", "whitespaces"],
        ["\u2192 indent guides \u2192", "indentGuide"],
      ],
      [
        ["const", "inlay"],
        [" name", "text"],
        [" = ", "operator"],
        ["value", "text"],
        ["   ", "text"],
        ["\u2026", "folded"],
        [" folded region ", "folded"],
        ["\u2026", "folded"],
      ],
      [
        ["search hit ", "text"],
        ["token", "searchResult"],
        [" and current ", "text"],
        ["token", "searchResultCurrent"],
      ],
      [
        ["matched ", "text"],
        ["()", "matchedBrace"],
        ["   identifier under caret ", "text"],
        ["name", "identifierUnderCaret"],
        [" / ", "text"],
        ["name", "identifierUnderCaretWrite"],
      ],
    ],
  },
  Debugger: {
    code: [
      [["# Debugger: inline values and breakpoint rows", "lineComment"]],
      [
        ["len", "inlineValue"],
        [" = ", "text"],
        ["3", "text"],
        ["    ", "text"],
        ["name", "inlineValue"],
        [" = ", "text"],
        ['"world"', "string"],
      ],
      [
        ["return", "keyword"],
        [" len(text)", "text"],
      ],
    ],
    caret: 2,
  },
  "Console Colors": {
    code: [
      [
        ["black ", "ansiBlack"],
        ["red ", "ansiRed"],
        ["green ", "ansiGreen"],
        ["yellow", "ansiYellow"],
      ],
      [
        ["blue ", "ansiBlue"],
        ["magenta ", "ansiMagenta"],
        ["cyan ", "ansiCyan"],
        ["white", "ansiWhite"],
      ],
      [
        ["dark ", "ansiBrightBlack"],
        ["bright-red ", "ansiBrightRed"],
        ["bright-green ", "ansiBrightGreen"],
        ["bright-yellow", "ansiBrightYellow"],
      ],
      [
        ["bright-blue ", "ansiBrightBlue"],
        ["bright-magenta ", "ansiBrightMagenta"],
        ["bright-cyan ", "ansiBrightCyan"],
        ["bright-white", "ansiBrightWhite"],
      ],
    ],
  },
  // Rows of a data grid, numbered by the preview's gutter; every second one is striped.
  Database: {
    code: [
      [
        ["customer-1@example.com  shipped  ", "text"],
        ["<null>", "dbNull"],
      ],
      [["customer-2@example.com  open     2026-03-04", "dbRowStripe"]],
      [
        ["customer-3@example.com  open     ", "text"],
        ["<null>", "dbNull"],
      ],
      [["customer-4@example.com  shipped  2026-03-09", "dbRowStripe"]],
    ],
  },
  "Language Defaults": {
    code: [
      [["# Language Defaults", "lineComment"]],
      [["@Entity", "metadata"]],
      [
        ["class ", "keyword"],
        ["Session", "className"],
        [" implements ", "keyword"],
        ["Runnable", "className"],
        [" {", "operator"],
      ],
      [
        ["  /**", "docComment"],
        [" <b>", "docCommentMarkup"],
        ["doc comment", "docComment"],
        ["</b> ", "docCommentMarkup"],
        ["@param", "docCommentTag"],
        [" ", "docComment"],
        ["id", "docCommentTagValue"],
        [" */", "docComment"],
      ],
      [
        ["  static", "staticSymbol"],
        [" MAX", "constant"],
        [" = ", "operator"],
        ["0xff", "number"],
        [";", "operator"],
      ],
      [
        ["  static", "staticSymbol"],
        [" counter", "staticField"],
        [";", "operator"],
      ],
      [
        ["  field", "field"],
        [" = ", "operator"],
        ['"a', "string"],
        ["\\n", "escape"],
        ["\\t", "escape"],
        ["z", "string"],
        ['\\"', "escape"],
        ['"', "string"],
        [";", "operator"],
      ],
      [
        ["  def ", "keyword"],
        ["greet", "functionDeclaration"],
        ["(", "operator"],
        ["name", "parameter"],
        [", ", "operator"],
        ["GLOBAL", "globalVariable"],
        [", ", "operator"],
        ["com.example", "packageReference"],
        ["):", "operator"],
      ],
      [
        ["    ", "text"],
        ["greet", "functionCall"],
        ["(", "operator"],
        ["predefined", "predefined"],
        [", ", "operator"],
        ["local", "identifier"],
        [", ", "operator"],
        ["true", "literalKeyword"],
        [")", "operator"],
      ],
      [
        ["    ", "text"],
        ["String", "predefinedType"],
        [".", "operator"],
        ["format", "predefinedFunction"],
        ["(", "operator"],
        ["null", "literalKeyword"],
        [")", "operator"],
      ],
      [
        ["    x", "identifier"],
        [" = ", "operator"],
        ["[", "bracket1"],
        ["(", "bracket2"],
        ["{", "bracket3"],
        ["1", "number"],
        ["}", "bracket3"],
        [")", "bracket2"],
        ["]", "bracket1"],
        [";", "operator"],
      ],
      [
        ["    s1", "semantic1"],
        [" s2", "semantic2"],
        [" s3", "semantic3"],
        [" s4", "semantic4"],
        [" s5", "semantic5"],
      ],
      [
        ["    <", "operator"],
        ["div", "markupTag"],
        [" ", "text"],
        ["class", "markupAttribute"],
        ["=", "operator"],
        ['"row"', "string"],
        [">", "operator"],
        ["\u2026", "text"],
        ["</", "operator"],
        ["div", "markupTag"],
        [">", "operator"],
      ],
      [["}", "operator"]],
    ],
  },
  Python: {
    caret: 4,
    code: [
      [
        ["import ", "pyKeyword"],
        ["os", "pyStaticSymbol"],
      ],
      [
        ["MAX_RETRIES", "pyConstant"],
        [" = ", "pyOperationSign"],
        ["3", "pyNumber"],
      ],
      [],
      [
        ["@decorator", "pyDecorator"],
        ["(", "pyParentheses"],
        ["param", "pyKeywordArg"],
        ["=", "pyOperationSign"],
        ["1", "pyNumber"],
        [")", "pyParentheses"],
      ],
      [
        ["def ", "pyKeyword"],
        ["f", "pyFunctionDeclaration"],
        ["(", "pyParentheses"],
        ["x", "pyParameter"],
        [")", "pyParentheses"],
        [":", "pyOperationSign"],
      ],
      [['    """', "pyDocstring"]],
      [["    Syntax Highlighting Demo", "pyDocstring"]],
      [
        ["    :", "pyDocstring"],
        ["param", "pyDocstringTag"],
        [" ", "pyDocstring"],
        ["x", "pyDocstringKeyword"],
        [": Parameter", "pyDocstring"],
      ],
      [],
      [["    Semantic highlighting:", "pyDocstring"]],
      [["    Generated spectrum to pick colors for local variables and parameters:", "pyDocstring"]],
      [
        ["     ", "pyDocstring"],
        ["Color#1 ", "semantic1"],
        ["SC1.1 ", "semantic1"],
        ["SC1.2 ", "semantic1"],
        ["SC1.3 ", "semantic1"],
        ["SC1.4 ", "semantic1"],
        ["Color#2 ", "semantic2"],
        ["SC2.1 ", "semantic2"],
        ["SC2.2 ", "semantic2"],
        ["SC2.3 ", "semantic2"],
        ["SC2.4 ", "semantic2"],
        ["Color#3", "semantic3"],
      ],
      [
        ["     ", "pyDocstring"],
        ["Color#3 ", "semantic3"],
        ["SC3.1 ", "semantic3"],
        ["SC3.2 ", "semantic3"],
        ["SC3.3 ", "semantic3"],
        ["SC3.4 ", "semantic3"],
        ["Color#4 ", "semantic4"],
        ["SC4.1 ", "semantic4"],
        ["SC4.2 ", "semantic4"],
        ["SC4.3 ", "semantic4"],
        ["SC4.4 ", "semantic4"],
        ["Color#5", "semantic5"],
      ],
      [['    """', "pyDocstring"]],
      [],
      [
        ["    def ", "pyKeyword"],
        ["nested_func", "pyNestedFunction"],
        ["(", "pyParentheses"],
        ["y", "pyParameter"],
        [")", "pyParentheses"],
        [":", "pyOperationSign"],
      ],
      [
        ["        ", "text"],
        ["print", "pyBuiltin"],
        ["(", "pyParentheses"],
        ["y", "pyLocalVariable"],
        [" + ", "pyOperationSign"],
        ["1", "pyNumber"],
        [")", "pyParentheses"],
      ],
      [],
      [
        ["    s", "pyLocalVariable"],
        [" = ", "pyOperationSign"],
        ["(", "pyParentheses"],
        ['"Test"', "pyString"],
        [", ", "pyOperationSign"],
        ["2", "pyNumber"],
        ["+", "pyOperationSign"],
        ["3", "pyNumber"],
        [", ", "pyOperationSign"],
        ["{", "pyBraces"],
        ["'a'", "pyString"],
        [": ", "pyOperationSign"],
        ["'b'", "pyString"],
        ["}", "pyBraces"],
        [",", "pyOperationSign"],
      ],
      [
        ["         ", "text"],
        ["f", "pyFString"],
        ["'{", "pyFString"],
        ["x", "pyParameter"],
        ["!s:", "pyFormat"],
        ["{", "pyFormat"],
        ['"^10"', "pyString"],
        ["}", "pyFormat"],
        ["}'", "pyFString"],
        [", ", "pyOperationSign"],
        ["f", "pyFString"],
        ['"{', "pyFString"],
        ["1", "pyNumber"],
        [":", "pyFString"],
        ["01d", "pyFormat"],
        ['}"', "pyFString"],
        [")", "pyParentheses"],
        ["  ", "text"],
        ["# Comment", "pyLineComment"],
      ],
      [
        ["    ", "text"],
        ["f", "pyFunctionCall"],
        ["(", "pyParentheses"],
        ["s", "pyLocalVariable"],
        ["[", "pyBrackets"],
        ["0", "pyNumber"],
        ["]", "pyBrackets"],
        [".", "pyOperationSign"],
        ["lower", "pyMethodCall"],
        ["(", "pyParentheses"],
        [")", "pyParentheses"],
        [")", "pyParentheses"],
      ],
      [
        ["    ", "text"],
        ["nested_func", "pyFunctionCall"],
        ["(", "pyParentheses"],
        ["42", "pyNumber"],
        [")", "pyParentheses"],
      ],
      [],
      [
        ["class ", "pyKeyword"],
        ["Foo", "pyClassDefinition"],
        [":", "pyOperationSign"],
      ],
      [
        ["    tags", "pyClassAttribute"],
        [": ", "text"],
        ["List", "pyAnnotation"],
        ["[", "pyBrackets"],
        ["str", "pyBuiltin"],
        ["]", "pyBrackets"],
      ],
      [],
      [
        ["    def ", "pyKeyword"],
        ["__init__", "pyPredefinedDefinition"],
        ["(", "pyParentheses"],
        ["self", "pySelf"],
        [": ", "text"],
        ["Foo", "pyAnnotation"],
        [")", "pyParentheses"],
        [":", "pyOperationSign"],
      ],
      [
        ["        byte_string", "pyLocalVariable"],
        [": ", "text"],
        ["bytes", "pyBuiltin"],
        [" = ", "pyOperationSign"],
        ["b'newline:", "pyBytes"],
        ["\\n", "pyValidEscape"],
        [" also newline:", "pyBytes"],
        ["\\x0a", "pyValidEscape"],
        ["'", "pyBytes"],
      ],
      [
        ["        text_string", "pyLocalVariable"],
        [" = ", "pyOperationSign"],
        ['u"Cyrillic Я is ', "pyString"],
        ["\\u042f", "pyValidEscape"],
        [". Oops: ", "pyString"],
        ["\\u042g", "pyInvalidEscape"],
        ['"', "pyString"],
      ],
      [
        ["        ", "text"],
        ["self", "pySelf"],
        [".", "pyOperationSign"],
        ["make_sense", "pyMethodCall"],
        ["(", "pyParentheses"],
        ["whatever", "pyKeywordArg"],
        ["=", "pyOperationSign"],
        ["1", "pyNumber"],
        [")", "pyParentheses"],
      ],
      [],
      [["    @property", "pyDecorator"]],
      [
        ["    def ", "pyKeyword"],
        ["alias", "pyProperty"],
        ["(", "pyParentheses"],
        ["self", "pySelf"],
        [")", "pyParentheses"],
        [":", "pyOperationSign"],
      ],
      [
        ["        return ", "pyKeyword"],
        ["self", "pySelf"],
        [".", "pyOperationSign"],
        ["sense", "pyInstanceAttribute"],
      ],
      [],
      [
        ["    def ", "pyKeyword"],
        ["make_sense", "pyFunctionDeclaration"],
        ["[", "pyBrackets"],
        ["T", "pyTypeParameter"],
        ["]", "pyBrackets"],
        ["(", "pyParentheses"],
        ["self", "pySelf"],
        [", ", "pyOperationSign"],
        ["whatever", "pyParameter"],
        [": ", "text"],
        ["T", "pyAnnotation"],
        [")", "pyParentheses"],
        [":", "pyOperationSign"],
      ],
      [
        ["        ", "text"],
        ["self", "pySelf"],
        [".", "pyOperationSign"],
        ["sense", "pyInstanceAttribute"],
        [" = ", "pyOperationSign"],
        ["whatever", "pyParameter"],
      ],
      [],
      [
        ["x", "pyGlobalVariable"],
        [" = ", "pyOperationSign"],
        ["len", "pyBuiltin"],
        ["(", "pyParentheses"],
        ['"abc"', "pyString"],
        [")", "pyParentheses"],
      ],
      [
        ["type ", "pyKeyword"],
        ["my_int", "pyGlobalVariable"],
        [" = ", "pyOperationSign"],
        ["int", "pyBuiltin"],
      ],
      [
        ["print", "pyBuiltin"],
        ["(", "pyParentheses"],
        ["f", "pyFunctionCall"],
        [".", "pyOperationSign"],
        ["__doc__", "pyPredefinedUsage"],
        [")", "pyParentheses"],
      ],
    ],
  },
  JSON: {
    code: [
      [["{", "jsonBraces"]],
      [
        ["  ", "text"],
        ['"name"', "jsonPropertyKey"],
        [":", "jsonColon"],
        [" ", "text"],
        ['"line one', "jsonString"],
        ["\\n", "jsonValidEscape"],
        [" bad ", "jsonString"],
        ["\\q", "jsonInvalidEscape"],
        ['"', "jsonString"],
        [",", "jsonComma"],
      ],
      [
        ["  ", "text"],
        ['"retries"', "jsonPropertyKey"],
        [":", "jsonColon"],
        [" ", "text"],
        ["3", "jsonNumber"],
        [",", "jsonComma"],
      ],
      [
        ["  ", "text"],
        ['"enabled"', "jsonPropertyKey"],
        [":", "jsonColon"],
        [" ", "text"],
        ["true", "jsonKeyword"],
        [",", "jsonComma"],
      ],
      [
        ["  ", "text"],
        ['"tags"', "jsonPropertyKey"],
        [":", "jsonColon"],
        [" ", "text"],
        ["[", "jsonBrackets"],
        ['"a"', "jsonString"],
        [",", "jsonComma"],
        [" ", "text"],
        ['"b"', "jsonString"],
        ["]", "jsonBrackets"],
      ],
      [["}", "jsonBraces"]],
    ],
  },
  Markdown: {
    code: [
      [["# Heading level one", "mdHeading"]],
      [["## Heading level two", "mdHeading"]],
      [
        ["Inline ", "text"],
        ["`code`", "mdCode"],
        [" and ", "text"],
        ["[link](https://example.com)", "mdLink"],
        [" text", "text"],
      ],
      [
        ["<", "operator"],
        ["em", "markupTag"],
        [">", "operator"],
        ["emphasis", "text"],
        ["</", "operator"],
        ["em", "markupTag"],
        [">", "operator"],
      ],
      [
        ["- ", "operator"],
        ["list item ", "text"],
        ["`x`", "mdCode"],
      ],
    ],
  },
  RegExp: {
    code: [
      [["# Regular expressions", "lineComment"]],
      [
        ["^[a-z]", "regexp"],
        ["+", "operator"],
        ["(\\d{2,3})", "regexp"],
        ["?", "operator"],
        ["$", "regexp"],
      ],
      [
        ["(?P<year>", "regexp"],
        ["\\d{4}", "regexp"],
        [")", "regexp"],
        ["-", "operator"],
        ["(\\d{2})", "regexp"],
      ],
      [
        ["\\bword\\b", "regexp"],
        [" | ", "operator"],
        ["[[:alpha:]]", "regexp"],
      ],
    ],
  },
  Java: {
    code: [
      [["// Java", "java.lineComment"]],
      [["@Override", "java.metadata"]],
      [
        ["public ", "java.keyword"],
        ["class ", "java.keyword"],
        ["Greeter", "java.className"],
        ["<", "java.operator"],
        ["T", "java.typeParameter"],
        ["> ", "java.operator"],
        ["extends ", "java.keyword"],
        ["Shape", "java.abstractClass"],
        [" implements ", "java.keyword"],
        ["Named", "java.interface"],
        [" {", "java.operator"],
      ],
      [
        ["    private ", "java.keyword"],
        ["Mode", "java.enum"],
        [" mode", "java.instanceField"],
        [";", "java.operator"],
      ],
      [
        ["    private ", "java.keyword"],
        ["static ", "java.keyword"],
        ["int", "java.keyword"],
        [" count", "java.staticField"],
        [";", "java.operator"],
      ],
      [
        ["    private ", "java.keyword"],
        ["static ", "java.keyword"],
        ["final ", "java.keyword"],
        ["int", "java.keyword"],
        [" MAX", "java.staticFinalField"],
        [" = ", "java.operator"],
        ["3", "java.number"],
        [";", "java.operator"],
      ],
      [
        ["    private ", "java.keyword"],
        ["final ", "java.keyword"],
        ["String", "java.className"],
        [" name", "java.instanceFinalField"],
        [" = ", "java.operator"],
        ['"a', "java.string"],
        ["\\n", "java.escape"],
        ['"', "java.string"],
        [";", "java.operator"],
      ],
      [["    /** doc comment */", "java.docComment"]],
      [
        ["    public ", "java.keyword"],
        ["void ", "java.keyword"],
        ["greet", "java.functionDeclaration"],
        ["(", "java.operator"],
        ["String", "java.className"],
        [" name", "java.parameter"],
        [", ", "java.operator"],
        ["String", "java.className"],
        [" ", "text"],
        ["title", "java.reassignedParameter"],
        [")", "java.operator"],
        [" {", "java.operator"],
      ],
      [
        ["        ", "text"],
        ["title", "java.reassignedParameter"],
        [" = ", "java.operator"],
        ["title", "java.reassignedParameter"],
        [".", "java.operator"],
        ["trim", "java.functionCall"],
        ["();", "java.operator"],
      ],
      [
        ["        ", "text"],
        ["int ", "java.keyword"],
        ["times", "java.reassignedLocal"],
        [" = ", "java.operator"],
        ["0", "java.number"],
        [";", "java.operator"],
      ],
      [
        ["        ", "text"],
        ["times", "java.reassignedLocal"],
        [" += ", "java.operator"],
        ["Math", "java.className"],
        [".", "java.operator"],
        ["abs", "java.staticMethodCall"],
        ["(", "java.operator"],
        ["count", "java.staticField"],
        [");", "java.operator"],
      ],
      [
        ["        ", "text"],
        ["System", "java.predefined"],
        [".", "java.operator"],
        ["out", "java.staticFinalField"],
        [".", "java.operator"],
        ["println", "java.functionCall"],
        ["(", "java.operator"],
        ["name", "java.identifier"],
        [")", "java.operator"],
        [";", "java.operator"],
      ],
      [
        ["        ", "text"],
        ["Greeter", "java.className"],
        [".", "java.operator"],
        ["MAX", "java.staticFinalField"],
      ],
      [["    }", "java.operator"]],
      [["}", "java.operator"]],
    ],
  },
  Julia: {
    code: [
      [["# Julia", "julia.lineComment"]],
      [
        ["struct ", "julia.keyword"],
        ["Point", "julia.className"],
        ["{", "julia.operator"],
      ],
      [["    x::Float64", "julia.identifier"]],
      [["end", "julia.keyword"]],
      [],
      [
        ["function ", "julia.keyword"],
        ["distance", "julia.functionDeclaration"],
        ["(p::", "julia.operator"],
        ["Point", "julia.className"],
        [")", "julia.operator"],
      ],
      [["    norm((p.x, p.y))", "text"]],
      [["end", "julia.keyword"]],
      [],
      [
        ["@show ", "julia.metadata"],
        ["distance", "julia.functionCall"],
        ["(", "julia.operator"],
        ["Point", "julia.functionCall"],
        ["(", "julia.operator"],
        ["1.0", "julia.number"],
        [", ", "julia.operator"],
        ["2.0", "julia.number"],
        ["))", "julia.operator"],
      ],
    ],
  },
  Go: {
    code: [
      [["package ", "go.keyword"], ["palette"]],
      [
        ["import ", "go.keyword"],
        ['"fmt"', "go.string"],
      ],
      [["// Retry a greeting", "go.lineComment"]],
      [
        ["const ", "go.keyword"],
        ["MaxRetries", "go.constant"],
        [" = ", "go.operator"],
        ["3", "go.number"],
      ],
      [
        ["var ", "go.keyword"],
        ["DefaultName", "go.globalVariable"],
        [" = ", "go.operator"],
        ['"Go"', "go.string"],
      ],
      [
        ["type ", "go.keyword"],
        ["Greeter", "go.className"],
        [" struct ", "go.keyword"],
        ["{", "go.operator"],
      ],
      [
        ["    Name", "go.field"],
        [" string", "go.predefined"],
      ],
      [["}", "go.operator"]],
      [
        ["func ", "go.keyword"],
        ["(", "go.operator"],
        ["g", "go.parameter"],
        [" Greeter", "go.className"],
        [") ", "go.operator"],
        ["Greet", "go.functionDeclaration"],
        ["(", "go.operator"],
        ["count", "go.parameter"],
        [" int", "go.predefined"],
        [") ", "go.operator"],
        ["string", "go.predefined"],
        [" {", "go.operator"],
      ],
      [
        ["    message", "go.identifier"],
        [" := ", "go.operator"],
        ["fmt", "go.packageReference"],
        [".", "go.operator"],
        ["Sprintf", "go.functionCall"],
        ["(", "go.operator"],
        ['"Hello, %s', "go.string"],
        ["\\n", "go.escape"],
        ['"', "go.string"],
        [", ", "go.operator"],
        ["g", "go.parameter"],
        [".", "go.operator"],
        ["Name", "go.field"],
        [")", "go.operator"],
      ],
      [
        ["    return ", "go.keyword"],
        ["message", "go.identifier"],
      ],
      [["}", "go.operator"]],
    ],
  },
  "JavaScript and TypeScript": {
    code: [
      [["// TypeScript", "javascript.lineComment"]],
      [
        ["export ", "javascript.keyword"],
        ["const ", "javascript.keyword"],
        ["KINDS", "javascript.exportedVariable"],
        [" = ", "javascript.operator"],
        ["[", "javascript.operator"],
        ['"single', "javascript.string"],
        ["\\n", "javascript.escape"],
        ['"', "javascript.string"],
        ["];", "javascript.operator"],
      ],
      [
        ["type ", "javascript.keyword"],
        ["Pair", "javascript.typeAlias"],
        ["<", "javascript.operator"],
        ["T", "javascript.typeParameter"],
        ["> ", "javascript.operator"],
        ["= ", "javascript.operator"],
        ["[", "javascript.operator"],
        ["T", "javascript.typeParameter"],
        [", ", "javascript.operator"],
        ["T", "javascript.typeParameter"],
        ["];", "javascript.operator"],
      ],
      [
        ["@Component", "javascript.decorator"],
        ["({ ", "javascript.operator"],
        ["selector", "javascript.field"],
        [": ", "javascript.operator"],
        ['"app-quiz"', "javascript.string"],
        [" })", "javascript.operator"],
      ],
      [
        ["export ", "javascript.keyword"],
        ["class ", "javascript.keyword"],
        ["Quiz", "javascript.className"],
        [" implements ", "javascript.keyword"],
        ["Named", "javascript.interface"],
        [" {", "javascript.operator"],
      ],
      [
        ["  ", "text"],
        ["store", "javascript.field"],
        [" = ", "javascript.operator"],
        ["inject", "javascript.globalFunction"],
        ["(", "javascript.operator"],
        ["Store", "javascript.className"],
        [");", "javascript.operator"],
      ],
      [
        ["  static ", "javascript.keyword"],
        ["empty", "javascript.staticMethod"],
        ["() ", "javascript.operator"],
        ["{ ", "javascript.operator"],
        ["return ", "javascript.keyword"],
        ["new ", "javascript.keyword"],
        ["Quiz", "javascript.className"],
        ["(); ", "javascript.operator"],
        ["}", "javascript.operator"],
      ],
      [
        ["  ", "text"],
        ["count", "javascript.instanceMethod"],
        ["(", "javascript.operator"],
        ["n", "javascript.parameter"],
        [": ", "javascript.operator"],
        ["number", "javascript.keyword"],
        [") ", "javascript.operator"],
        ["{", "javascript.operator"],
      ],
      [
        ["    const ", "javascript.keyword"],
        ["total", "javascript.identifier"],
        [" = ", "javascript.operator"],
        ["n", "javascript.parameter"],
        [" + ", "javascript.operator"],
        ["KINDS", "javascript.exportedVariable"],
        [".", "javascript.operator"],
        ["length", "javascript.field"],
        [" * ", "javascript.operator"],
        ["2", "javascript.number"],
        [";", "javascript.operator"],
      ],
      [
        ["    return ", "javascript.keyword"],
        ["this", "javascript.keyword"],
        [".", "javascript.operator"],
        ["store", "javascript.field"],
        [".", "javascript.operator"],
        ["add", "javascript.instanceMethod"],
        ["(", "javascript.operator"],
        ["total", "javascript.identifier"],
        [");", "javascript.operator"],
      ],
      [["  }", "javascript.operator"]],
      [["}", "javascript.operator"]],
    ],
  },
  Kotlin: {
    code: [
      [["// Kotlin", "kotlin.lineComment"]],
      [["@JvmStatic", "kotlin.metadata"]],
      [
        ["class ", "kotlin.keyword"],
        ["Greeter", "kotlin.className"],
        ["(", "kotlin.operator"],
        ["val", "kotlin.keyword"],
        [" name", "kotlin.parameter"],
        [": ", "text"],
        ["String", "kotlin.predefinedType"],
        [")", "kotlin.operator"],
        [" {", "kotlin.operator"],
      ],
      [
        ["    companion ", "kotlin.keyword"],
        ["object", "kotlin.keyword"],
        [" {", "kotlin.operator"],
        [" const ", "kotlin.keyword"],
        ["val", "kotlin.keyword"],
        [" MAX", "kotlin.constant"],
        [" = ", "kotlin.operator"],
        ["3", "kotlin.number"],
        [" }", "kotlin.operator"],
      ],
      [
        ["    fun ", "kotlin.keyword"],
        ["greet", "kotlin.functionDeclaration"],
        ["(", "kotlin.operator"],
        ["name", "kotlin.parameter"],
        [": ", "text"],
        ["String", "kotlin.className"],
        ["): ", "text"],
        ["String", "kotlin.className"],
        [" = ", "kotlin.operator"],
        ['"a', "kotlin.string"],
        ["\\n", "kotlin.escape"],
        ['"', "kotlin.string"],
      ],
      [
        ["    ", "text"],
        ["println", "kotlin.predefinedFunction"],
        ["(", "kotlin.operator"],
        ["name", "kotlin.identifier"],
        [" ?: ", "kotlin.operator"],
        ["null", "kotlin.literalKeyword"],
        [")", "kotlin.operator"],
      ],
      [
        ["    ", "text"],
        ["log", "kotlin.packageCall"],
        ["(", "kotlin.operator"],
        ["name", "kotlin.identifier"],
        [".", "kotlin.operator"],
        ["shout", "kotlin.extensionCall"],
        ["(), ", "kotlin.operator"],
        ["Mood", "kotlin.className"],
        [".", "kotlin.operator"],
        ["HAPPY", "kotlin.enumEntry"],
        [")", "kotlin.operator"],
      ],
      [["}", "kotlin.operator"]],
    ],
  },
  Rust: {
    code: [
      [["// Greets the user", "rust.lineComment"]],
      [
        ["use ", "rust.keyword"],
        ["std", "rust.packageReference"],
        ["::", "rust.operator"],
        ["fmt", "rust.packageReference"],
        [";", "rust.operator"],
      ],
      [
        ["const ", "rust.keyword"],
        ["MAX_RETRIES", "rust.constant"],
        [": ", "rust.operator"],
        ["u32", "rust.predefinedType"],
        [" = ", "rust.operator"],
        ["3", "rust.number"],
        [";", "rust.operator"],
      ],
      [["/// Says hello.", "rust.docComment"]],
      [
        ["#[", "rust.operator"],
        ["derive", "rust.metadata"],
        ["(", "rust.operator"],
        ["Debug", "rust.metadata"],
        [")]", "rust.operator"],
      ],
      [
        ["struct ", "rust.keyword"],
        ["Greeter", "rust.className"],
        [" {", "rust.operator"],
        [" name", "rust.field"],
        [": ", "rust.operator"],
        ["String", "rust.className"],
        [" }", "rust.operator"],
      ],
      [
        ["impl ", "rust.keyword"],
        ["Greeter", "rust.className"],
        [" {", "rust.operator"],
      ],
      [
        ["    fn ", "rust.keyword"],
        ["greet", "rust.functionDeclaration"],
        ["(&", "rust.operator"],
        ["self", "rust.self"],
        [", ", "rust.operator"],
        ["times", "rust.parameter"],
        [": ", "rust.operator"],
        ["u32", "rust.predefinedType"],
        [") ", "rust.operator"],
        ["{", "rust.operator"],
      ],
      [
        ["        ", "text"],
        ["println!", "rust.macro"],
        ["(", "rust.operator"],
        ['"Hi ', "rust.string"],
        ["{}", "rust.formatSpecifier"],
        ["\\n", "rust.escape"],
        ['"', "rust.string"],
        [", ", "rust.operator"],
        ["self", "rust.self"],
        [".", "rust.operator"],
        ["name", "rust.field"],
        [");", "rust.operator"],
      ],
      [
        ["        ", "text"],
        ["let ", "rust.keyword"],
        ["done", "rust.identifier"],
        [" = ", "rust.operator"],
        ["times", "rust.parameter"],
        [" >= ", "rust.operator"],
        ["MAX_RETRIES", "rust.constant"],
        [" || ", "rust.operator"],
        ["false", "rust.literalKeyword"],
        [";", "rust.operator"],
      ],
      [["    }", "rust.operator"]],
      [["}", "rust.operator"]],
    ],
  },
  "C#": {
    code: [
      [["// Greets the user", "csharp.lineComment"]],
      [
        ["using ", "csharp.keyword"],
        ["System", "csharp.packageReference"],
        [";", "csharp.operator"],
      ],
      [["/// <summary>Says hello.</summary>", "csharp.docComment"]],
      [
        ["[", "csharp.operator"],
        ["Serializable", "csharp.metadata"],
        ["]", "csharp.operator"],
      ],
      [
        ["public ", "csharp.keyword"],
        ["class ", "csharp.keyword"],
        ["Greeter", "csharp.className"],
        ["<", "csharp.operator"],
        ["T", "csharp.typeParameter"],
        ["> ", "csharp.operator"],
        [": ", "csharp.operator"],
        ["IGreeter", "csharp.interface"],
      ],
      [["{", "csharp.operator"]],
      [
        ["    private ", "csharp.keyword"],
        ["Mode", "csharp.enum"],
        [" mode", "csharp.field"],
        [";", "csharp.operator"],
      ],
      [
        ["    private ", "csharp.keyword"],
        ["Point", "csharp.struct"],
        [" origin", "csharp.field"],
        [";", "csharp.operator"],
      ],
      [
        ["    private ", "csharp.keyword"],
        ["const ", "csharp.keyword"],
        ["int", "csharp.predefinedKeyword"],
        [" ", "csharp.operator"],
        ["MaxRetries", "csharp.constant"],
        [" = ", "csharp.operator"],
        ["3", "csharp.number"],
        [";", "csharp.operator"],
      ],
      [
        ["    public ", "csharp.keyword"],
        ["string", "csharp.predefinedKeyword"],
        [" ", "csharp.operator"],
        ["Name", "csharp.field"],
        [" { ", "csharp.operator"],
        ["get", "csharp.keyword"],
        ["; ", "csharp.operator"],
        ["}", "csharp.operator"],
      ],
      [
        ["    public ", "csharp.keyword"],
        ["string", "csharp.predefinedKeyword"],
        [" ", "csharp.operator"],
        ["Greet", "csharp.functionDeclaration"],
        ["(", "csharp.operator"],
        ["int", "csharp.predefinedKeyword"],
        [" ", "csharp.operator"],
        ["count", "csharp.parameter"],
        [")", "csharp.operator"],
      ],
      [["    {", "csharp.operator"]],
      [
        ["        var ", "csharp.keyword"],
        ["message", "csharp.identifier"],
        [" = ", "csharp.operator"],
        ['$"Hello, {Name}', "csharp.string"],
        ["\\n", "csharp.escape"],
        ['"', "csharp.string"],
        [";", "csharp.operator"],
      ],
      [
        ["        ", "csharp.operator"],
        ["return", "csharp.controlFlowKeyword"],
        [" ", "csharp.operator"],
        ["string", "csharp.predefinedKeyword"],
        [".", "csharp.operator"],
        ["Format", "csharp.functionCall"],
        ["(", "csharp.operator"],
        ["message", "csharp.identifier"],
        [", ", "csharp.operator"],
        ["count", "csharp.parameter"],
        [");", "csharp.operator"],
      ],
      [["    }", "csharp.operator"]],
      [["}", "csharp.operator"]],
    ],
  },
  SQL: {
    code: [
      [["-- Adult users and their orders", "sql.lineComment"]],
      [
        ["SELECT ", "sql.keyword"],
        ["u", "sql.alias"],
        [".", "sql.operator"],
        ["name", "sql.column"],
        [", ", "sql.operator"],
        ["count", "sql.functionCall"],
        ["(", "sql.operator"],
        ["o", "sql.alias"],
        [".", "sql.operator"],
        ["id", "sql.column"],
        [") ", "sql.operator"],
        ["AS ", "sql.keyword"],
        ["total", "sql.alias"],
      ],
      [
        ["FROM ", "sql.keyword"],
        ["users", "sql.table"],
        [" ", "sql.operator"],
        ["u", "sql.alias"],
        [" JOIN ", "sql.keyword"],
        ["orders", "sql.table"],
        [" ", "sql.operator"],
        ["o", "sql.alias"],
        [" ON ", "sql.keyword"],
        ["o", "sql.alias"],
        [".", "sql.operator"],
        ["user_id", "sql.column"],
        [" = ", "sql.operator"],
        ["u", "sql.alias"],
        [".", "sql.operator"],
        ["id", "sql.column"],
      ],
      [
        ["WHERE ", "sql.keyword"],
        ["u", "sql.alias"],
        [".", "sql.operator"],
        ["age", "sql.column"],
        [" >= ", "sql.operator"],
        ["18", "sql.number"],
        [" AND ", "sql.keyword"],
        ["u", "sql.alias"],
        [".", "sql.operator"],
        ["role", "sql.column"],
        [" <> ", "sql.operator"],
        ["'admin'", "sql.string"],
        [" AND ", "sql.keyword"],
        ["u", "sql.alias"],
        [".", "sql.operator"],
        ["city", "sql.column"],
        [" = ", "sql.operator"],
        ["@city", "sql.parameter"],
      ],
    ],
  },
  "C/C++": {
    code: [
      [
        ["#include ", "cpp.keyword"],
        ["<iostream>", "cpp.string"],
      ],
      [["// Greets the user", "cpp.lineComment"]],
      [
        ["#define ", "cpp.keyword"],
        ["LOG", "cpp.metadata"],
        ["(msg) ", "cpp.operator"],
        ["std", "cpp.packageReference"],
        ["::", "cpp.operator"],
        ["cout", "cpp.predefined"],
        [" << ", "cpp.operator"],
        ["msg", "cpp.operator"],
      ],
      [],
      [
        ["namespace ", "cpp.keyword"],
        ["app", "cpp.packageReference"],
        [" {", "cpp.operator"],
      ],
      [
        ["constexpr ", "cpp.keyword"],
        ["std", "cpp.packageReference"],
        ["::", "cpp.operator"],
        ["size_t", "cpp.predefinedType"],
        [" MaxRetries", "cpp.constant"],
        [" = ", "cpp.operator"],
        ["3", "cpp.number"],
        [";", "cpp.operator"],
      ],
      [],
      [
        ["class ", "cpp.keyword"],
        ["Greeter", "cpp.className"],
        [" {", "cpp.operator"],
      ],
      [["public:", "cpp.keyword"]],
      [
        ["    void ", "cpp.keyword"],
        ["greet", "cpp.functionDeclaration"],
        ["(", "cpp.operator"],
        ["int ", "cpp.keyword"],
        ["count", "cpp.parameter"],
        [") ", "cpp.operator"],
        ["const", "cpp.keyword"],
        [" {", "cpp.operator"],
      ],
      [
        ["        ", "text"],
        ["LOG", "cpp.metadata"],
        ["(", "cpp.operator"],
        ['"Hello, ', "cpp.string"],
        ["\\n", "cpp.escape"],
        ['"', "cpp.string"],
        [");", "cpp.operator"],
      ],
      [
        ["        ", "text"],
        ["format", "cpp.functionCall"],
        ["(", "cpp.operator"],
        ["name_", "cpp.field"],
        [", ", "cpp.operator"],
        ["count", "cpp.parameter"],
        [", ", "cpp.operator"],
        ["nullptr", "cpp.literalKeyword"],
        [");", "cpp.operator"],
      ],
      [["    }", "cpp.operator"]],
      [],
      [["private:", "cpp.keyword"]],
      [
        ["    ", "text"],
        ["std", "cpp.packageReference"],
        ["::", "cpp.operator"],
        ["string", "cpp.predefinedType"],
        [" name_", "cpp.field"],
        [";", "cpp.operator"],
      ],
      [["};", "cpp.operator"]],
      [["}", "cpp.operator"]],
    ],
  },
  PHP: {
    code: [
      [["<?php", "php.scriptTag"]],
      [
        ["enum ", "php.keyword"],
        ["Status", "php.className"],
        [": ", "php.operator"],
        ["string", "php.predefinedType"],
        [" {", "php.brackets"],
      ],
      [
        ["    case ", "php.keyword"],
        ["Active", "php.enumCase"],
        [" = ", "php.operator"],
        ["'active'", "php.string"],
        [";", "php.separator"],
      ],
      [["}", "php.brackets"]],
      [],
      [
        ["#[", "php.attributeBracket"],
        ["Route", "php.metadata"],
        ["(", "php.brackets"],
        ["path: ", "php.namedArgument"],
        ["'/orders'", "php.string"],
        [")", "php.brackets"],
        ["]", "php.attributeBracket"],
      ],
      [
        ["final ", "php.keyword"],
        ["class ", "php.keyword"],
        ["Order", "php.className"],
        [" {", "php.brackets"],
      ],
      [
        ["    public ", "php.keyword"],
        ["const ", "php.keyword"],
        ["STATUS", "php.classConstant"],
        [" = ", "php.operator"],
        ["'new'", "php.string"],
        [";", "php.separator"],
      ],
      [
        ["    private ", "php.keyword"],
        ["static ", "php.keyword"],
        ["int", "php.predefinedType"],
        [" $max", "php.staticField"],
        [" = ", "php.operator"],
        ["3", "php.number"],
        [";", "php.separator"],
      ],
      [],
      [
        ["    /** ", "php.docComment"],
        ["@param", "php.docCommentTag"],
        [" string ", "php.docComment"],
        ["$name", "php.docCommentTagValue"],
        [" */", "php.docComment"],
      ],
      [
        ["    public ", "php.keyword"],
        ["function ", "php.keyword"],
        ["__construct", "php.functionDeclaration"],
        ["(", "php.brackets"],
      ],
      [
        ["        public ", "php.keyword"],
        ["readonly ", "php.keyword"],
        ["string", "php.predefinedType"],
        [" $name", "php.promotedProperty"],
        [",", "php.separator"],
      ],
      [
        ["    ) ", "php.brackets"],
        ["{}", "php.brackets"],
      ],
      [],
      [
        ["    public ", "php.keyword"],
        ["function ", "php.keyword"],
        ["greet", "php.functionDeclaration"],
        ["(", "php.brackets"],
        ["string", "php.predefinedType"],
        [" $label", "php.parameter"],
        [")", "php.brackets"],
        [": ", "php.separator"],
        ["string", "php.predefinedType"],
        [" {", "php.brackets"],
      ],
      [
        ["        $text", "php.identifier"],
        [" = ", "php.operator"],
        ["$label", "php.identifier"],
        [" . ", "php.operator"],
        ["$this", "php.this"],
        ["->", "php.operator"],
        ["name", "php.field"],
        [";", "php.separator"],
      ],
      [
        ["        return ", "php.keyword"],
        ["substr", "php.functionCall"],
        ["(", "php.brackets"],
        ["$text", "php.identifier"],
        [", ", "php.separator"],
        ["0", "php.number"],
        [", ", "php.brackets"],
        ["(", "php.brackets"],
        ["int", "php.cast"],
        [") ", "php.brackets"],
        ["self", "php.keyword"],
        ["::", "php.operator"],
        ["$max", "php.staticField"],
        [")", "php.brackets"],
        [";", "php.separator"],
      ],
      [["    }", "php.brackets"]],
      [["}", "php.brackets"]],
      [],
      [
        ["$order", "php.identifier"],
        [" = ", "php.operator"],
        ["new ", "php.keyword"],
        ["Order", "php.className"],
        ["(", "php.brackets"],
        ["'Ann'", "php.string"],
        [")", "php.brackets"],
        [";", "php.separator"],
      ],
      [
        ["echo ", "php.keyword"],
        ["$order", "php.identifier"],
        ["->", "php.operator"],
        ["greet", "php.functionCall"],
        ["(", "php.brackets"],
        ["label", "php.namedArgument"],
        [": ", "php.namedArgument"],
        ["'Hello '", "php.string"],
        [")", "php.brackets"],
        [";", "php.separator"],
      ],
    ],
  },
};

function AttributeEditor({
  attr,
  inherited,
  value,
  onChange,
}: {
  attr: AttributeDef;
  inherited: TextAttributesOverride;
  value: TextAttributesOverride | undefined;
  onChange: (v: TextAttributesOverride | undefined) => void;
}) {
  const v = value ?? {};
  const set = (patch: Partial<TextAttributesOverride>) => {
    const next: TextAttributesOverride = { ...v, ...patch };
    for (const k of Object.keys(next) as Array<keyof TextAttributesOverride>)
      if (next[k] === undefined || next[k] === inherited[k]) delete next[k];
    onChange(Object.keys(next).length ? next : undefined);
  };
  const statementPreview = attr.id === "sqlStatementToExecute";
  // IDEA's panel is fixed: every channel renders for every attribute, disabled when the
  // attribute cannot carry it (ColorAndFontDescriptionPanel.kt). Capability is declared,
  // not inferred: `fontStyle` marks attributes whose renderer applies font style/effects.
  return (
    <div className={styles.attrEditor} aria-label={`${attr.name} attributes`}>
      {!attr.italicOnly && (
        <div className={styles.attrRow}>
          <Checkbox
            checked={v.bold ?? inherited.bold ?? false}
            disabled={!attr.fontStyle}
            onChange={(b) => set({ bold: b === (inherited.bold ?? false) ? undefined : b })}
            label="Bold"
          />
          <Checkbox
            checked={v.italic ?? inherited.italic ?? false}
            disabled={!attr.fontStyle}
            onChange={(b) => set({ italic: b === (inherited.italic ?? false) ? undefined : b })}
            label="Italic"
          />
        </div>
      )}
      {attr.italicOnly && (
        <div className={styles.attrRow}>
          <Checkbox
            checked={v.italic ?? inherited.italic ?? attr.defaultItalic ?? true}
            onChange={(b) => set({ italic: b === (inherited.italic ?? attr.defaultItalic ?? true) ? undefined : b })}
            label="Italic"
          />
        </div>
      )}
      <ColorRow
        label={statementPreview ? tx("Border") : "Foreground"}
        value={statementPreview ? v.effectColor : v.foreground}
        inherited={statementPreview ? inherited.effectColor : inherited.foreground}
        onChange={
          statementPreview ? (c) => set({ effectColor: c }) : attr.fg ? (c) => set({ foreground: c }) : undefined
        }
      />
      <ColorRow
        label="Background"
        value={v.background}
        inherited={inherited.background}
        onChange={attr.bg || (attr.token && !attr.italicOnly) ? (c) => set({ background: c }) : undefined}
      />
      {attr.stripe && (
        <ColorRow
          label={tx("Error stripe mark")}
          value={v.errorStripeColor}
          inherited={inherited.errorStripeColor}
          onChange={(c) => set({ errorStripeColor: c })}
        />
      )}
      {!statementPreview && !attr.italicOnly && !attr.stripe && (
        <>
          <ColorRow
            label="Effects"
            value={v.effectColor}
            inherited={inherited.effectColor}
            onChange={attr.effect || attr.fontStyle ? (c) => set({ effectColor: c }) : undefined}
          />
          <div className={styles.attrRow}>
            <Checkbox
              disabled={!attr.effect && !attr.fontStyle}
              checked={!!(v.effect ?? inherited.effect) && (v.effect ?? inherited.effect) !== "none"}
              onChange={(b) =>
                set({
                  effect: b
                    ? inherited.effect && inherited.effect !== "none"
                      ? inherited.effect
                      : "underline"
                    : inherited.effect && inherited.effect !== "none"
                      ? "none"
                      : undefined,
                  effectColor: b ? v.effectColor : undefined,
                })
              }
              label="Effect style"
            />
            {!!(v.effect ?? inherited.effect) && (v.effect ?? inherited.effect) !== "none" && (
              <Select
                value={(v.effect ?? inherited.effect)!}
                options={[
                  { value: "underline", label: "Underscored" },
                  { value: "boldUnderline", label: "Bold underscored" },
                  { value: "wave", label: "Underwaved" },
                  { value: "strikeout", label: "Strikeout" },
                  { value: "boldDotted", label: "Dotted line" },
                ]}
                onChange={(e) => set({ effect: e as TextAttributesOverride["effect"] })}
                className={styles.effectSelect}
                aria-label="Effect"
              />
            )}
          </div>
        </>
      )}
      <div className={styles.inherited}>
        <T>The controls show the scheme's actual appearance; changes override it.</T>
      </div>
    </div>
  );
}

function ColorInput({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (c: string | undefined) => void;
  label: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <span className={styles.colorBox} style={{ background: value }}>
        <input
          type="color"
          aria-label={label}
          value={/^#[0-9a-f]{6}$/i.test(value) ? value : "#808080"}
          onChange={(e) => onChange(e.target.value)}
        />
      </span>
      <Input
        mono
        className={styles.swatchInput}
        aria-label={tx`${txPart(label)} hex`}
        value={draft ?? value}
        invalid={draft !== null && !HEX_COLOR.test(draft)}
        onChange={(e) => {
          setDraft(e.target.value);
          if (HEX_COLOR.test(e.target.value)) onChange(e.target.value.toLowerCase());
        }}
        onBlur={() => setDraft(null)}
      />
    </>
  );
}

function ColorRow({
  label,
  value,
  inherited,
  onChange,
}: {
  label: string;
  value: string | undefined;
  inherited: string | undefined;
  /** Undefined disables the row for attributes that cannot carry this channel. */
  onChange: ((c: string | undefined) => void) | undefined;
}) {
  const cleared = value === CLEAR_COLOR;
  const shown = cleared ? undefined : (value ?? inherited);
  return (
    <div className={styles.attrRow}>
      <Checkbox
        checked={shown !== undefined}
        disabled={!onChange}
        onChange={(on) =>
          onChange?.(
            on
              ? cleared
                ? (inherited ?? "#808080")
                : (shown ?? "#808080")
              : inherited !== undefined
                ? CLEAR_COLOR
                : undefined,
          )
        }
        label={label}
      />
      {shown !== undefined && <ColorInput value={shown} onChange={onChange ?? (() => undefined)} label={label} />}
    </div>
  );
}

/** Git preview sample: an editor caret line carrying the inline blame widget. */
const GIT_EDITOR_LINES: { segs: Seg[]; blame?: boolean }[] = [
  { segs: [["function", "keyword"], [" "], ["syncRoot", "functionCall"], ["("], ["info", "parameter"], [") {"]] },
  {
    segs: [
      ["  "],
      ["const", "keyword"],
      [" "],
      ["branch", "identifier"],
      [" = "],
      ["info", "parameter"],
      ["."],
      ["head", "identifier"],
      [";"],
    ],
    blame: true,
  },
  { segs: [["}"]] },
];

/** A project tree root in the Git preview; its suffix mirrors rootBranchSuffix. */
interface GitPreviewRoot {
  name: string;
  branch: string;
  branchAttr: string;
}
const GIT_PREVIEW_ROOTS: GitPreviewRoot[] = [
  { name: "openidea", branch: "main", branchAttr: "gitMasterWithRemote" },
  { name: "legacy-app", branch: "master", branchAttr: "gitMasterWithoutRemote" },
  { name: "web-client", branch: "feature/login", branchAttr: "gitLocalBranch" },
  { name: "api-server", branch: "release/2.0", branchAttr: "gitTrackingBranch" },
];

/** The Git page shows the two real surfaces instead of a code sample: the editor
 *  inline blame widget and the project tree root branch suffix. Each coloured
 *  segment selects its attribute, as the shared preview does. */
function GitPreview({
  vars,
  ids,
  reveal,
}: {
  vars: CSSProperties;
  ids: Set<string>;
  reveal: (attrId: string) => void;
}) {
  const click = (attrId: string) => revealPreviewAttr(attrId, ids, reveal);
  const blameSeg = (text: string, attrId: string, key: string) => (
    <span key={key} style={tokenStyle(A(attrId))} className={styles.clickable} onClick={() => click(attrId)}>
      <SegmentText text={text} />
    </span>
  );
  return (
    <div className={styles.gitPreview} style={vars} aria-label={tx("Color scheme preview")}>
      <div className={styles.gitSection}>
        <div className={styles.gitSectionTitle}>{tx("Editor inline blame")}</div>
        <div className={styles.gitEditor}>
          {GIT_EDITOR_LINES.map((line, i) => (
            <div
              // oxlint-disable-next-line react/no-array-index-key -- sample lines repeat; position is the identity
              key={i}
              className={`${styles.previewLine} ${line.blame ? styles.previewCaretLine : ""}`}
            >
              <span className={styles.previewGutter}>{i + 1}</span>
              <code>
                {line.segs.map(([text, attrId], j) => (
                  <span
                    // oxlint-disable-next-line react/no-array-index-key -- coloured segments repeat; position is the identity
                    key={j}
                    style={tokenStyle(attrId ? A(attrId) : undefined)}
                    className={attrId ? styles.clickable : undefined}
                    onClick={attrId ? () => click(attrId) : undefined}
                  >
                    {attrId ? <SegmentText text={text} /> : text}
                  </span>
                ))}
                {line.blame && (
                  <span className={styles.gitBlame}>
                    {blameSeg("Kitov, ", "gitBlameAuthor", "author")}
                    {blameSeg("3 days ago · ", "gitBlameDate", "date")}
                    {blameSeg("Add branch colours", "gitBlameSubject", "subject")}
                    {blameSeg(" (#123)", "gitBlameIssue", "issue")}
                  </span>
                )}
              </code>
            </div>
          ))}
        </div>
      </div>
      <div className={styles.gitSection}>
        <div className={styles.gitSectionTitle}>{tx("Project View")}</div>
        <div className={styles.gitTree}>
          {GIT_PREVIEW_ROOTS.map((root) => (
            <div key={root.name} className={styles.gitRow}>
              <span className={styles.gitChevron}>
                <Icon name="chevron-down" size={16} />
              </span>
              <span className={styles.gitContent}>
                <span className={styles.gitIconStack}>
                  <Icon name="folder" size={16} className={styles.gitFolderIcon} />
                </span>
                <span className={styles.gitRootLabel}>{root.name}</span>
                <span className={styles.gitSuffix}>
                  <span
                    className={`${styles.gitSuffixSegment} ${styles.clickable}`}
                    style={tokenStyle(A(root.branchAttr))}
                    onClick={() => click(root.branchAttr)}
                  >
                    <SegmentText text={root.branch} />
                  </span>
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * A static three-pane merge view (left parent / result / right parent) rendered through the
 * `mergeSchemePreview` editor kind — the same real CodeMirror diff decorations a merge view
 * uses, so the colours here are exactly the colours users get. Clicking a coloured line
 * selects its scheme attribute; the long unchanged stretch shows the folded wave separator.
 * Heads stay the same length so one fold range fits all panes, and every difference is
 * visible without scrolling: the heads carry the modification and the deletion, the result
 * gains `return value` right after the fold (an insertion isolated by shared lines, since
 * an adjacent delete+insert or a document-edge difference collapses into a modification).
 */
const DIFF_HEAD_A = ["bar(123)", "def foo(self):", "    # Left changes", "    pass"];
const DIFF_HEAD_RESULT = ["class MyClass", "value = 123", "def foo(self):", "    pass"];
const DIFF_HEAD_B = ["class MyClass", "value = 123", "def foo(self):", "    pass"];
const DIFF_UNCHANGED = Array.from({ length: 16 }, (_, i) => `        # unchanged context ${i + 1}`);
const DIFF_PARENT_A = [
  ...DIFF_HEAD_A,
  ...DIFF_UNCHANGED,
  "    print('mid')",
  "    print('end')",
  "def bar(self, a, b):",
  "    print a",
  "    print b",
].join("\n");
const DIFF_RESULT = [
  ...DIFF_HEAD_RESULT,
  ...DIFF_UNCHANGED,
  "    print('mid')",
  "    return value",
  "    print('end')",
  "def bar(self, a, b):",
  "    print a",
  "    print b",
].join("\n");
const DIFF_PARENT_B = [
  ...DIFF_HEAD_B,
  ...DIFF_UNCHANGED,
  "    print('mid')",
  "    print('end')",
  "def bar(self, a, b):",
  "    print a",
  "    print b",
].join("\n");
function diffMergeInput(): import("@/workbench/contributions").EditorInput {
  return {
    kind: "mergeSchemePreview",
    key: "color-scheme-diff-preview",
    data: {
      path: "untitled:diff-merge-preview.py",
      left: DIFF_PARENT_A,
      result: DIFF_RESULT,
      right: DIFF_PARENT_B,
      labels: [tx("Left"), tx("Result"), tx("Right")],
      attrs: {
        inserted: "diffInserted",
        deleted: "diffDeleted",
        modified: "diffChanged",
        wave: "diffSeparatorWave",
      },
      fold: { from: 5, to: 20, label: tx("16 unchanged lines") },
    },
  };
}

function DiffMergePreview({
  vars,
  ids,
  reveal,
}: {
  vars: CSSProperties;
  ids: Set<string>;
  reveal: (attrId: string) => void;
}) {
  const previewViewer = useContributions((s) => s.editorKinds.get("mergeSchemePreview"));
  const input = useMemo(() => diffMergeInput(), []);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const attr = (e.target as HTMLElement).closest<HTMLElement>("[data-diattr]")?.dataset.diattr;
    if (attr) revealPreviewAttr(attr, ids, reveal);
  };
  return (
    <div className={styles.diffPreview} style={vars} aria-label={tx("Color scheme preview")} onClick={onClick}>
      <Suspense fallback={<div className={styles.diffLoading}>{tx("Loading preview…")}</div>}>
        {previewViewer && <previewViewer.component input={input} />}
      </Suspense>
    </div>
  );
}

export function ColorSchemePage({
  scopes,
  landing,
  children,
}: {
  scopes: readonly string[];
  landing?: boolean;
  children?: ReactNode;
}) {
  const translate = useTx();
  const [scheme, setScheme] = useSetting<string>("editor.colorScheme", "global");
  const [overrides, setOverrides] = useSetting<Overrides>("editor.colorOverrides", "global");
  const [weight] = useSetting<number>("editor.fontWeight");
  const [boldFontWeight] = useSetting<number>("editor.boldFontWeight");
  const [redGreen = false] = useSetting<boolean>("appearance.redGreenVision", "global");
  const [rawCustoms, setCustoms] = useSetting<CustomColorSchemes>("editor.customSchemes", "global");
  const customs = useMemo(() => customSchemes(rawCustoms), [rawCustoms]);
  // Theme plugins contribute their themes' editor colours as schemes; subscribe for live updates.
  const contributed = useContributedSchemes((s) => s.schemes);
  const [report, setReport] = useState("");
  const [busy, setBusy] = useState(false);
  // One scope per page: the scope's own name is the page, not a tree level.
  const roots = useMemo(() => pageTree(scopes)[0]?.children ?? [], [scopes]);
  const ids = useMemo(() => treeIds(roots), [roots]);
  // A preview click on another sub-page starts this page on that attribute.
  const crossReveal =
    crossPageReveal && ids.has(crossPageReveal) ? ATTRIBUTES.find((x) => x.id === crossPageReveal) : undefined;
  const [selected, setSelected] = useState<string>(() => crossReveal?.id ?? "keyword");
  const [expanded, setExpanded] = useState<Set<string>>(() =>
    crossReveal ? new Set(ancestorKeys(crossReveal)) : new Set(),
  );
  const [expandedFor, setExpandedFor] = useState(scopes);
  if (expandedFor !== scopes) {
    // Scope pages share this component; restart expansion on page switch.
    setExpandedFor(scopes);
    setExpanded(new Set(roots.filter((n) => n.children?.length).map((n) => n.key)));
  }
  // Language pages have their own attributes; keep the editor on a row of this page.
  if (roots.length && !ids.has(selected)) setSelected(firstLeafId(roots));
  // Preview clicks reveal the attribute once the ancestors expanded (after the next render).
  const treeRef = useRef<TreeHandle>(null);
  const pendingReveal = useRef<string | null>(null);
  const reveal = (attrId: string) => {
    const a = ATTRIBUTES.find((x) => x.id === attrId);
    if (!a) return;
    setSelected(attrId);
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const key of ancestorKeys(a)) next.add(key);
      return next;
    });
    pendingReveal.current = attrId;
  };
  useEffect(() => {
    if (pendingReveal.current) {
      treeRef.current?.reveal(pendingReveal.current);
      pendingReveal.current = null;
    } else if (crossReveal) {
      treeRef.current?.reveal(crossReveal.id);
    }
    crossPageReveal = null;
  });
  const id = effectiveScheme(scheme, undefined, customs);
  // A scheme that follows the IDE theme shows a plugin theme's colours, as the editor does (`schemeCss`).
  const pluginTheme = usePlugins((s) => s.activeTheme);
  const followed = pluginTheme && id !== scheme ? pluginTheme.theme : undefined;
  const themeTokens = followed?.tokens;
  const mine = overrides?.[id];
  /** Keys of every group containing an overridden attribute, so the blue marks the path to the root. */
  const modifiedKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const attrId of Object.keys(mine ?? {})) {
      const a = ATTRIBUTES.find((x) => x.id === attrId);
      if (!a) continue;
      let key = "";
      for (const seg of attrSegs(a)) {
        key += `/${seg}`;
        keys.add(key);
      }
    }
    return keys;
  }, [mine]);
  const attr = ATTRIBUTES.find((a) => a.id === selected);
  const language = attr?.language;
  const inherited = useMemo(
    () => (attr ? resolvedAttribute(id, attr.id, customs, redGreen, themeTokens, mine) : {}),
    [id, attr, customs, redGreen, themeTokens, mine],
  );
  const vars = useMemo(() => {
    const next = {
      ...previewVars(id, mine, customs, language, redGreen, themeTokens),
      ...fontWeightVars(weight, boldFontWeight),
    } as CSSProperties & Record<string, string>;
    // Console preview sits on the console background, not the editor surface.
    if (scopes[0] === "Console Colors" && next["--bg-console"]) next["--bg-editor"] = next["--bg-console"];
    return next;
  }, [id, mine, customs, language, weight, boldFontWeight, scopes, redGreen, themeTokens]);
  // The attribute list and its controls sit on the UI's surface: they take the scheme's editor
  // tokens, not its UI ones (`--fg-strong`, `--bg-app`, `--border-*`), which a scheme other than
  // the theme's own would turn into unreadable text on the theme's background.
  const baseVars = useMemo(
    () =>
      ({
        ...Object.fromEntries(
          Object.entries(previewVars(id, mine, customs, undefined, redGreen, themeTokens)).filter(
            ([key]) => !/^--(?:fg|bg|border)-(?!editor)/.test(key),
          ),
        ),
        ...fontWeightVars(weight, boldFontWeight),
      }) as CSSProperties,
    [id, mine, customs, weight, boldFontWeight, redGreen, themeTokens],
  );
  const update = (attrId: string, v: TextAttributesOverride | undefined) => {
    const next: Overrides = { ...(overrides ?? {}) };
    const forScheme = { ...(next[id] ?? {}) };
    if (v) forScheme[attrId] = v;
    else delete forScheme[attrId];
    if (Object.keys(forScheme).length) next[id] = forScheme;
    else delete next[id];
    setOverrides(next);
  };
  const schemes = listSchemes(customs, contributed);
  const sample = SAMPLES[scopes[0] ?? ""] ?? SAMPLES["Language Defaults"]!;
  const schemeName = schemes.find((s) => s.id === id)?.name ?? id;
  const options = schemeSelectOptions(customs, scheme, contributed);
  const handlers = useRef<Record<string, (path?: string) => Promise<void>>>({});
  useEffect(() => {
    handlers.current = {
      import: async (file) => {
        const { open } = await import("@/platform/dialog");
        const path =
          file ??
          (await open({
            multiple: false,
            // IDEA schemes ship as .icls, but the ones people download are frequently .xml.
            filters: [{ name: tx("IntelliJ Color Scheme"), extensions: ["icls", "xml"] }],
          }));
        if (!path) return;
        // A scheme element without a name is named after its file, as IntelliJ does.
        const fallbackName =
          path
            .split(/[\\/]/)
            .at(-1)
            ?.replace(/\.[^.]+$/, "") || "Imported scheme";
        const parsed = parseIcls(await readDesktopText(path), fallbackName);
        let overwrite = false;
        // A theme plugin's scheme shares its theme's name but is not an import target: only the
        // built-in and imported schemes can collide with the imported name.
        const taken = new Set([...SCHEMES.map((s) => s.name), ...Object.values(customs).map((s) => s.name)]);
        if (taken.has(parsed.scheme.name)) {
          const canOverwrite = Object.values(customs).some((s) => s.name === parsed.scheme.name);
          const { button } = await ask({
            title: tx("Import Scheme"),
            body: tx`A scheme named '${parsed.scheme.name}' already exists.`,
            buttons: [
              ...(canOverwrite ? [{ id: "overwrite", label: tx("Overwrite") }] : []),
              { id: "both", label: tx("Keep Both"), primary: true },
            ],
          });
          if (button !== "overwrite" && button !== "both") return;
          overwrite = button === "overwrite";
        }
        const next = importScheme(customs, parsed.scheme, overwrite);
        setCustoms(next.customs);
        if (overwrite)
          setOverrides(Object.fromEntries(Object.entries(overrides ?? {}).filter(([key]) => key !== next.id)));
        setScheme(next.id);
        setReport(tx`Applied ${parsed.applied} values; skipped ${parsed.skipped} unsupported or invalid values.`);
      },
      export: async (file) => {
        const { save } = await import("@/platform/dialog");
        const path =
          file ??
          (await save({
            defaultPath: `${schemeName.replace(/[/\\:*?"<>|]/g, "_")}.icls`,
            filters: [{ name: tx("IntelliJ Color Scheme"), extensions: ["icls"] }],
          }));
        if (!path) return;
        await writeDesktopText(path, exportIcls(id, customs, mine));
        setReport(tx("Scheme exported."));
      },
      delete: async () => {
        if (
          !customs[id] ||
          !(await confirm({
            title: tx("Delete Scheme"),
            message: tx`Delete color scheme '${schemeName}'?`,
            ok: tx("Delete"),
          }))
        )
          return;
        const next = deleteScheme(customs, overrides ?? {}, scheme, id);
        setCustoms(next.customs);
        setOverrides(next.overrides);
        setScheme(next.selected);
        setReport("");
      },
    };
  });
  const pending = useRef(false);
  useEffect(
    () =>
      registerActions(
        (["import", "export", "delete"] as const).map((name) => ({
          id: `editor.colorScheme.${name}`,
          title: name === "import" ? "Import Scheme" : name === "export" ? "Export Scheme" : "Delete Scheme",
          category: "Editor",
          run: async ({ arg }) => {
            if (pending.current) return;
            pending.current = true;
            setBusy(true);
            try {
              await handlers.current[name]!(typeof arg === "string" ? arg : undefined);
            } catch (error) {
              await showError(
                tx("Import Scheme"),
                error instanceof SchemeParseError
                  ? `${tx("Invalid .icls color scheme")}: ${error.message}`
                  : String(error),
              );
            } finally {
              pending.current = false;
              setBusy(false);
            }
          },
        })),
      ),
    [],
  );
  const restoreDefaults = () =>
    setOverrides(Object.fromEntries(Object.entries(overrides ?? {}).filter(([k]) => k !== id)));
  const schemeMenu = (): MenuItem[] => [
    { label: "Import…", disabled: busy, run: () => void executeAction("editor.colorScheme.import") },
    { label: "Export…", disabled: busy, run: () => void executeAction("editor.colorScheme.export") },
    { label: "Restore", icon: "undo", disabled: !mine, run: restoreDefaults },
    // Only imported schemes can be deleted; built-in and theme schemes stay.
    ...(customs[id]
      ? ([
          { kind: "separator" },
          {
            label: "Delete…",
            icon: "trash",
            danger: true,
            disabled: busy,
            run: () => void executeAction("editor.colorScheme.delete"),
          },
        ] satisfies MenuItem[])
      : []),
  ];
  return (
    <div className={landing ? styles.page : styles.schemePage}>
      <div className={styles.schemeRow}>
        <Row label="Scheme" className={styles.schemeField}>
          <Select value={scheme} options={options} onChange={setScheme} aria-label="Scheme" />
          <IconButton
            icon="settings"
            title="Show Scheme Actions"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              showContextMenu({ x: r.left, y: r.bottom + 2 }, schemeMenu());
            }}
          />
        </Row>
      </div>
      {report && (
        <div role="status" className={styles.note}>
          {report}
        </div>
      )}
      {scheme === "theme-default" && (
        <div
          className={styles.note}
        >{tx`Follows the IDE theme: currently ${txPart(followed?.name ?? schemeName)}.`}</div>
      )}
      {redGreen && (id === "dark" || id === "light") && (
        <div className={styles.note}>
          <T>Adjust colors for red-green vision deficiency is on, so this scheme shows its red-green colors.</T>{" "}
          <button type="button" className={styles.schemeLink} onClick={() => selectPage("appearance")}>
            <T>Appearance settings</T>
          </button>
        </div>
      )}
      {landing ? (
        <nav className={styles.schemeLinks} aria-label={tx("Color scheme pages")}>
          {SCHEME_SUBPAGES.map((p) => (
            <button key={p.id} type="button" className={styles.schemeLink} onClick={() => selectPage(p.id)}>
              {tx(p.title)}
            </button>
          ))}
        </nav>
      ) : (
        <SplitGroup orientation="vertical" className={styles.schemeSplit}>
          <SplitPanel defaultSize="62%" minSize="154px">
            <div className={styles.schemeBody} style={baseVars}>
              <div className={styles.attrTree}>
                <Tree<Node>
                  aria-label="Color scheme attributes"
                  roots={roots}
                  getKey={(n) => n.key}
                  getLabel={(n) => translate(n.label)}
                  getChildren={(n) => n.children}
                  isExpandable={(n) => !!n.children?.length}
                  expanded={expanded}
                  onExpandedChange={setExpanded}
                  handleRef={treeRef}
                  multiSelect={false}
                  selected={new Set([selected])}
                  onSelectionChange={(_s, lead) => lead?.attr && setSelected(lead.attr.id)}
                  renderNode={(n) => (
                    <span
                      className={`${styles.treeLabel} ${(n.attr ? mine?.[n.attr.id] : modifiedKeys.has(n.key)) ? styles.attrModified : ""}`}
                    >
                      {translate(n.label)}
                    </span>
                  )}
                  speedSearch
                />
              </div>
              <section className={styles.attrPanel} aria-label={tx("Color scheme options")}>
                {attr && (
                  <AttributeEditor
                    key={`${id}/${attr.id}`}
                    attr={attr}
                    inherited={inherited}
                    value={mine?.[attr.id]}
                    onChange={(v) => update(attr.id, v)}
                  />
                )}
                {children && <div className={styles.schemeExtraOptions}>{children}</div>}
              </section>
            </div>
          </SplitPanel>
          <SplitHandle aria-label={tx("Resize color scheme preview")} />
          <SplitPanel defaultSize="38%" minSize="88px">
            {scopes[0] === "Git" ? (
              <GitPreview vars={vars} ids={ids} reveal={reveal} />
            ) : scopes[0] === "Diff & Merge" ? (
              <DiffMergePreview vars={vars} ids={ids} reveal={reveal} />
            ) : (
              <pre className={styles.schemePreview} style={vars} aria-label={tx("Color scheme preview")}>
                {sample.code.map((line, i) => (
                  <div
                    // oxlint-disable-next-line react/no-array-index-key -- sample lines repeat; position is the identity
                    key={i}
                    className={`${styles.previewLine} ${i === sample.caret ? styles.previewCaretLine : ""}`}
                  >
                    <span className={styles.previewGutter}>{i + 1}</span>
                    <code>
                      {line.map(([text, attrId], j) => {
                        const attr = attrId !== undefined ? A(attrId) : undefined;
                        const inPage = attr !== undefined && ids.has(attrId!);
                        return (
                          <span
                            // oxlint-disable-next-line react/no-array-index-key -- coloured segments repeat; position is the identity
                            key={j}
                            style={tokenStyle(attr)}
                            className={attr ? styles.clickable : undefined}
                            onClick={
                              attr
                                ? () => {
                                    if (inPage) reveal(attrId!);
                                    else {
                                      crossPageReveal = attrId!;
                                      selectPage(attrPageId(attr));
                                    }
                                  }
                                : undefined
                            }
                          >
                            {attr ? <SegmentText text={text} /> : text}
                          </span>
                        );
                      })}
                    </code>
                  </div>
                ))}
              </pre>
            )}
          </SplitPanel>
        </SplitGroup>
      )}
    </div>
  );
}
