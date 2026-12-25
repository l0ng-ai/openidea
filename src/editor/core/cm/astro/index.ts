/**
 * Astro components: a TypeScript frontmatter between `---` fences
 * (`astro.grammar`), then an HTML template whose `{…}` expressions, in text
 * and in tags, are TSX. `<script>` is TypeScript, as Astro compiles it.
 */
import { LRLanguage, LanguageSupport } from "@codemirror/language";
import { html } from "@codemirror/lang-html";
import { tsxLanguage, typescriptLanguage } from "@codemirror/lang-javascript";
import { styleTags, tags as t } from "@lezer/highlight";
import {
  IterMode,
  Parser,
  parseMixed,
  type Input,
  type NestedParse,
  type PartialParse,
  type SyntaxNodeRef,
  type TreeFragment,
} from "@lezer/common";
import { JS_TAGS } from "../jsTags";
import { parser } from "./parser";

const tsParser = typescriptLanguage.parser.configure({ props: [styleTags(JS_TAGS)] });
const tsxParser = tsxLanguage.parser.configure({ props: [styleTags(JS_TAGS)] });

// To reuse old inner trees, parseMixed takes those that the node at a mount's
// start and its ancestors had with the same parser. So each kind of mount has
// its own instance (see angular/index.ts).
const documentTextParser = tsxParser.configure({}),
  elementTextParser = tsxParser.configure({}),
  tagParser = tsxParser.configure({});

const templateHTML = html({
  selfClosingTags: true,
  // Other script types (`application/ld+json`) keep HTML's own nesting.
  nestedLanguages: [{ tag: "script", attrs: (a) => !a.type || a.type === "module", parser: tsParser }],
});

const BRACE_L = 123,
  BRACE_R = 125,
  BACKSLASH = 92,
  QUOTES = new Set([34, 39, 96]);

type Range = { from: number; to: number };

/** Where a scan of expression braces stands between two pieces of text. */
type Scan = { depth: number; quote: number };

function pushRange(out: Range[], from: number, to: number) {
  const last = out[out.length - 1];
  if (last && last.to === from) last.to = to;
  else out.push({ from, to });
}

/**
 * Appends to `out` the parts of `text`, which starts at `from`, inside `{…}`,
 * braces included. Strings count only inside braces, so prose apostrophes
 * stay text.
 */
function scanBraces(text: string, from: number, scan: Scan, out: Range[]) {
  let start = scan.depth > 0 ? 0 : -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (scan.quote) {
      if (ch === BACKSLASH && scan.depth > 0) i++;
      else if (ch === scan.quote) scan.quote = 0;
    } else if (QUOTES.has(ch) && scan.depth > 0) {
      scan.quote = ch;
    } else if (ch === BRACE_L) {
      if (scan.depth++ === 0) start = i;
    } else if (ch === BRACE_R && scan.depth > 0 && --scan.depth === 0) {
      pushRange(out, from + start, from + i + 1);
      start = -1;
    }
  }
  if (scan.depth > 0 && start >= 0) pushRange(out, from + start, from + text.length);
}

/**
 * Nodes of an element's own text. Markup inside an expression splits it into
 * several (`{ok && <b>yes</b>}`), and HTML reads `&&` as entities and the
 * fragment brackets `<>`, `</>` as incomplete tags.
 */
const TEXT_NODES = new Set([
  "Text",
  "EntityReference",
  "CharacterReference",
  "InvalidEntity",
  "IncompleteTag",
  "IncompleteCloseTag",
]);

/** The expressions in the text directly in `node`, `null` without any. */
function textExpressions(node: SyntaxNodeRef, input: Input): Range[] | null {
  const out: Range[] = [];
  const scan: Scan = { depth: 0, quote: 0 };
  const child = node.node.cursor(IterMode.IgnoreMounts);
  if (child.firstChild()) {
    do {
      if (TEXT_NODES.has(child.name)) scanBraces(input.read(child.from, child.to), child.from, scan, out);
    } while (child.nextSibling());
  }
  return out.length ? out : null;
}

const SLASH = 47,
  STAR = 42,
  DOLLAR = 36,
  BACKTICK = 96,
  NEWLINE = 10;

/** What ends an HTML attribute name or value, or starts an entity in one. */
const ATTR_BREAK = /[\s"'<>`=/&]/g;
const TAG_NAME = /\/?([a-zA-Z][^\s/>]*)/y;
const RAW_TEXT = new Set(["script", "style", "textarea"]);

/**
 * The end of the expression whose `{` is at `start`, past its `}`, or -1
 * when it isn't closed. Strings and comments may hold braces; quoted strings
 * end with their line, so an unclosed one doesn't run on.
 */
function expressionEnd(s: string, start: number): number {
  // Open braces, and the template literals that `${` nests in.
  const open: number[] = [];
  for (let i = start; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (open[open.length - 1] === BACKTICK) {
      if (ch === BACKSLASH) i++;
      else if (ch === BACKTICK) open.pop();
      else if (ch === DOLLAR && s.charCodeAt(i + 1) === BRACE_L) {
        open.push(BRACE_L);
        i++;
      }
    } else if (ch === BRACE_L || ch === BACKTICK) {
      open.push(ch);
    } else if (ch === BRACE_R) {
      open.pop();
      if (!open.length) return i + 1;
    } else if (ch === 34 || ch === 39) {
      for (i++; i < s.length && s.charCodeAt(i) !== ch && s.charCodeAt(i) !== NEWLINE; i++) {
        if (s.charCodeAt(i) === BACKSLASH) i++;
      }
    } else if (ch === SLASH && s.charCodeAt(i + 1) === SLASH) {
      i = s.indexOf("\n", i);
      if (i < 0) return -1;
    } else if (ch === SLASH && s.charCodeAt(i + 1) === STAR) {
      i = s.indexOf("*/", i + 2) + 1;
      if (i <= 0) return -1;
    }
  }
  return -1;
}

/**
 * The expressions in a tag: values, shorthands and spreads. Quotes outside
 * braces delimit attribute values, whose braces are literal; an unclosed
 * expression runs to the end of the tag.
 */
function tagExpressions(node: SyntaxNodeRef, input: Input): Range[] | null {
  const out: Range[] = [];
  const text = input.read(node.from, node.to);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = text.indexOf(ch, i + 1);
      if (i < 0) break;
    } else if (ch === "{") {
      const end = expressionEnd(text, i);
      out.push({ from: node.from + i, to: node.from + (end < 0 ? text.length : end) });
      if (end < 0) break;
      i = end - 1;
    }
  }
  return out.length ? out : null;
}

const TAGS = new Set(["OpenTag", "SelfClosingTag", "OpenScriptTag", "OpenStyleTag", "OpenTextareaTag"]);

function mixExpressions(node: SyntaxNodeRef, input: Input): NestedParse | null {
  if (TAGS.has(node.name)) {
    const overlay = tagExpressions(node, input);
    return overlay && { parser: tagParser, overlay };
  }
  if (node.name === "Document" || node.name === "Element") {
    const overlay = textExpressions(node, input);
    return overlay && { parser: node.name === "Document" ? documentTextParser : elementTextParser, overlay };
  }
  return null;
}

/**
 * `text` with each `{…}` in a tag made one HTML attribute name or value: the
 * characters that would end one become `_`, keeping offsets. HTML would end
 * `class:list={["a b"]}` at the quote and read the rest of the tag as text.
 * A value's braces become quotes, as an unquoted value takes in the `/` of `a={b}/>`.
 * An unclosed `{` is left alone, so typing one doesn't swallow the file.
 */
export function maskTagExpressions(text: string): string {
  let out = "",
    copied = 0;
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i)) {
    i++;
    if (text.startsWith("!--", i)) {
      i = text.indexOf("-->", i + 3);
      if (i < 0) break;
      continue;
    }
    TAG_NAME.lastIndex = i;
    const name = TAG_NAME.exec(text);
    if (!name) continue;
    let afterEquals = false;
    for (i = TAG_NAME.lastIndex; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === ">" || ch === "<") break;
      const isValue = afterEquals;
      if (!/[ \t\r\n]/.test(ch)) afterEquals = ch === "=";
      if (ch === '"' || ch === "'") {
        i = text.indexOf(ch, i + 1);
        if (i < 0) i = text.length;
      } else if (ch === "{") {
        const end = expressionEnd(text, i);
        if (end < 0) continue;
        const masked = text.slice(i, end).replace(ATTR_BREAK, "_");
        out += text.slice(copied, i) + (isValue ? `"${masked.slice(1, -1)}"` : masked);
        copied = end;
        i = end - 1;
      }
    }
    // Script, style and textarea text holds no tags; `<script />` holds none at all.
    const tag = name[1]!.toLowerCase();
    if (text[i] === ">" && text[i - 1] !== "/" && !name[0].startsWith("/") && RAW_TEXT.has(tag)) {
      // Where HTML ends it: lowercase, `>` right after the name.
      const close = text.indexOf(`</${tag}>`, i);
      if (close < 0) break;
      i = close;
    }
  }
  return copied ? out + text.slice(copied) : text;
}

/** `base` with `text`, its masked template from `from`, in place of the template. */
function maskedInput(base: Input, from: number, text: string): Input {
  const to = from + text.length;
  return {
    length: base.length,
    lineChunks: false,
    chunk: (pos) => (pos >= from && pos < to ? text.slice(pos - from) : base.chunk(pos)),
    read: (a, b) => (a >= from && b <= to ? text.slice(a - from, b - from) : base.read(a, b)),
  };
}

const htmlParser = (templateHTML.language as LRLanguage).parser;
const mixer = parseMixed(mixExpressions);

/**
 * HTML reads the masked template, so expressions in tags are whole attributes,
 * and the expressions mounted on its tree read the real text.
 */
class TemplateParser extends Parser {
  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    // Masks the whole template on each parse, which is linear in its length.
    const from = ranges[0]!.from,
      text = input.read(from, ranges[ranges.length - 1]!.to),
      masked = maskTagExpressions(text);
    const htmlInput = masked === text ? input : maskedInput(input, from, masked);
    return mixer(htmlParser.startParse(htmlInput, fragments, ranges), input, fragments, ranges);
  }
}

const templateParser = new TemplateParser();

const componentParser = parser.configure({
  props: [styleTags({ FrontmatterFence: t.processingInstruction })],
  wrap: parseMixed((node) => {
    if (node.name === "FrontmatterScript") return { parser: tsParser };
    if (node.name === "Template") return { parser: templateParser };
    return null;
  }),
});

export const astroLanguage = LRLanguage.define({ name: "astro", parser: componentParser });

export function astro(): LanguageSupport {
  return new LanguageSupport(astroLanguage, [templateHTML.support]);
}
