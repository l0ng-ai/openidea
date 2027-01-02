/**
 * Bidirectional CommonMark + GFM Markdown <-> TipTap ProseMirror JSON codec.
 *
 * Strictly scoped to constructs that serialize cleanly to standard Markdown files:
 * - Blocks: paragraphs, ATX headings (H1–H6), bullet/ordered/task lists (nested),
 *   blockquotes, fenced code blocks (with language), horizontal rules, GFM pipe
 *   tables (single-paragraph cells + column alignment, no merged cells), display
 *   TeX math (`$$...$$`), and verbatim preserved raw blocks (YAML front matter,
 *   reference link definitions, raw HTML blocks).
 * - Inline: bold, italic, strikethrough, inline code, links, images (including
 *   an HTML `img` with a pixel width after resizing), inline TeX
 *   math (`$...$`), hard breaks. No underline, highlight, text color, or paragraph
 *   alignment.
 */
import { Marked, Tokenizer, type MarkedExtension, type Token, type Tokens } from "marked";
import type { JSONContent } from "@tiptap/react";
import { mathExtension } from "@/editor/lsp/markdownMath";
import { ALERT_MARKER } from "../alerts";
import { escapeHtml, sizedImageTokenizer, sizedImageWidth } from "../render";

export type TableAlign = "left" | "center" | "right" | null;

export interface MarkdownBlockLineRange {
  line: number;
  endLine: number;
  /** 0-based source lines of each `<li>` in DOM order for list blocks. */
  itemLines?: number[];
}

interface MarkSpec {
  type: "bold" | "italic" | "strike" | "code" | "link" | "literal";
  attrs?: Record<string, unknown>;
}

interface MathToken extends Tokens.Generic {
  type: "blockMath" | "inlineMath";
  raw: string;
  text: string;
  display: boolean;
}

const FRONT_MATTER_RE = /^(---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*)(?:\r?\n|$)/;
const INLINE_BR_RE = /^<br\s*\/?>$/i;

const FOOTNOTE_RE = /\[\^[^\s\\`[\]]+\](?!\()/;
/** A tag, a comment or another piece of HTML inside a paragraph, as CommonMark defines it. */
const INLINE_HTML =
  /<\/?[a-z][a-z\d-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<!--(?:-?>|[^]*?-->)|<\?[^]*?\?>|<!\[CDATA\[[^]*?\]\]>|<![a-z][^]*?>/i;
/** What the `literal` mark stands for: footnote labels, the first line of a GitHub alert, HTML, or an escaped `<`. */
const LITERAL_RE = new RegExp(`\\[[\\^!][^\\s\\\\\`[\\]]+\\]|${INLINE_HTML.source}`, "gi");
/** Stands for HTML of the source while the text around it is escaped. Half a character: no file has one alone. */
const HTML_PLACEHOLDER = "\uD800";
const HTML_PLACEHOLDERS = /\uD800(?![\uDC00-\uDFFF])/g;

/** Reads what marked drops or takes for something else, so that an edit does not lose it. */
const sourceExtension: MarkedExtension = {
  tokenizer: {
    def(src) {
      const token = Tokenizer.prototype.def.call(this, src);
      // `[^1]: note` is a footnote, not the target of `[text][^1]`.
      if (token && /^\^\S+$/.test(token.tag)) token.tag += "\n";
      // Only the first definition of a label counts, and marked leaves the others out of the document.
      while (token && token.tag in this.lexer.tokens.links) token.tag += "\n";
      return token;
    },
  },
  extensions: [
    {
      name: "footnoteReference",
      level: "inline",
      start: (src) => FOOTNOTE_RE.exec(src)?.index,
      tokenizer(src) {
        const match = FOOTNOTE_RE.exec(src);
        return match?.index === 0 ? { type: "footnoteReference", raw: match[0] } : undefined;
      },
    },
  ],
};

const lexer = new Marked({ gfm: true, breaks: false, tokenizer: sizedImageTokenizer }).use(
  mathExtension(),
  sourceExtension,
);

const countLines = (s: string) => {
  let n = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) n++;
  return n;
};

/** Extracts leading YAML front matter if present, returning it verbatim alongside the body. */
function splitFrontMatter(source: string): { frontMatter: string | null; body: string; bodyStartLine: number } {
  const match = FRONT_MATTER_RE.exec(source);
  if (!match) return { frontMatter: null, body: source, bodyStartLine: 0 };
  const raw = match[1]!;
  // Validate that at least one YAML key-value line exists inside the block so a leading `---` HR isn't misread.
  const lines = raw.split(/\r?\n/).slice(1, -1);
  const hasField = lines.some((l) => /^[^\s#:-][^:]*?:/.test(l));
  if (!hasField) return { frontMatter: null, body: source, bodyStartLine: 0 };
  const bodyStartLine = countLines(match[0]) + (match[0].endsWith("\n") ? 0 : 1);
  return { frontMatter: raw, body: source.slice(match[0].length), bodyStartLine };
}

/** The text of a token. Next to a decoded `&#93;`, marked also turns a bare `&` into `&amp;`. */
function decodedText({ raw, text }: Tokens.Text): string {
  // Inside a tag such as `<kbd>`, marked decodes nothing.
  if (raw === text) return text.replaceAll("&#91;", "[").replaceAll("&#93;", "]");
  const template = document.createElement("template");
  return raw.replace(/&#(?:\d+|x[\da-f]+);/gi, (reference) => {
    template.innerHTML = reference;
    return template.content.textContent;
  });
}

function makeTextNode(text: string, marks: readonly MarkSpec[]): JSONContent | null {
  if (!text) return null;
  return marks.length ? { type: "text", text, marks: marks.map((m) => ({ ...m })) } : { type: "text", text };
}

function sameMarks(a?: readonly MarkSpec[], b?: readonly MarkSpec[]): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) {
    const ma = a![i]!;
    const mb = b![i]!;
    if (ma.type !== mb.type) return false;
    if (JSON.stringify(ma.attrs ?? null) !== JSON.stringify(mb.attrs ?? null)) return false;
  }
  return true;
}

function mergeAdjacentText(nodes: JSONContent[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const node of nodes) {
    const prev = out.at(-1);
    if (
      prev &&
      prev.type === "text" &&
      node.type === "text" &&
      sameMarks(prev.marks as MarkSpec[] | undefined, node.marks as MarkSpec[] | undefined)
    ) {
      prev.text = `${prev.text ?? ""}${node.text ?? ""}`;
    } else {
      out.push(node);
    }
  }
  return out;
}

function convertInlineTokens(tokens: readonly Token[] | undefined, marks: readonly MarkSpec[] = []): JSONContent[] {
  if (!tokens?.length) return [];
  const out: JSONContent[] = [];
  for (const token of tokens) {
    switch (token.type) {
      // A task item with blank lines has its checkbox inside the first paragraph; `checked` already holds it.
      case "checkbox":
        break;
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens?.length) {
          out.push(...convertInlineTokens(t.tokens, marks));
        } else {
          const node = makeTextNode(decodedText(t), marks);
          if (node) out.push(node);
        }
        break;
      }
      case "footnoteReference": {
        out.push(makeTextNode(token.raw, [...marks, { type: "literal" }])!);
        break;
      }
      case "escape": {
        const { text } = token as Tokens.Escape;
        // Without its backslash, `\<T>` would be a tag and `\&lt;` a character reference.
        const escaped: MarkSpec = { type: "literal", attrs: { escaped: true } };
        const node = makeTextNode(text, /[<&]/.test(text) ? [...marks, escaped] : marks);
        if (node) out.push(node);
        break;
      }
      case "strong": {
        const t = token as Tokens.Strong;
        const nextMarks = marks.some((m) => m.type === "bold") ? marks : [...marks, { type: "bold" as const }];
        out.push(...convertInlineTokens(t.tokens, nextMarks));
        break;
      }
      case "em": {
        const t = token as Tokens.Em;
        const nextMarks = marks.some((m) => m.type === "italic") ? marks : [...marks, { type: "italic" as const }];
        out.push(...convertInlineTokens(t.tokens, nextMarks));
        break;
      }
      case "del": {
        const t = token as Tokens.Del;
        const nextMarks = marks.some((m) => m.type === "strike") ? marks : [...marks, { type: "strike" as const }];
        out.push(...convertInlineTokens(t.tokens, nextMarks));
        break;
      }
      case "codespan": {
        const t = token as Tokens.Codespan;
        const nextMarks = marks.some((m) => m.type === "code") ? marks : [...marks, { type: "code" as const }];
        const node = makeTextNode(t.text, nextMarks);
        if (node) out.push(node);
        break;
      }
      case "link": {
        const t = token as Tokens.Link;
        const linkMark: MarkSpec = {
          type: "link",
          attrs: { href: t.href, ...(t.title ? { title: t.title } : {}) },
        };
        const nextMarks = [...marks.filter((m) => m.type !== "link"), linkMark];
        const children = t.tokens?.length ? convertInlineTokens(t.tokens, nextMarks) : [];
        if (children.length) {
          out.push(...children);
        } else {
          const fallback = makeTextNode(t.text || t.href, nextMarks);
          if (fallback) out.push(fallback);
        }
        break;
      }
      case "image": {
        const t = token as Tokens.Image;
        const imageNode: JSONContent = {
          type: "markdownImage",
          attrs: {
            src: t.href ?? "",
            alt: t.text ?? "",
            title: t.title ?? null,
          },
          ...(marks.length ? { marks: marks.map((m) => ({ ...m })) } : {}),
        };
        out.push(imageNode);
        break;
      }
      case "inlineMath": {
        const t = token as MathToken;
        out.push({
          type: "inlineMath",
          attrs: { tex: t.text },
        });
        break;
      }
      case "br": {
        out.push({ type: "hardBreak" });
        break;
      }
      case "html": {
        const raw = (token as Tokens.HTML).raw ?? (token as Tokens.HTML).text ?? "";
        const width = sizedImageWidth(raw);
        if (width !== null) {
          // A template decodes entities without fetching the image. Only the
          // regular image NodeView may resolve the source or request consent.
          const template = document.createElement("template");
          template.innerHTML = raw;
          const img = template.content.firstElementChild!;
          out.push({
            type: "markdownImage",
            attrs: {
              src: img.getAttribute("src"),
              alt: img.getAttribute("alt"),
              title: img.getAttribute("title"),
              width,
            },
            ...(marks.length ? { marks: marks.map((m) => ({ ...m })) } : {}),
          });
        } else if (INLINE_BR_RE.test(raw.trim())) {
          out.push({ type: "hardBreak", attrs: { html: raw.trim() } });
        } else {
          const node = makeTextNode(raw, [...marks, { type: "literal" }]);
          if (node) out.push(node);
        }
        break;
      }
      default: {
        const fallbackText = "text" in token && typeof token.text === "string" ? token.text : token.raw;
        const node = makeTextNode(fallbackText, marks);
        if (node) out.push(node);
        break;
      }
    }
  }
  return mergeAdjacentText(out);
}

function paragraphFromInline(inline: JSONContent[]): JSONContent {
  return inline.length ? { type: "paragraph", content: inline } : { type: "paragraph" };
}

function convertListItemBlocks(item: Tokens.ListItem): JSONContent[] {
  const blocks: JSONContent[] = [];
  let pendingInline: JSONContent[] = [];

  const flushInline = () => {
    if (!pendingInline.length) return;
    // Strip trailing newline left by tight list items before a nested list.
    const last = pendingInline.at(-1);
    if (last?.type === "text" && last.text?.endsWith("\n")) {
      last.text = last.text.replace(/\n+$/, "");
      if (!last.text) pendingInline.pop();
    }
    if (pendingInline.length) blocks.push(paragraphFromInline(mergeAdjacentText(pendingInline)));
    pendingInline = [];
  };

  for (const token of item.tokens) {
    if (token.type === "checkbox" || token.type === "space") continue;
    if (token.type === "text") {
      const t = token as Tokens.Text;
      pendingInline.push(...(t.tokens?.length ? convertInlineTokens(t.tokens) : convertInlineTokens([t])));
      continue;
    }
    flushInline();
    blocks.push(...convertBlockToken(token));
  }
  flushInline();
  return blocks.length ? blocks : [{ type: "paragraph" }];
}

function collectTokenListItemLines(tokens: readonly Token[], baseText: string, baseLine: number, out: number[]): void {
  let cursor = 0;
  for (const token of tokens) {
    const index = baseText.indexOf(token.raw, cursor);
    if (index < 0) break;
    const tokenLine = baseLine + countLines(baseText.slice(0, index));
    if (token.type === "list") {
      let line = tokenLine;
      for (const item of (token as Tokens.List).items) {
        out.push(line);
        collectTokenListItemLines(item.tokens, item.text, line, out);
        line += countLines(item.raw);
      }
    } else if (token.type === "blockquote") {
      const bq = token as Tokens.Blockquote;
      collectTokenListItemLines(bq.tokens, bq.text, tokenLine, out);
    }
    cursor = index + token.raw.length;
  }
}

function convertListToken(
  list: Tokens.List,
  startLine?: number,
  ranges?: MarkdownBlockLineRange[],
  raws?: string[],
): JSONContent[] {
  const out: JSONContent[] = [];
  let runKind: "task" | "ordered" | "bullet" | null = null;
  let runItems: JSONContent[] = [];
  let orderedStart = typeof list.start === "number" ? list.start : 1;
  let consumedOrdered = 0;
  let itemLine = startLine ?? 0;
  let runStartLine = itemLine;
  let runEndLine = itemLine;
  let runItemLines: number[] = [];
  let runRaw = "";
  let blankLineAbove = false;

  const flushRun = () => {
    if (!runKind || !runItems.length) return;
    // An item added after the first one is spaced like the next.
    if (runItems[1]?.attrs?.spaced) runItems[0]!.attrs = { ...runItems[0]!.attrs, spaced: true };
    if (runKind === "task") {
      out.push({ type: "taskList", content: runItems });
    } else if (runKind === "ordered") {
      out.push({
        type: "orderedList",
        attrs: { start: orderedStart },
        content: runItems,
      });
      orderedStart += consumedOrdered;
      consumedOrdered = 0;
    } else {
      out.push({ type: "bulletList", content: runItems });
    }
    if (ranges) {
      ranges.push({ line: runStartLine, endLine: runEndLine, itemLines: runItemLines });
      runItemLines = [];
    }
    raws?.push(runRaw);
    runRaw = "";
    runKind = null;
    runItems = [];
  };

  for (const item of list.items) {
    const kind: "task" | "ordered" | "bullet" = item.task ? "task" : list.ordered ? "ordered" : "bullet";
    if (runKind !== null && runKind !== kind) flushRun();
    const spaced = runKind !== null && blankLineAbove && { spaced: true };
    if (runKind === null) runStartLine = itemLine;
    blankLineAbove = /\n[ \t]*\n[ \t]*$/.test(item.raw);
    runKind = kind;
    runRaw += item.raw;
    const content = convertListItemBlocks(item);
    if (kind === "task") {
      runItems.push({
        type: "taskItem",
        attrs: { checked: Boolean(item.checked), ...spaced },
        content,
      });
    } else {
      if (kind === "ordered") consumedOrdered++;
      runItems.push({ type: "listItem", ...(spaced && { attrs: spaced }), content });
    }
    if (ranges) {
      runItemLines.push(itemLine);
      collectTokenListItemLines(item.tokens, item.text, itemLine, runItemLines);
      runEndLine = itemLine + countLines(item.raw.trimEnd()) + 1;
      itemLine += countLines(item.raw);
    }
  }
  flushRun();
  return out;
}

/** The source of every cell of a table row, including those beyond the last column, which GFM leaves out. */
function sourceCells(row: string): string[] {
  const cells = Array.from(row.matchAll(/((?:\\.|[^|])*)(?:\||$)/g), (match) => match[1]!);
  if (!cells[0]!.trim()) cells.shift();
  while (cells.length && !cells.at(-1)!.trim()) cells.pop();
  return cells;
}

function convertTableToken(table: Tokens.Table): JSONContent {
  const colCount = Math.max(table.header.length, table.align.length);
  const alignOf = (col: number): TableAlign => table.align[col] ?? null;

  const headerCells: JSONContent[] = Array.from({ length: colCount }, (_, col) => {
    const cell = table.header[col];
    const inline = cell ? convertInlineTokens(cell.tokens) : [];
    return {
      type: "tableHeader",
      attrs: { align: alignOf(col) },
      content: [paragraphFromInline(inline)],
    };
  });

  const rows: JSONContent[] = [{ type: "tableRow", content: headerCells }];
  const sourceRows = table.raw.split("\n").slice(2);
  for (const [index, row] of table.rows.entries()) {
    const cells: JSONContent[] = Array.from({ length: colCount }, (_, col) => {
      const cell = row[col];
      const inline = cell ? convertInlineTokens(cell.tokens) : [];
      return {
        type: "tableCell",
        attrs: { align: alignOf(col) },
        content: [paragraphFromInline(inline)],
      };
    });
    const extraCells = sourceCells(sourceRows[index]!).slice(colCount).join("|").trim();
    rows.push({ type: "tableRow", ...(extraCells && { attrs: { extraCells } }), content: cells });
  }

  return { type: "table", content: rows };
}

function convertBlockToken(token: Token): JSONContent[] {
  switch (token.type) {
    case "space":
      return [];
    case "heading": {
      const t = token as Tokens.Heading;
      const level = Math.max(1, Math.min(6, t.depth));
      const inline = convertInlineTokens(t.tokens);
      return [{ type: "heading", attrs: { level }, ...(inline.length ? { content: inline } : {}) }];
    }
    case "paragraph": {
      const t = token as Tokens.Paragraph;
      return [paragraphFromInline(convertInlineTokens(t.tokens))];
    }
    case "blockquote": {
      const t = token as Tokens.Blockquote;
      const inner = t.tokens.flatMap(convertBlockToken);
      const first = t.tokens[0];
      const marker = first?.type === "paragraph" && ALERT_MARKER.exec((first as Tokens.Paragraph).text);
      const text = inner[0]?.content?.[0];
      const literal = marker ? `[!${marker[1]}]` : "";
      if (literal && text?.text?.startsWith(literal)) {
        const rest = makeTextNode(text.text.slice(literal.length), []);
        inner[0]!.content!.splice(0, 1, makeTextNode(literal, [{ type: "literal" }])!, ...(rest ? [rest] : []));
      }
      return [{ type: "blockquote", content: inner.length ? inner : [{ type: "paragraph" }] }];
    }
    case "list":
      return convertListToken(token as Tokens.List);
    case "code": {
      const t = token as Tokens.Code;
      const language = t.lang?.trim() ?? "";
      // At the end of a file, marked leaves the last newline in indented code.
      const text = t.codeBlockStyle === "indented" ? t.text.replace(/\n+$/, "") : t.text;
      return [
        {
          type: "codeBlock",
          attrs: { language: language || null },
          ...(text ? { content: [{ type: "text", text }] } : {}),
        },
      ];
    }
    case "hr":
      return [{ type: "horizontalRule" }];
    case "table":
      return [convertTableToken(token as Tokens.Table)];
    case "blockMath": {
      const t = token as MathToken;
      return [{ type: "blockMath", attrs: { tex: t.text.trim() } }];
    }
    case "html":
    case "def": {
      const raw = token.raw.replace(/\n+$/, "");
      if (!raw.trim()) return [];
      return [{ type: "markdownRawBlock", attrs: { raw, kind: token.type === "def" ? "reference" : "html" } }];
    }
    default: {
      const raw = token.raw.replace(/\n+$/, "");
      if (!raw.trim()) return [];
      return [{ type: "markdownRawBlock", attrs: { raw, kind: "raw" } }];
    }
  }
}

/** Parses CommonMark + GFM, optionally recording the source of each block and 0-based line ranges. */
export function markdownToTipTapDoc(
  source: string,
  sourceBlocks?: string[],
  blockLines?: MarkdownBlockLineRange[],
): JSONContent {
  const normalized = source.replace(/\r\n/g, "\n");
  const { frontMatter, body, bodyStartLine } = splitFrontMatter(normalized);
  const content: JSONContent[] = [];

  if (frontMatter) {
    sourceBlocks?.push(frontMatter);
    blockLines?.push({ line: 0, endLine: bodyStartLine });
    content.push({
      type: "markdownRawBlock",
      attrs: { raw: frontMatter, kind: "frontmatter" },
    });
  }

  let line = bodyStartLine;
  const tokens = lexer.lexer(body);
  for (const token of tokens) {
    const start = line;
    line += countLines(token.raw);
    const listRanges = blockLines && token.type === "list" ? [] : undefined;
    // A mixed task/bullet list produces several nodes from a single token.
    const raws = token.type === "list" ? [] : [token.raw];
    const nodes =
      token.type === "list"
        ? convertListToken(token as Tokens.List, start, listRanges, raws)
        : convertBlockToken(token);
    if (!nodes.length) continue;
    sourceBlocks?.push(...raws.map((raw) => raw.replace(/\n+$/, "")));
    if (blockLines) {
      if (listRanges) {
        blockLines.push(...listRanges);
      } else {
        const endLine = start + countLines(token.raw.trimEnd()) + 1;
        for (let i = 0; i < nodes.length; i++) blockLines.push({ line: start, endLine });
      }
    }
    content.push(...nodes);
  }

  if (!content.length) {
    blockLines?.push({ line: 0, endLine: 1 });
    content.push({ type: "paragraph" });
  }
  return { type: "doc", content };
}

// ---------------------------------------------------------------------------
// TipTap JSON -> CommonMark + GFM Markdown serializer
// ---------------------------------------------------------------------------

function formatInlineCode(text: string): string {
  let maxRun = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && /\S/.test(text));
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function formatDestination(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (/[\s()]/.test(trimmed)) return `<${trimmed}>`;
  return trimmed;
}

function formatTitle(title: string | null | undefined): string {
  if (!title) return "";
  return ` "${title.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function imageAttribute(value: string): string {
  // Keep links, GFM table cells and line breaks outside the tag intact.
  return escapeHtml(value).replace(/[\\[\]|\r\n]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function formatImage(node: JSONContent): string {
  const src = String(node.attrs?.src ?? "");
  const alt = String(node.attrs?.alt ?? "");
  const title = typeof node.attrs?.title === "string" ? node.attrs.title : null;
  const width = node.attrs?.width;
  if (Number.isSafeInteger(width) && width > 0) {
    const tooltip = title === null ? "" : ` title="${imageAttribute(title)}"`;
    return `<img src="${imageAttribute(src)}" alt="${imageAttribute(alt)}"${tooltip} width="${width}">`;
  }
  return `![${alt.replace(/([\\[\]])/g, "\\$1")}](${formatDestination(src)}${formatTitle(title)})`;
}

/** `bracket` is written for `[`: `\[` opens math if a `\]` follows. */
function escapeMarkdownText(text: string, bracket: string, inLink: boolean): string {
  return text.replace(/[\\*_~`[\]<]/g, (c, offset: number) => {
    if (c === "[") return bracket;
    // Only a link needs its text free of `]`.
    if (c === "]") return inLink ? "&#93;" : c;
    // An example typed as prose must not turn into a real image on reload.
    return c === "<" && sizedImageWidth(text.slice(offset)) === null ? c : `\\${c}`;
  });
}

/**
 * Escapes line-leading CommonMark/GFM block markers in serialized paragraph text so
 * plain prose like `> note`, `# tag`, `- item`, `1. item`, `---`, `<div>`, `$$`, or
 * four leading spaces cannot re-parse as a different block on reload.
 */
function escapeParagraphLineStart(line: string): string {
  if (sizedImageWidth(line) !== null) return line;
  if (/^(?: {4}| {0,3}\t)/.test(line)) {
    return line[0] === "\t" ? `&#9;${line.slice(1)}` : `&#32;${line.slice(1)}`;
  }
  return line
    .replace(/^([ ]{0,3})(#{1,6})(?=[ \t]|$)/, "$1\\$2")
    .replace(/^([ ]{0,3})>/, "$1\\>")
    .replace(/^([ ]{0,3})-(?=[ \t]|$)/, "$1\\-")
    .replace(/^([ ]{0,3})(-[ \t-]*)$/, "$1\\$2")
    .replace(/^([ ]{0,3})\+(?=[ \t]|$)/, "$1\\+")
    .replace(/^([ ]{0,3})(=+[ \t]*)$/, "$1\\$2")
    .replace(/^([ ]{0,3})(\d{1,9})([.)])(?=[ \t]|$)/, "$1$2\\$3")
    .replace(/^([ ]{0,3})</, "$1\\<")
    .replace(/^([ ]{0,3})\$\$/, "$1\\$\\$")
    .replace(/^([ ]{0,3})\|/, "$1\\|")
    .replace(/^([ ]{0,3}):(?=-)/, "$1\\:");
}

function escapeParagraphBlockStarts(text: string): string {
  if (!text) return text;
  return text.split("\n").map(escapeParagraphLineStart).join("\n");
}

function escapeTableCellPipes(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1]!;
      i++;
      continue;
    }
    out += ch === "|" ? "\\|" : ch;
  }
  return out;
}

/** Outermost first when several marks cover the same text. */
const MARK_ORDER = ["link", "strike", "bold", "italic"];

function sameMark(a: MarkSpec, b: MarkSpec): boolean {
  return a.type === b.type && a.attrs?.href === b.attrs?.href && a.attrs?.title === b.attrs?.title;
}

const DELIMITERS: Partial<Record<MarkSpec["type"], string>> = { strike: "~~", bold: "**", italic: "*" };

function wrapInMark(inner: string, mark: MarkSpec): string {
  const delimiter = DELIMITERS[mark.type];
  if (delimiter) {
    // Spaces go outside: `**bold **` is not emphasis, its asterisks would show as text.
    const text = inner.trim();
    if (!text) return inner;
    const start = inner.indexOf(text);
    return inner.slice(0, start) + delimiter + text + delimiter + inner.slice(start + text.length);
  }
  const title = typeof mark.attrs?.title === "string" ? mark.attrs.title : null;
  return `[${inner}](${formatDestination(String(mark.attrs?.href ?? ""))}${formatTitle(title)})`;
}

/** Writes `source` as it is. With `html`, puts it there and returns a placeholder. */
function keepHtml(source: string, html?: string[]): string {
  if (!html) return source;
  html.push(source);
  return HTML_PLACEHOLDER;
}

/** Writes text with the `literal` mark as it was in the source, but escapes what was typed into it. */
function serializeLiteral(text: string, bracket: string, inLink: boolean, html?: string[]): string {
  // What is left of a tag stays open for the rest of it to be typed again.
  const typed = (part: string) =>
    part.replace(/<|[^<]+/g, (c) => (c === "<" ? keepHtml(c, html) : escapeMarkdownText(c, bracket, inLink)));
  let out = "";
  let at = 0;
  for (const { 0: source, index } of text.matchAll(LITERAL_RE)) {
    out += typed(text.slice(at, index));
    at = index + source.length;
    if (source.startsWith("<")) out += keepHtml(source, html);
    else if (text[at] === "(") {
      // `[^1](` would start a link.
      out += `${source}&#40;`;
      at++;
    } else out += source;
  }
  return out + typed(text.slice(at));
}

/**
 * Puts `html` back into the lines of a paragraph, except where it would now start an HTML block, which
 * ends at a blank line or later and has no Markdown in it. In a list, any line can start one.
 */
function restoreHtml(text: string, html: readonly string[], inList: boolean): string {
  let next = 0;
  let above = "";
  return text
    .split("\n")
    .map((line) => {
      const first = html[next];
      const rest = line.replace(HTML_PLACEHOLDERS, () => html[next++]!);
      const start = rest.length - rest.trimStart().length;
      let restored = rest;
      if (
        line.trimStart().search(HTML_PLACEHOLDERS) === 0 &&
        lexer.lexer(above + rest).at(above ? 1 : 0)?.type === "html"
      ) {
        const after = rest.slice(start + first!.length);
        restored = INLINE_BR_RE.test(first!)
          ? `  \n${after}`
          : `${escapeParagraphBlockStarts(`\\<${escapeMarkdownText(first!.slice(1), "&#91;", false)}`)}${after}`;
      }
      above = restored.trim() && !inList ? "x\n" : "";
      return restored;
    })
    .join("\n");
}

/**
 * Serializes adjacent text nodes, wrapping each stretch that shares a mark once and the longest
 * stretch outermost: a wrapper per node would put delimiters side by side (`****`), which no longer
 * parse as emphasis.
 */
function serializeTextRun(
  run: readonly JSONContent[],
  bracket: string,
  html?: string[],
  applied: readonly MarkSpec[] = [],
): string {
  let out = "";
  for (let i = 0; i < run.length;) {
    const node = run[i]!;
    const marks = (node.marks as MarkSpec[] | undefined) ?? [];
    let outer: MarkSpec | undefined;
    let end = i + 1;
    for (const type of MARK_ORDER) {
      const mark = marks.find((m) => m.type === type);
      if (!mark || applied.some((m) => sameMark(m, mark))) continue;
      let stop = i + 1;
      while (stop < run.length && (run[stop]!.marks as MarkSpec[] | undefined)?.some((m) => sameMark(m, mark))) stop++;
      if (!outer || stop > end) [outer, end] = [mark, stop];
    }
    if (outer) {
      out += wrapInMark(serializeTextRun(run.slice(i, end), bracket, html, [...applied, outer]), outer);
    } else {
      const raw = node.text ?? "";
      const has = (type: MarkSpec["type"]) => marks.some((m) => m.type === type);
      if (has("code")) out += formatInlineCode(raw);
      else if (marks.some((m) => m.type === "literal" && m.attrs?.escaped)) {
        out += raw.replace(/[<&]|[^<&]+/g, (c) =>
          /[<&]/.test(c) ? `\\${c}` : escapeMarkdownText(c, bracket, has("link")),
        );
      } else if (has("literal")) out += serializeLiteral(raw, bracket, has("link"), html);
      else {
        const text = escapeMarkdownText(raw, bracket, has("link"));
        // `[^1](` would start a link.
        const previous = run[i - 1];
        const afterLabel =
          previous?.text?.endsWith("]") &&
          (previous.marks as MarkSpec[] | undefined)?.some((m) => m.type === "literal");
        out += afterLabel ? text.replace(/^\(/, "&#40;") : text;
      }
    }
    i = end;
  }
  return out;
}

/**
 * `**Note:**text` is not bold: next to a letter, a delimiter must not have punctuation on its inner side.
 * Takes that punctuation out of the mark, as `**Note**:text`.
 */
function movePunctuationOutside(nodes: readonly JSONContent[]): JSONContent[] {
  const out: JSONContent[] = [];
  const marksOf = (node: JSONContent) => (node.marks as MarkSpec[] | undefined) ?? [];
  const isPlain = (node: JSONContent) => node.type === "text" && !marksOf(node).some((m) => m.type === "code");
  /** A tag moves as a whole. */
  const isHtml = (node: JSONContent) =>
    !!node.text?.includes("<") && marksOf(node).some((m) => m.type === "literal" && !m.attrs?.escaped);
  /** `node` without the marks that end between it and `neighbor`. */
  const unmarked = (node: JSONContent, neighbor: JSONContent) =>
    marksOf(node).filter((m) => !(m.type in DELIMITERS) || marksOf(neighbor).some((other) => sameMark(m, other)));
  const push = (text: string, marks: readonly MarkSpec[]) => {
    const node = makeTextNode(text, marks);
    if (node) out.push(node);
  };
  for (const node of nodes) {
    const previous = out.at(-1);
    if (!previous || !isPlain(previous) || !isPlain(node)) {
      out.push(node);
      continue;
    }
    const before = previous.text ?? "";
    const after = node.text ?? "";
    const closing = /^[^\s\p{P}\p{S}]/u.test(after)
      ? isHtml(previous)
        ? before
        : /[\p{P}\p{S}]+$/u.exec(before)?.[0]
      : undefined;
    const opening = /[^\s\p{P}\p{S}]$/u.test(before)
      ? isHtml(node)
        ? after
        : /^[\p{P}\p{S}]+/u.exec(after)?.[0]
      : undefined;
    if (closing && unmarked(previous, node).length < marksOf(previous).length) {
      out.pop();
      push(before.slice(0, -closing.length), marksOf(previous));
      push(closing, unmarked(previous, node));
      out.push(node);
    } else if (opening && unmarked(node, previous).length < marksOf(node).length) {
      push(opening, unmarked(node, previous));
      push(after.slice(opening.length), marksOf(node));
    } else out.push(node);
  }
  return mergeAdjacentText(out);
}

function serializeInline(
  content: readonly JSONContent[] | undefined,
  place: "paragraph" | "listItem" | "heading" | "tableCell" = "paragraph",
): string {
  if (!content?.length) return "";
  const nodes = movePunctuationOutside(content);
  // Code and math are written as they are, and the alt text of an image needs its `]` escaped.
  const closesMath =
    JSON.stringify(nodes).includes("\\\\]") ||
    nodes.some((node) => node.type === "markdownImage" && String(node.attrs?.alt).includes("]"));
  const bracket = closesMath ? "&#91;" : "\\[";
  const html = place === "heading" || place === "tableCell" ? undefined : ([] as string[]);
  let out = "";
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.type === "text") {
      let end = i + 1;
      while (nodes[end]?.type === "text") end++;
      out += serializeTextRun(nodes.slice(i, end), bracket, html);
      i = end - 1;
      continue;
    }
    switch (node.type) {
      case "hardBreak": {
        const tag = node.attrs?.html ?? (html ? null : "<br>");
        out += tag ? keepHtml(tag, html) : "  \n";
        break;
      }
      case "markdownImage": {
        const link = (node.marks as MarkSpec[] | undefined)?.find((m) => m.type === "link");
        const image = formatImage(node);
        out += link ? wrapInMark(image, link) : image;
        break;
      }
      case "inlineMath": {
        const tex = String(node.attrs?.tex ?? "").trim();
        if (tex) out += `$${tex}$`;
        break;
      }
      default:
        break;
    }
  }
  if (place === "tableCell") return escapeTableCellPipes(out.replace(/\r?\n/g, "<br>"));
  // `Title⏎more⏎===` is one heading, and `# Title` ends with its line.
  if (place === "heading") return out.replace(/\s*\n\s*/g, " ");
  return restoreHtml(escapeParagraphBlockStarts(out), html!, place === "listItem");
}

function serializeCodeBlock(node: JSONContent): string {
  const lang = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : "";
  const text = (node.content ?? []).map((c) => c.text ?? "").join("");
  let maxBackticks = 2;
  for (const match of text.matchAll(/`{3,}/g)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = "`".repeat(maxBackticks + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

function isListNodeType(type: string | undefined): boolean {
  return type === "bulletList" || type === "orderedList" || type === "taskList";
}

function serializeListItem(item: JSONContent, marker: string, startLine = 0, itemLines?: number[]): string {
  itemLines?.push(startLine);
  // The checkbox is content, so what follows it lines up with the bullet's text: four more spaces would be code.
  const indent = " ".repeat(item.type === "taskItem" ? 2 : marker.length);
  const blocks = item.content ?? [{ type: "paragraph" }];
  const rendered: string[] = [];
  let line = startLine;

  for (let i = 0; i < blocks.length; i++) {
    const child = blocks[i]!;
    const isNestedList = isListNodeType(child.type);
    const childStart = i === 0 ? line : line + (isNestedList ? 1 : 2);
    const blockMd =
      child.type === "paragraph"
        ? serializeInline(child.content, "listItem")
        : serializeBlock(child, childStart, itemLines);
    line = childStart + countLines(blockMd);
    if (i === 0) {
      const lines = blockMd.split("\n");
      rendered.push(lines.map((l, idx) => (idx === 0 ? `${marker}${l}` : l ? `${indent}${l}` : "")).join("\n"));
    } else {
      const lines = blockMd.split("\n");
      const indented = lines.map((l) => (l ? `${indent}${l}` : "")).join("\n");
      rendered.push(isNestedList ? `\n${indented}` : `\n\n${indented}`);
    }
  }
  return rendered.join("");
}

function serializeList(
  items: readonly JSONContent[],
  markerFor: (item: JSONContent, index: number) => string,
  startLine: number,
  itemLines?: number[],
): string {
  const parts: string[] = [];
  let line = startLine;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const gap = i === 0 ? "" : item.attrs?.spaced ? "\n\n" : "\n";
    line += gap.length;
    const part = serializeListItem(item, markerFor(item, i), line, itemLines);
    parts.push(gap + part);
    line += countLines(part);
  }
  return parts.join("");
}

function delimiterForAlign(align: TableAlign): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

function serializeTable(node: JSONContent): string {
  const rows = node.content ?? [];
  if (!rows.length) return "";
  const colCount = Math.max(...rows.map((r) => r.content?.length ?? 0), 1);
  const alignments: TableAlign[] = Array.from({ length: colCount }, (_, col) => {
    const firstCell = rows[0]?.content?.[col];
    const align = firstCell?.attrs?.align;
    return align === "left" || align === "center" || align === "right" ? align : null;
  });

  const formatRow = (row: JSONContent): string => {
    const cells = Array.from({ length: colCount }, (_, col) => {
      const cell = row.content?.[col];
      const para = cell?.content?.[0];
      const text = para ? serializeInline(para.content, "tableCell").trim() : "";
      return ` ${text} `;
    });
    const extraCells = row.attrs?.extraCells;
    return `|${cells.join("|")}|${extraCells ? ` ${extraCells} |` : ""}`;
  };

  // A row that has become the header needs a delimiter for each of its cells.
  const headerExtras = rows[0]!.attrs?.extraCells;
  if (headerExtras) alignments.push(...sourceCells(`|${headerExtras}|`).map(() => null));

  const out: string[] = [];
  out.push(formatRow(rows[0]!));
  out.push(`|${alignments.map((a) => ` ${delimiterForAlign(a)} `).join("|")}|`);
  for (let i = 1; i < rows.length; i++) {
    out.push(formatRow(rows[i]!));
  }
  return out.join("\n");
}

function serializeBlock(node: JSONContent, startLine = 0, itemLines?: number[]): string {
  switch (node.type) {
    case "paragraph":
      return serializeInline(node.content);
    case "heading": {
      const level = Math.max(1, Math.min(6, Number(node.attrs?.level ?? 1)));
      const text = serializeInline(node.content, "heading");
      return `${"#".repeat(level)} ${text}`.trimEnd();
    }
    case "blockquote": {
      const children = node.content ?? [];
      const parts: string[] = [];
      let line = startLine;
      for (let i = 0; i < children.length; i++) {
        if (i > 0) line += 2;
        const part = serializeBlock(children[i]!, line, itemLines);
        parts.push(part);
        line += countLines(part);
      }
      return parts
        .join("\n\n")
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    }
    case "bulletList":
      return serializeList(node.content ?? [], () => "- ", startLine, itemLines);
    case "orderedList": {
      const start = typeof node.attrs?.start === "number" ? node.attrs.start : 1;
      return serializeList(node.content ?? [], (_item, idx) => `${start + idx}. `, startLine, itemLines);
    }
    case "taskList":
      return serializeList(
        node.content ?? [],
        (item) => (item.attrs?.checked ? "- [x] " : "- [ ] "),
        startLine,
        itemLines,
      );
    case "codeBlock":
      return serializeCodeBlock(node);
    case "horizontalRule":
      return "---";
    case "table":
      return serializeTable(node);
    case "blockMath": {
      const tex = String(node.attrs?.tex ?? "").trim();
      return `$$\n${tex}\n$$`;
    }
    case "markdownRawBlock":
      return String(node.attrs?.raw ?? "");
    default:
      return serializeInline(node.content);
  }
}

/** The text of a paragraph without formatting. */
function plainText(block: JSONContent | undefined): string | undefined {
  if (block?.type !== "paragraph") return undefined;
  const plain = block.content?.every((node) => node.type === "text" && !node.marks?.some((m) => m.type !== "literal"));
  return plain ? block.content!.map((node) => node.text).join("") : undefined;
}

/** Keep literal commands intact when escaping them would not change how they parse. */
function serializeDraftBlock(block: JSONContent, itemLines?: number[]): string {
  const markdown = serializeBlock(block, 0, itemLines);
  const text = plainText(block);
  if (!text || text === markdown) return markdown;
  const parsed = markdownToTipTapDoc(text).content;
  return parsed?.length === 1 && plainText(parsed[0]) === text ? text : markdown;
}

/** The source text of every top-level block, with the whitespace around them: `gaps[i]` precedes `blocks[i]`. */
export interface SourceLayout {
  blocks: string[];
  lines: MarkdownBlockLineRange[];
  gaps: string[];
  end: string;
  references: string;
}

/** The block of the source a node of the edited document comes from, and whether it is still unchanged. */
export interface SourceMatch {
  index: number;
  same: boolean;
}

type Links = ReturnType<typeof lexer.lexer>["links"];

/** The link definitions of the document, including those inside quotes and lists. */
function referenceDefinitions(node: JSONContent): string {
  if (node.type === "markdownRawBlock") return node.attrs?.kind === "reference" ? `${node.attrs.raw}\n` : "";
  return (node.content ?? []).map(referenceDefinitions).join("");
}

/** Parses `source` along with the layout needed to write its untouched blocks back verbatim. */
export function parseWithLayout(source: string): {
  doc: JSONContent;
  lines: MarkdownBlockLineRange[];
  layout?: SourceLayout;
} {
  const blocks: string[] = [];
  const lines: MarkdownBlockLineRange[] = [];
  const doc = markdownToTipTapDoc(source, blocks, lines);
  if (blocks.length !== doc.content?.length) return { doc, lines };
  const gaps: string[] = [];
  let offset = 0;
  for (const block of blocks) {
    const start = source.indexOf(block, offset);
    if (start < 0 || source.slice(offset, start).trim()) return { doc, lines };
    gaps.push(source.slice(offset, start));
    offset = start + block.length;
  }
  const end = source.slice(offset);
  if (end.trim()) return { doc, lines };
  return { doc, lines, layout: { blocks, lines, gaps, end, references: referenceDefinitions(doc) } };
}

/**
 * Finds the source block of each current top-level node. ProseMirror reuses the nodes an edit does not touch;
 * an edited one is taken for the block that followed its predecessor in the source, if that one is gone.
 */
export function matchSourceBlocks<T extends { type: unknown; eq(other: T): boolean }>(
  current: readonly T[],
  original: readonly T[],
): Array<SourceMatch | undefined> {
  const indexes = new Map(original.map((node, index) => [node, index]));
  const present = new Set(current.map((node) => indexes.get(node)));
  const matches: Array<SourceMatch | undefined> = [];
  let previous: number | undefined = -1;
  for (const node of current) {
    let index = indexes.get(node);
    let same = index !== undefined;
    if (index === undefined && previous !== undefined && !present.has(previous + 1)) {
      const candidate = original[previous + 1];
      if (candidate && candidate.type === node.type) {
        index = previous + 1;
        // Undo restores an equal node, not the same one.
        same = candidate.eq(node);
      }
    }
    matches.push(index === undefined ? undefined : { index, same });
    previous = index;
  }
  return matches;
}

/** Serializes a TipTap document, reusing the source of unchanged blocks and optionally recording line ranges. */
export function tipTapDocToMarkdown(
  doc: JSONContent,
  trailingNewline = true,
  source?: { layout?: SourceLayout; matches: ReadonlyArray<SourceMatch | undefined>; draft?: boolean },
  blockLines?: MarkdownBlockLineRange[],
): string {
  const blocks = doc.content ?? [];
  if (blocks.length === 1 && blocks[0]?.type === "paragraph" && !blocks[0].content?.length) {
    blockLines?.push({ line: 0, endLine: 1 });
    return "";
  }
  const layout = source?.layout;
  const references = referenceDefinitions(doc);
  const labels =
    layout && references !== layout.references
      ? [layout.references, references].map((definitions) => lexer.lexer(definitions).links)
      : undefined;
  const kept: boolean[] = [];
  /** The last block written so far that is not an empty paragraph. */
  let aboveIndex = -1;
  const typesOf = (markdown: string) => markdownToTipTapDoc(markdown).content!.map((block) => block.type);

  /** Whether the source of an unchanged block still means the same where it is now. */
  const reusable = (raw: string, index: number, i: number, follows: boolean) => {
    // Indented text becomes part of a list or indented code that was not above it, or a list written anew.
    const above = blocks[aboveIndex]?.type;
    const joins = isListNodeType(above) || above === "codeBlock";
    if (/^[ \t]/.test(raw) && joins && !(follows && kept[i - 1])) return false;
    // A fence left open at the end of the file would swallow what is added after it.
    if (index === layout!.blocks.length - 1 && i < blocks.length - 1 && typesOf(`${raw}\n\nx`).length === 1)
      return false;
    // `[text][ref]` is a link only while `ref` is defined, and a repeated definition must not take over.
    const changed = (label: string, links: Links, others: Links) => {
      const href = others[label]?.href;
      if (href === links[label]!.href) return false;
      for (let key = `${label}\n`; key in links; key += "\n") if (links[key]!.href === href) return true;
      return !(label in others);
    };
    return !labels?.some((links, version) =>
      Array.from(raw.matchAll(/\[((?:\\.|[^\\[\]])+)\]/g), ([, label]) =>
        label!.toLowerCase().replace(/\s+/g, " "),
      ).some((label) => label in links && changed(label, links, labels[1 - version]!)),
    );
  };

  let out = "";
  let line = 0;
  let previousText = "";
  blocks.forEach((block, i) => {
    const match = source?.matches[i];
    const previousIndex = i ? source?.matches[i - 1]?.index : -1;
    const follows = match !== undefined && previousIndex === match.index - 1;
    const raw = match?.same ? layout?.blocks[match.index] : undefined;
    kept[i] = raw !== undefined && reusable(raw, match!.index, i, follows);

    let itemLines: number[] | undefined;
    let text: string;
    if (kept[i]) {
      text = raw!;
      const range = layout!.lines[match!.index]!;
      itemLines = range.itemLines?.map((n) => n - range.line);
    } else {
      itemLines = blockLines && isListNodeType(block.type) ? [] : undefined;
      text = source?.draft ? serializeDraftBlock(block, itemLines) : serializeBlock(block, 0, itemLines);
    }

    let gap = i ? "\n\n" : "";
    if (follows && layout) {
      const original = layout.gaps[match.index]!;
      // Without a blank line in between, a rewritten block may join its neighbor: `text` + `---` is a heading.
      const separate =
        !i ||
        countLines(original) > 1 ||
        (kept[i - 1] && kept[i]) ||
        typesOf(previousText + original + text).join() === `${blocks[i - 1]!.type},${block.type}`;
      if (separate) gap = original;
    }

    line += countLines(gap);
    if (blockLines) {
      const start = line;
      const endLine = start + countLines(text.trimEnd()) + 1;
      blockLines.push(
        itemLines?.length
          ? { line: start, endLine, itemLines: itemLines.map((n) => start + n) }
          : { line: start, endLine },
      );
    }
    line += countLines(text);
    out += gap + text;
    previousText = text;
    if (text) aboveIndex = i;
  });
  if (!out) return "";
  // A rule that has become the first line must not open front matter.
  if (blocks[0]!.type === "horizontalRule" && splitFrontMatter(out).frontMatter) out = `***${out.slice(3)}`;
  if (layout && source.matches[blocks.length - 1]?.index === layout.blocks.length - 1) return out + layout.end;
  return trailingNewline ? `${out}\n` : out;
}

/** Computes the minimal UTF-16 replacement range turning `prev` into `next`, or `null` when equal. */
export function minimalTextDiff(prev: string, next: string): { from: number; to: number; insert: string } | null {
  if (prev === next) return null;
  let from = 0;
  const maxPrefix = Math.min(prev.length, next.length);
  while (from < maxPrefix && prev.charCodeAt(from) === next.charCodeAt(from)) from++;

  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (prevEnd > from && nextEnd > from && prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)) {
    prevEnd--;
    nextEnd--;
  }
  return { from, to: prevEnd, insert: next.slice(from, nextEnd) };
}
