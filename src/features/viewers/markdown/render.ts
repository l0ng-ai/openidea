/**
 * Markdown → sanitized HTML for the preview. Every top-level block (or run of
 * blocks inside one HTML container) is wrapped in an element carrying its
 * 0-based source line (`data-line`) for scroll sync; images keep their source in `data-src` and are loaded by the preview
 * (local files through the backend, as the CSP blocks file URLs). Mermaid
 * blocks become `[data-mermaid]` placeholders, drawn by `./mermaid`; math becomes `[data-math]`
 * placeholders, typeset by the preview (`renderMath`). YAML front matter is shown
 * as a table of its top-level fields.
 */
import { Marked, Renderer, type Token, type TokenizerObject, type Tokens, type TokensList } from "marked";
import DOMPurify from "dompurify";
import { mathExtension } from "@/editor/lsp/markdownMath";
import { takeDetachedHtml } from "@/platform/detachedDocument";
import { opensOtherShare } from "@/platform/paths";
import { renderBlockquote } from "./alerts";
import { footnoteExtension, renderFootnotes } from "./footnotes";
import { yieldPreviewWork } from "./previewTasks";

export const ANCHOR_PREFIX = "user-content-";

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Recognize only Live Preview's sized image form; preserve richer HTML as raw source. */
export function sizedImageWidth(source: string): number | null {
  const match = /^ {0,3}<img src="[^"<>\n]*" alt="[^"<>\n]*"(?: title="[^"<>\n]*")? width="([1-9]\d*)"\s*\/?>/.exec(
    source,
  );
  if (!match) return null;
  const width = Number(match[1]);
  return Number.isSafeInteger(width) ? width : null;
}

// Keep these tags inline. Otherwise a leading <img> starts an HTML block
// and Marked stops parsing the rest of the paragraph as Markdown.
export const sizedImageTokenizer: TokenizerObject = {
  html(src) {
    return sizedImageWidth(src) === null ? false : undefined;
  },
};

const FENCE_ATTR = "data-markdown-fence";
export const markdownFenceMarker = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
  value.toString(36),
).join("-");
const defaultRenderer = new Renderer();
const listItemLines = new WeakMap<Tokens.ListItem, number>();

export const isRenderedFence = (pre: HTMLElement): boolean => pre.hasAttribute(FENCE_ATTR);

const previewParsers = new Map<string, Marked>();

function parserFor(source: string, marker = markdownFenceMarker, breaks = false): Marked {
  // A missing delimiter in the whole input is also missing from nested blocks. Positive
  // matches still use the normal rules, including delimiters inside literal code or HTML.
  const blockMath = source.includes("$$") || source.includes("\\[");
  const footnotes = source.includes("[^");
  if (marker !== markdownFenceMarker) return previewParser(marker, breaks, blockMath, footnotes);
  const key = `${breaks}:${blockMath}:${footnotes}`;
  let parser = previewParsers.get(key);
  if (!parser) {
    parser = previewParser(marker, breaks, blockMath, footnotes);
    previewParsers.set(key, parser);
  }
  return parser;
}

function previewParser(marker: string, breaks: boolean, blockMath: boolean, footnotes: boolean): Marked {
  const fenceStart = `<pre ${FENCE_ATTR}="${marker}">`;
  return new Marked({
    gfm: true,
    breaks,
    tokenizer: sizedImageTokenizer,
    renderer: {
      blockquote: renderBlockquote,
      listitem(item) {
        const line = listItemLines.get(item);
        if (line === undefined) return false;
        const html = defaultRenderer.listitem.call(this, item);
        return html.replace(/^<li>/, `<li data-markdown-line-offset="${line}">`);
      },
      code(token) {
        const { text, lang, codeBlockStyle } = token;
        if (lang?.trim().split(/\s+/)[0]?.toLowerCase() === "mermaid")
          return `<div data-mermaid="">${fenceStart}<code class="language-mermaid">${escapeHtml(text)}</code></pre></div>\n`;
        if (codeBlockStyle === "indented") return false;
        return defaultRenderer.code(token).replace("<pre>", fenceStart);
      },
    },
  }).use(mathExtension({ blockStarts: blockMath }), footnoteExtension(ANCHOR_PREFIX, footnotes));
}

// Own instance: hooks must not leak into the hover / documentation renderer.
let purifier: ReturnType<typeof DOMPurify> | null = null;

/** Whether the webview would read `value` as an address on another host: it drops blanks and takes `\` for `/`. */
const namesHost = (value: string) =>
  /^(https?:|[\\/]{2})/i.test([...value].filter((c) => c.charCodeAt(0) > 32).join(""));

function purify(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  const p = DOMPurify(window);
  // The preview loads nothing from other hosts. Only a link, opened on a click, names one;
  // an image keeps its source for the preview to refuse.
  p.addHook("uponSanitizeAttribute", (node, data) => {
    if (data.attrName === FENCE_ATTR) {
      // Keep provenance without exposing the marker in the preview DOM
      data.keepAttr = node.tagName === "PRE" && data.attrValue === markdownFenceMarker;
      if (data.keepAttr) data.attrValue = "";
      return;
    }
    if (data.attrName === "alt" || data.attrName === "title") return;
    if (data.attrName === "href" && node.tagName === "A") return;
    if (data.attrName === "src" && node.tagName === "IMG") return;
    if (namesHost(data.attrValue)) data.keepAttr = false;
  });
  p.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "IMG") {
      const src = node.getAttribute("src");
      node.removeAttribute("src");
      if (src) node.setAttribute("data-src", src);
    } else if (node.tagName === "VIDEO" || node.tagName === "AUDIO") {
      const src = node.getAttribute("src");
      node.removeAttribute("src");
      if (src) node.setAttribute("data-src", src);
      if (node.tagName === "VIDEO") {
        const poster = node.getAttribute("poster");
        node.removeAttribute("poster");
        if (poster) node.setAttribute("data-poster", poster);
      }
    }
    if (node.tagName === "A" && node.getAttribute("href")) node.setAttribute("rel", "noopener noreferrer");
  });
  purifier = p;
  return p;
}

/** GitHub-style heading anchor: lower case, punctuation dropped, spaces → dashes. */
export const slugify = (text: string): string => slugOf(text.trim());

function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** The text of `tokens` as rendered: no markup, link destinations or images. */
function visibleText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === "html" || token.type === "image" || token.type === "footnoteReference") return "";
      if ("tokens" in token && token.tokens) return visibleText(token.tokens);
      return "text" in token && typeof token.text === "string" ? token.text : token.raw;
    })
    .join("");
}

/**
 * The anchor of the next heading in document order; `slugs` holds those of the headings before it.
 * As on GitHub, the space beside an image or a tag at either end becomes a dash.
 */
export const headingAnchor = (slugs: Map<string, number>, heading: Token): string =>
  uniqueHeadingSlug(slugs, slugOf(visibleText((heading as Tokens.Heading).tokens)));

/** Reserve an unused heading slug, including suffixes claimed by earlier headings. */
export function uniqueHeadingSlug(slugs: Map<string, number>, base: string): string {
  let suffix = slugs.get(base) ?? 0;
  let id = base;
  while (slugs.has(id)) id = `${base}-${++suffix}`;
  slugs.set(base, suffix);
  slugs.set(id, 0);
  return id;
}

const countLines = (s: string) => {
  let n = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) n++;
  return n;
};

function markListItems(list: Tokens.List, start: number) {
  let line = start;
  for (const item of list.items) {
    listItemLines.set(item, line);
    let cursor = 0;
    for (const token of item.tokens) {
      const index = item.text.indexOf(token.raw, cursor);
      if (index < 0) break;
      if (token.type === "list") markListItems(token as Tokens.List, line + countLines(item.text.slice(0, index)));
      cursor = index + token.raw.length;
    }
    line += countLines(item.raw);
  }
}

/** The YAML front matter at the start of `text`: its top-level fields and how many lines it spans. */
export function frontMatter(text: string): { fields: [string, string][]; lines: number } | null {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const fields: [string, string][] = [];
  for (const raw of m[1]!.split(/\r?\n/)) {
    const field = /^([^\s#:-][^:]*?):(?:[ \t]+(.*))?$/.exec(raw);
    if (field) fields.push([field[1]!.trim(), (field[2] ?? "").trim()]);
    else if (raw.trim() && !raw.trimStart().startsWith("#")) {
      // A nested mapping or a list belongs to the field above it; anything else isn't front matter.
      const last = fields.at(-1);
      if (!last || !/^[\s-]/.test(raw)) return null;
      last[1] = last[1] ? `${last[1]}\n${raw}` : raw;
    }
  }
  return fields.length ? { fields, lines: countLines(m[0]) + (m[0].endsWith("\n") ? 0 : 1) } : null;
}

/** `text` without the indentation all its lines share. */
function dedent(text: string): string {
  const lines = text.split("\n");
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length));
  return lines.map((l) => l.slice(indent)).join("\n");
}

function frontMatterTable(fields: readonly [string, string][]): string {
  const rows = fields.map(([key, value]) => {
    // Nested values keep their YAML layout.
    const shown = value.includes("\n")
      ? `<pre>${escapeHtml(dedent(value.replace(/^\n+/, "")))}</pre>`
      : escapeHtml(value);
    return `<tr><th>${escapeHtml(key)}</th><td>${shown}</td></tr>`;
  });
  return `<table data-front-matter=""><tbody>${rows.join("")}</tbody></table>`;
}

// Containers whose open and close tags may sit in separate HTML blocks with Markdown between them.
const CONTAINER_TAGS = new Set([
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "div",
  "dl",
  "figure",
  "footer",
  "header",
  "main",
  "nav",
  "ol",
  "section",
  "table",
  "ul",
]);
const TAG = /<(\/?)([a-zA-Z][\w-]*)(?:"[^"]*"|'[^']*'|[^'">])*?(\/?)>/g;

/** Applies the container tags an HTML block opens and closes to `open`, the stack of unclosed ones. */
function trackContainers(raw: string, open: string[]) {
  for (const [, closing, name, selfClosing] of raw.replace(/<!--[\s\S]*?(?:-->|$)/g, "").matchAll(TAG)) {
    const tag = name!.toLowerCase();
    if (!CONTAINER_TAGS.has(tag) || selfClosing) continue;
    if (!closing) open.push(tag);
    else if (open.includes(tag)) open.length = open.lastIndexOf(tag);
  }
}

export type MarkdownBlock = { line: number; endLine: number; html: string };
export type MarkdownMarkup = string | readonly MarkdownBlock[];

function lexBlocks(body: string, parser: Marked): TokensList {
  // Marked repeatedly scans the remaining input for block boundaries. Keep the bytes of
  // standalone embedded images out of those scans and restore their URLs before rendering.
  // Match destinations only so Marked parses the alt text, then validate the resulting tokens.
  const prefix = "openidea-embedded-image-";
  if (!body.includes(";base64,") || body.includes(prefix)) return parser.lexer(body);
  const urls: string[] = [];
  const compact = body.replace(
    /\]\((data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]{256,}={0,2})\)(?=[ \t]*\r?$)/gm,
    (_, url: string) => {
      urls.push(url);
      return `](${prefix}${urls.length - 1})`;
    },
  );
  const tokens = parser.lexer(compact);
  let restored = 0;
  for (const token of tokens) {
    if (restored === urls.length) break;
    if (!token.raw.includes(prefix)) continue;
    const image = token.type === "paragraph" && token.tokens?.length === 1 && token.tokens[0];
    if (!image || image.type !== "image" || image.href !== prefix + restored || token.raw.trimEnd() !== image.raw)
      return parser.lexer(body);
    image.href = urls[restored++]!;
  }
  return restored === urls.length ? tokens : parser.lexer(body);
}

/** Top-level source ranges; an open HTML container groups its enclosed blocks. */
export function parseMarkdownBlocks(text: string, marker = markdownFenceMarker, breaks = false): MarkdownBlock[] {
  const front = frontMatter(text);
  const body = front ? text.split("\n").slice(front.lines).join("\n") : text;
  const parser = parserFor(body, marker, breaks);
  const tokens = lexBlocks(body, parser);
  const slugs = new Map<string, number>();
  let line = front?.lines ?? 0;
  const out = front ? [{ line: 0, endLine: front.lines, html: frontMatterTable(front.fields) }] : [];
  // Blocks inside an HTML container left open (`<details>`, `<div>`…) share its wrapper up to
  // the close: a wrapper per block would end the container early and spill its content out.
  const open: string[] = [];
  let group: MarkdownBlock | null = null;
  for (const token of tokens) {
    const start = line;
    line += countLines(token.raw);
    if (token.type === "space" || token.type === "footnoteDefinition") continue;
    if (token.type === "list" && !open.length) markListItems(token as Tokens.List, 0);
    const list = Object.assign([token], { links: tokens.links }) as TokensList;
    let body = parser.parser(list);
    if (token.type === "table") {
      body = body.replace(/^<table>/, '<table data-markdown-table="">');
    }
    if (token.type === "heading") {
      const id = headingAnchor(slugs, token);
      body = body.replace(/^<h(\d)>/, `<h$1 id="${ANCHOR_PREFIX}${id}">`);
    }
    group ??= { line: start, endLine: start, html: "" };
    group.endLine = start + countLines(token.raw.trimEnd()) + 1;
    group.html += body;
    if (token.type === "html") trackContainers(token.raw, open);
    if (open.length) continue;
    out.push(group);
    group = null;
  }
  if (group) out.push(group);
  const footnotes = renderFootnotes(parser, tokens);
  if (footnotes) out.push({ line: countLines(text), endLine: countLines(text) + 1, html: footnotes });
  return out;
}

const SANITIZE = {
  USE_PROFILES: { html: true },
  ADD_ATTR: [
    "data-src",
    "data-poster",
    "playsinline",
    "data-line",
    "data-end-line",
    "data-markdown-table",
    "data-front-matter",
    "data-math",
    "data-mdx-callout",
    "data-mdx-callout-title",
    "data-mdx-cards",
    "data-mdx-card",
    "data-mdx-card-title",
    "data-mdx-steps",
    "data-mdx-step",
    "data-mdx-step-title",
    "data-mdx-tabs",
    "data-mdx-tab",
    "data-mdx-tab-title",
    "data-mdx-accordions",
    "data-mdx-frame",
    "data-mdx-badge",
    "data-mdx-update",
    "data-mdx-update-head",
    "data-mdx-param",
    "data-mdx-param-head",
  ],
  // The preview shares the IDE's document: a `<style>` in a file would restyle the whole IDE.
  // `srcset` and `<source>` would pick an image past the one the preview loads.
  FORBID_TAGS: ["style", "form", "source"],
  FORBID_ATTR: ["style", "srcset", "data-md-nowrap", "data-md-breakable"],
};

const wrap = (line: number, endLine: number, html: string) =>
  `<div data-line="${line}" data-end-line="${endLine}">${html}</div>`;

const TABLE_NOWRAP_MAX_WIDTH = 20;
const TABLE_BREAKABLE_MIN_RUN = 25;
// CJK, Kana, and Hangul glyphs already allow line breaks between characters under UAX #14.
const WIDE_BREAKABLE_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * Classifies an inline `<code>` or `<a>` span inside a Markdown table cell:
 * - `"nowrap"`: short single token (≤ 20 display columns, no spaces) kept intact on one line.
 * - `"breakable"`: has an unbreakable run ≥ 25 chars (long path, URL, hash, identifier) allowed to wrap.
 * - `null`: default `overflow-wrap: break-word` at spaces/hyphens while preserving word min-content.
 */
export function classifyTableToken(text: string): "nowrap" | "breakable" | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/\s/.test(trimmed)) {
    let width = 0;
    for (const ch of trimmed) {
      width += WIDE_BREAKABLE_RE.test(ch) ? 2 : 1;
      if (width > TABLE_NOWRAP_MAX_WIDTH) break;
    }
    if (width <= TABLE_NOWRAP_MAX_WIDTH) return "nowrap";
  }
  let run = 0;
  for (const ch of trimmed) {
    if (ch === "-" || /\s/.test(ch) || WIDE_BREAKABLE_RE.test(ch)) {
      run = 0;
      continue;
    }
    if (++run >= TABLE_BREAKABLE_MIN_RUN) return "breakable";
  }
  return null;
}

function textOutsideCode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE || (node as Element).tagName === "CODE") return "";
  let text = "";
  for (const child of node.childNodes) text += textOutsideCode(child);
  return text;
}

function annotateTableTokens(root: HTMLElement): void {
  if (root.getElementsByTagName("table").length === 0) return;
  for (const el of root.querySelectorAll<HTMLElement>("th code, td code, th a, td a")) {
    if (el.tagName === "CODE" && el.closest("pre")) continue;
    if (el.tagName === "A" && el.querySelector("code")) {
      if (classifyTableToken(textOutsideCode(el)) === "breakable") el.setAttribute("data-md-breakable", "");
      continue;
    }
    const kind = classifyTableToken(el.textContent ?? "");
    if (kind === "nowrap") el.setAttribute("data-md-nowrap", "");
    else if (kind === "breakable") el.setAttribute("data-md-breakable", "");
  }
}

/** DOMPurify's string result (`body.innerHTML`), then drop the parser document. */
function sanitizeHtml(
  dirty: string,
  config: NonNullable<Parameters<ReturnType<typeof DOMPurify>["sanitize"]>[1]>,
): string {
  const root = purify().sanitize(dirty, { ...config, RETURN_DOM: true });
  if (root instanceof HTMLElement) annotateTableTokens(root);
  return takeDetachedHtml(root instanceof HTMLElement ? root : null);
}

const sanitizeWhole = (all: readonly MarkdownBlock[]) =>
  sanitizeHtml(all.map((b) => wrap(b.line, b.endLine, b.html)).join(""), SANITIZE);

/**
 * HTML another renderer made (docutils), sanitized like the Markdown preview's, MathML kept:
 * nothing loads from other hosts, images keep their source in `data-src`, and ids and names get
 * {@link ANCHOR_PREFIX} (the preview shares the IDE's document).
 */
export const sanitizePreviewHtml = (html: string) =>
  sanitizeHtml(html, { ...SANITIZE, USE_PROFILES: { html: true, mathMl: true }, SANITIZE_NAMED_PROPS: true });

/** The top-level tokens of `text` after its front matter, with their 0-based source lines. */
export function* markdownTokens(text: string): Generator<{ token: Token; line: number }> {
  const front = frontMatter(text);
  const body = front ? text.split("\n").slice(front.lines).join("\n") : text;
  let line = front?.lines ?? 0;
  for (const token of parserFor(body).lexer(body)) {
    yield { token, line };
    line += countLines(token.raw);
  }
}

/**
 * 0-based source line of the heading the preview gives the anchor `anchor` (with or without
 * {@link ANCHOR_PREFIX}), or null when no heading has it. Lets a link to another file open at
 * that heading.
 */
export function headingLine(text: string, anchor: string): number | null {
  return findHeadingLine(text, slugify(anchor));
}

/** A heading slug can itself start with the prefix used for preview element ids. */
export function findHeadingLine(text: string, slug: string, plain?: (heading: string) => string): number | null {
  if (!slug) return null;
  const unprefixed = slug.startsWith(ANCHOR_PREFIX) ? slug.slice(ANCHOR_PREFIX.length) : null;
  const slugs = new Map<string, number>();
  let preview: number | null = null;
  let similar: number | null = null;
  for (const { token, line } of markdownTokens(text)) {
    if (token.type !== "heading") continue;
    const id = headingAnchor(slugs, token);
    if (id === slug) return line;
    if (unprefixed && id === unprefixed) preview = line;
    if (plain && plain((token as Tokens.Heading).text) === (unprefixed || slug)) similar ??= line;
  }
  return preview ?? similar;
}

export interface MarkdownRenderOptions {
  /** Render each single newline inside a paragraph as a `<br>`. */
  breaks?: boolean;
}

export function renderMarkdown(text: string, options?: MarkdownRenderOptions): string {
  return sanitizeWhole(parseMarkdownBlocks(text, markdownFenceMarker, !!options?.breaks));
}

/**
 * `renderMarkdown` for a preview that re-renders as the file is edited: blocks sanitized for an
 * earlier render are reused, so an edit sanitizes only the blocks it changed. Same output.
 */
export function createMarkdownRenderer(options?: MarkdownRenderOptions): (text: string) => string {
  const render = createMarkdownMarkupRenderer(options);
  return (text) => markdownMarkupHtml(render(text));
}

export function markdownMarkupHtml(markup: MarkdownMarkup): string {
  return typeof markup === "string" ? markup : markup.map((b) => wrap(b.line, b.endLine, b.html)).join("");
}

export interface MarkdownMarkupRenderer {
  (source: string | readonly MarkdownBlock[]): MarkdownMarkup;
  renderAsync(source: readonly MarkdownBlock[], signal: AbortSignal): Promise<MarkdownMarkup>;
}

const SANITIZE_BATCH_BYTES = 48 * 1024;
const SANITIZE_BATCH_BLOCKS = 128;

function checkRenderAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Markdown preview rendering was cancelled.", "AbortError");
}

export function createMarkdownMarkupRenderer(options?: MarkdownRenderOptions): MarkdownMarkupRenderer {
  const breaks = !!options?.breaks;
  // Sanitized wrapper contents by unsanitized block HTML; `null` for a block that leaks.
  let cache = new Map<string, string | null>();
  let generation = 0;
  const prepare = (all: readonly MarkdownBlock[]) => {
    const next = new Map(cache);
    const misses = [...new Set(all.map((b) => b.html).filter((html) => !next.has(html)))];
    for (const html of misses) if (PARSER_STATE.test(html)) next.set(html, null);
    return { next, misses };
  };
  const finish = (
    all: readonly MarkdownBlock[],
    next: Map<string, string | null>,
    job: number,
    signal?: AbortSignal,
  ): MarkdownMarkup => {
    checkRenderAbort(signal);
    const kept = new Map<string, string | null>();
    for (const b of all) {
      const clean = next.get(b.html);
      if (clean !== undefined) kept.set(b.html, clean);
    }
    const parts = all.map((b) => kept.get(b.html));
    const markup = parts.some((part) => typeof part !== "string")
      ? sanitizeWhole(all)
      : all.map((b, i) => ({ ...b, html: parts[i]! }));
    checkRenderAbort(signal);
    if (job === generation) cache = kept;
    return markup;
  };
  const render = (source: string | readonly MarkdownBlock[]): MarkdownMarkup => {
    const job = ++generation;
    const all = typeof source === "string" ? parseMarkdownBlocks(source, markdownFenceMarker, breaks) : source;
    const { next, misses } = prepare(all);
    if (misses.length && !all.some((b) => next.get(b.html) === null)) sanitizeApart(misses, next);
    return finish(all, next, job);
  };
  const renderAsync = async (all: readonly MarkdownBlock[], signal: AbortSignal): Promise<MarkdownMarkup> => {
    checkRenderAbort(signal);
    const job = ++generation;
    const { next, misses } = prepare(all);
    if (!all.some((b) => next.get(b.html) === null)) {
      let index = 0;
      while (index < misses.length) {
        checkRenderAbort(signal);
        const batch: string[] = [];
        let bytes = 0;
        while (index < misses.length && batch.length < SANITIZE_BATCH_BLOCKS) {
          const html = misses[index]!;
          // Budget UTF-16 storage; never cut an HTML block in the middle.
          const size = html.length * 2;
          if (batch.length && bytes + size > SANITIZE_BATCH_BYTES) break;
          batch.push(html);
          bytes += size;
          index++;
        }
        sanitizeApart(batch, next);
        if (batch.some((html) => typeof next.get(html) !== "string")) break;
        if (index < misses.length) {
          // oxlint-disable-next-line no-await-in-loop -- each batch yields before continuing the same render
          await yieldPreviewWork(signal);
        }
      }
    }
    checkRenderAbort(signal);
    if (all.some((b) => typeof next.get(b.html) !== "string")) {
      // Broken isolation must retain the existing whole-document HTML parser semantics.
      await yieldPreviewWork(signal);
    }
    return finish(all, next, job, signal);
  };
  return Object.assign(render, { renderAsync });
}

const WRAPPER_OPEN = '<div data-line="0" data-end-line="1">';
// Tags that change how the parser reads the blocks after them without moving the markers.
const PARSER_STATE = /<(?:form|frameset)(?=[\s/>]|$)/i;

/**
 * Sanitizes `blocks` in one pass, a marker after each, and records what each one sanitizes to
 * in `cache`. That equals its part of the whole document only if the HTML parser reads it the
 * same way on its own: an unclosed `<b>`, `<textarea>`, `<table>` or `<!--` carries into the
 * blocks after it, which moves or swallows the marker. The first block that does is recorded
 * as `null`; the blocks after it are not recorded.
 */
function sanitizeApart(blocks: readonly string[], cache: Map<string, string | null>) {
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("");
  const marker = `<p data-marker="${nonce}">.</p>`;
  const isMarker = (node: Node | undefined) =>
    node instanceof Element &&
    node.tagName === "P" &&
    node.attributes.length === 1 &&
    node.getAttribute("data-marker") === nonce &&
    node.childNodes.length === 1 &&
    node.firstChild!.nodeType === Node.TEXT_NODE &&
    node.textContent === ".";
  // Blocks the parser read on their own: each a top-level wrapper with its marker right after it.
  let apart = 0;
  const checkParse = (node: Node) => {
    if (node.nodeName !== "BODY") return;
    const nodes = node.childNodes;
    while (apart < blocks.length && nodes[2 * apart]?.nodeName === "DIV" && isMarker(nodes[2 * apart + 1])) apart++;
    if (apart === blocks.length && nodes.length !== 2 * blocks.length) apart--;
  };
  const p = purify();
  p.addHook("beforeSanitizeElements", checkParse);
  let html: string;
  try {
    html = sanitizeHtml(blocks.map((b) => wrap(0, 1, b) + marker).join(""), SANITIZE);
  } finally {
    p.removeHook("beforeSanitizeElements", checkParse);
  }
  const parts = html.split(marker);
  for (let i = 0; i < apart; i++) {
    const part = parts[i]!;
    if (!part.startsWith(WRAPPER_OPEN) || !part.endsWith("</div>")) {
      cache.set(blocks[i]!, null);
      return;
    }
    cache.set(blocks[i]!, part.slice(WRAPPER_OPEN.length, -"</div>".length));
  }
  if (apart < blocks.length) cache.set(blocks[apart]!, null);
}

export function sanitizeMarkdownBlock(
  blocks: readonly MarkdownBlock[],
  line: number,
  endLine: number,
  prefix: string,
): MarkdownBlock | null {
  const block = blocks[0];
  if (blocks.length !== 1 || block?.line !== 0 || block.endLine !== endLine - line || !block.html.startsWith(prefix))
    return null;
  const sanitized = new Map<string, string | null>();
  sanitizeApart([block.html], sanitized);
  const html = sanitized.get(block.html);
  return html?.startsWith(prefix) ? { line, endLine, html } : null;
}

export type LinkTarget =
  | { kind: "external"; url: string }
  | { kind: "anchor"; id: string }
  | { kind: "file"; path: string; anchor?: string; line?: number };

/** Directory of `file` (forward slashes). */
const dirOf = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));

/** Joins `rel` onto `dir`, resolving `.` / `..`. Absolute `rel` (`/…` or `C:/…`) is kept. */
export function joinPath(dir: string, rel: string): string {
  const parts = (rel.startsWith("/") || /^[A-Za-z]:\//.test(rel) ? rel : `${dir}/${rel}`).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") {
      if (out.length > 1) out.pop();
    } else if (p !== "." && (p !== "" || out.length === 0)) out.push(p);
  }
  return out.join("/") || "/";
}

/** `decodeURIComponent`, or `s` as written when it isn't valid percent-encoding (docutils and raw HTML keep `50%off.png`). */
export function decodeLenient(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Normalizes an http(s) or protocol-relative image URL for opt-in remote loading, or null otherwise. */
export function remoteImageUrl(source: string): { url: string; host: string } | null {
  const src = source.trim();
  if (!src || [...src].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null;
  if (!/^https?:\/\//i.test(src) && !src.startsWith("//")) return null;
  const candidate = src.startsWith("//") ? `https:${src}` : src;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) return null;
    return { url: parsed.href, host: parsed.host };
  } catch {
    return null;
  }
}

/** Where a link in the Markdown file `file` points. */
export function resolveLink(file: string, href: string): LinkTarget | null {
  const h = href.trim();
  if (!h) return null;
  if (/^(https?|mailto):/i.test(h)) return { kind: "external", url: h };
  if (h.startsWith("#")) return { kind: "anchor", id: decodeLenient(h.slice(1)) };
  // A draft has no filesystem location against which to resolve links or load media.
  if (!file) return null;
  let rest = h;
  if (/^file:\/\//i.test(rest)) rest = rest.replace(/^file:\/\//i, "");
  else if (/^[a-z][a-z0-9+.-]*:/i.test(rest)) return null;
  const hash = rest.indexOf("#");
  const fragment = hash >= 0 ? decodeLenient(rest.slice(hash + 1)) : undefined;
  const pathPart = decodeLenient((hash >= 0 ? rest.slice(0, hash) : rest).replace(/\?.*$/, ""));
  const path = pathPart ? joinPath(dirOf(file), pathPart) : file;
  if (pathPart && opensOtherShare(path, pathPart, file)) return null;
  const lineMatch = fragment ? /^L(\d+)/.exec(fragment) : null;
  if (lineMatch) return { kind: "file", path, line: Math.max(0, Number(lineMatch[1]) - 1) };
  return { kind: "file", path, ...(fragment ? { anchor: fragment } : {}) };
}

/**
 * Preview scroll offset that shows source line `line` at the top: interpolates
 * between the blocks around it (`blocks` sorted by line, with their offsets).
 */
export function previewOffsetForLine(
  blocks: ReadonlyArray<{
    line: number;
    top: number;
    endLine?: number;
    bottom?: number;
    offsetForLine?: (line: number) => number | undefined;
  }>,
  line: number,
  end: number,
  sourceOffsets?: readonly number[],
): number {
  if (!blocks.length) return 0;
  let lo = 0,
    hi = blocks.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (blocks[mid]!.line <= line) lo = mid + 1;
    else hi = mid;
  }
  const a = blocks[Math.max(0, lo - 1)]!;
  if (line <= a.line) return a.top;
  const b = blocks[lo];
  const endLine = a.endLine ?? b?.line ?? a.line + 1;
  const bottom = a.bottom ?? b?.top ?? end;
  if (line < endLine) {
    const precise = a.offsetForLine?.(line);
    if (precise !== undefined) return precise;
    let progress = (line - a.line) / Math.max(1, endLine - a.line);
    if (sourceOffsets && endLine < sourceOffsets.length) {
      const row = Math.floor(line);
      const start = sourceOffsets[a.line]!;
      const length = sourceOffsets[endLine]! - start;
      const offset = sourceOffsets[row]! + (line - row) * (sourceOffsets[row + 1]! - sourceOffsets[row]!);
      if (length > 0) progress = (offset - start) / length;
    }
    return a.top + progress * (bottom - a.top);
  }
  if (!b || b.line <= endLine) return bottom;
  return bottom + ((line - endLine) / (b.line - endLine)) * (b.top - bottom);
}

/** Index of the block at the top of a preview scrolled to `offset`: the first one if none is above it. */
function blockIndexAt(blocks: ReadonlyArray<{ top: number }>, offset: number): number {
  // Read only the offsets needed for the lookup. Reading every block's layout on each
  // scroll frame stutters on dense previews, and cached offsets would miss later reflows.
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (blocks[mid]!.top <= offset + 1) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

/** Source line of the block at the top of a preview scrolled to `offset`: the first one if none is above it. */
export function previewLineAtOffset(
  blocks: ReadonlyArray<{ line: number; top: number; lineAtOffset?: (offset: number) => number | undefined }>,
  offset: number,
): number {
  const block = blocks[blockIndexAt(blocks, offset)];
  return block?.lineAtOffset?.(offset) ?? block?.line ?? 0;
}

/** Source line at `offset` of the preview, with the progress through it: the inverse of `previewOffsetForLine`. */
export function previewPositionAtOffset(
  blocks: Parameters<typeof previewOffsetForLine>[0],
  offset: number,
  end: number,
  sourceOffsets?: readonly number[],
): number {
  const index = blockIndexAt(blocks, offset);
  const block = blocks[index];
  if (!block || offset <= 0) return 0;
  // Search inside the block at the offset: looking up a line measures the block it is in.
  let lo = block.line;
  let hi = blocks[index + 1]?.line ?? block.endLine ?? block.line + 1;
  while (hi - lo > 0.001) {
    const mid = (lo + hi) / 2;
    if (previewOffsetForLine(blocks, mid, end, sourceOffsets) <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}
