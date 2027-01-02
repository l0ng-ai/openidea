/**
 * Markdown (hover, documentation, signature docs) → sanitized DOM. Fenced
 * code blocks are highlighted with the matching Lezer grammar (falling back
 * to the editor's language), using `tok-*` classes styled in `theme.ts`.
 *
 * The Markdown parser (marked + DOMPurify, ~40 KB gzip) loads on first use and
 * is prefetched when the app goes idle; until then markup shows as plain text.
 */
import { openCodeLocation } from "@/editor/api";
import { useMemo, useSyncExternalStore } from "react";
import { LanguageDescription, type Language } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { classHighlighter, highlightTree, tagHighlighter, tags, type Tag } from "@lezer/highlight";
import type { Markup } from "@/bindings";
import { ownModes } from "@/editor/core/cm/languages";
import { openExternalUrl } from "@/platform/openUrl";
import { onOtherShare } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { selectableText } from "@/ui/selectableText";

type Parser = typeof import("./markdownParser");

let parser: Parser | null = null;
let loading: Promise<Parser> | null = null;
const readyListeners = new Set<() => void>();

export function loadMarkdown(): Promise<Parser> {
  return (loading ??= import("./markdownParser").then((m) => {
    parser = m;
    readyListeners.forEach((l) => l());
    return m;
  }));
}

/** Loads the parser once the app is idle, so the first hover does not wait for it. */
export function prefetchMarkdown() {
  const load = () => {
    if (document.hidden) {
      document.addEventListener(
        "visibilitychange",
        () => {
          if (!document.hidden) prefetchMarkdown();
        },
        { once: true },
      );
      return;
    }
    void loadMarkdown().catch(() => {});
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(load, { timeout: 5000 });
  else setTimeout(load, 2000);
}

function subscribeReady(cb: () => void) {
  readyListeners.add(cb);
  if (!parser) void loadMarkdown().catch(() => {});
  return () => void readyListeners.delete(cb);
}

/** `markupToHtml` for React views: re-renders with the Markdown once the parser has loaded. */
export function useMarkupHtml(m: Markup, passive = true): string {
  const ready = useSyncExternalStore(subscribeReady, () => parser !== null);
  const { kind, value } = m;
  return useMemo(
    () => (ready ? markupToHtml({ kind, value }, passive) : plainHtml(value)),
    [ready, kind, value, passive],
  );
}

function plainHtml(value: string): string {
  return `<p class="cm-lsp-plain">${escapeHtml(value)}</p>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Sanitized HTML; plain text while the Markdown parser is still loading. */
export function markupToHtml(m: Markup, passive = true, language: string | null = null): string {
  if (m.kind === "markdown" && parser) return parser.markdownToSafeHtml(m.value, passive, language);
  if (m.kind === "markdown") void loadMarkdown().catch(() => {});
  return plainHtml(m.value);
}

export function isEmptyMarkup(m: Markup | null | undefined): boolean {
  return !m || !m.value.trim();
}

/**
 * The declaration line(s) of hover documentation, for the brief ⌘-hover info: the first fenced code block, else the first paragraph.
 */
export function declarationSummary(
  m: Markup,
  maxLines = 6,
): { code: string; language: string | null } | { text: string } | null {
  if (m.kind === "markdown") {
    const fence = /^\s*(```|~~~)[ \t]*([\w+#.-]*)[^\n]*\n([\s\S]*?)\n\s*\1/m.exec(m.value);
    if (fence && fence[3]!.trim()) {
      const lines = fence[3]!.replace(/\s+$/, "").split("\n");
      const code = lines.slice(0, maxLines).join("\n") + (lines.length > maxLines ? "\n…" : "");
      return { code, language: fence[2] || null };
    }
  }
  const para = m.value
    .trim()
    .split(/\n\s*\n/)[0]
    ?.trim();
  if (!para) return null;
  return { text: para.length > 200 ? `${para.slice(0, 199)}…` : para };
}

const langCache = new Map<string, LanguageDescription | null>();

/** By name or alias; the editor's own modes add what `@codemirror/language-data` has no grammar for. */
function findLanguage(name: string): LanguageDescription | null {
  const key = name.toLowerCase();
  if (!langCache.has(key)) {
    const known = LanguageDescription.matchLanguageName(languages, key, true);
    // A loose match in the first list wins only when the second has no such name.
    const own = ownModes.find((l) => l.name.toLowerCase() === key || l.alias.includes(key));
    const found = own && !isNamed(known, key) ? own : known;
    // As in the editor, a mode of our own replaces the stock one of the same name.
    langCache.set(key, ownModes.find((l) => l.name === found?.name) ?? found);
  }
  return langCache.get(key) ?? null;
}

const isNamed = (l: LanguageDescription | null, key: string) =>
  !!l && (l.name.toLowerCase() === key || l.alias.includes(key));

export function languageForPath(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    (LanguageDescription.matchFilename(languages, name) ?? LanguageDescription.matchFilename(ownModes, name))?.name ??
    null
  );
}

export interface CodeToken {
  from: number;
  to: number;
  /** Lezer `classHighlighter` classes (`tok-string` …). */
  cls: string;
}

/** Highlighted ranges of `text`; empty when the language is unknown or its grammar fails to load. */
export async function highlightTokens(text: string, language: string | null): Promise<CodeToken[]> {
  return (await codeHighlighter(text, language))?.(0, text.length) ?? [];
}

/** `classHighlighter` has no class for markup tags; the editor colours them apart from types. */
const tagNames = tagHighlighter([{ tag: [tags.tagName, tags.angleBracket], class: "tok-tagName" }]);

/** The `CodeToken` classes of a syntax tag. */
export const tagClasses = (tag: Tag) =>
  [classHighlighter, tagNames].flatMap((highlighter) => highlighter.style([tag]) ?? []).join(" ");

/**
 * Parses `text` once; the result gives the highlighted ranges (positions in
 * `text`) between `from` and `to`, so a line is coloured with the whole file
 * as context. Null when the language is unknown or its grammar fails to load.
 */
export async function codeHighlighter(
  text: string,
  language: string | null,
  isCurrent: () => boolean = () => true,
): Promise<((from: number, to: number) => CodeToken[]) | null> {
  const desc = language ? findLanguage(language) : null;
  if (!desc || !isCurrent()) return null;
  try {
    const support = desc.support ?? (await desc.load());
    if (!isCurrent()) return null;
    const tree = await parseSliced(support.language.parser, text, isCurrent);
    if (!tree || !isCurrent()) return null;
    return (from, to) => {
      if (!isCurrent()) return [];
      const out: CodeToken[] = [];
      highlightTree(
        tree,
        [classHighlighter, tagNames],
        (a, b, cls) => {
          const s = Math.max(a, from);
          const e = Math.min(b, to);
          if (e > s) out.push({ from: s, to: e, cls });
        },
        from,
        to,
      );
      return out;
    };
  } catch {
    return null;
  }
}

/** Parse and detached-DOM budgets yield to input and rendering between slices. */
const HIGHLIGHT_SLICE_MS = 8;
const highlightRequests = new WeakMap<HTMLElement, object>();
const nextHighlightTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function parseSliced(
  parser: Language["parser"],
  text: string,
  isCurrent: () => boolean,
): Promise<ReturnType<Language["parser"]["parse"]> | null> {
  const parse = parser.startParse(text);
  for (;;) {
    if (!isCurrent()) return null;
    const start = performance.now();
    while (performance.now() - start < HIGHLIGHT_SLICE_MS) {
      const tree = parse.advance();
      if (tree) return tree;
    }
    // oxlint-disable-next-line no-await-in-loop -- resume the same parse after yielding to input
    await nextHighlightTask();
  }
}

/** Replaces `el`'s text with highlighted spans (no-op when the language is unknown). */
export async function highlightInto(el: HTMLElement, text: string, language: string | null): Promise<void> {
  await highlightIntoCurrent(el, text, language, () => true);
}

/** Builds off-DOM, then publishes only if this is still the element's current request. */
export async function highlightIntoCurrent(
  el: HTMLElement,
  text: string,
  language: string | null,
  isCurrent: () => boolean,
): Promise<boolean> {
  const request = {};
  highlightRequests.set(el, request);
  const current = () => highlightRequests.get(el) === request && isCurrent();
  const highlight = await codeHighlighter(text, language, current);
  if (!highlight || !current()) return false;
  // Walk the syntax tree once; restarting it for each text slice rescans preceding siblings.
  const tokens = highlight(0, text.length);
  if (!current()) return false;
  if (!tokens.length) return true;
  const doc = el.ownerDocument;
  const frag = doc.createDocumentFragment();
  let pos = 0;
  let sliceStart = performance.now();
  for (const token of tokens) {
    if (token.from > pos) frag.appendChild(doc.createTextNode(text.slice(pos, token.from)));
    const span = doc.createElement("span");
    span.className = token.cls;
    span.textContent = text.slice(token.from, token.to);
    frag.appendChild(span);
    pos = token.to;
    if (performance.now() - sliceStart >= HIGHLIGHT_SLICE_MS) {
      // oxlint-disable-next-line no-await-in-loop -- keep one detached fragment across slices
      await nextHighlightTask();
      if (!current()) return false;
      sliceStart = performance.now();
    }
  }
  if (!current()) return false;
  if (pos < text.length) frag.appendChild(doc.createTextNode(text.slice(pos)));
  el.replaceChildren(frag);
  return true;
}

type PrepareSignature = (code: HTMLElement, language: string | null) => void;

function highlightBlocks(root: HTMLElement, fallback: string | null, prepareSignature?: PrepareSignature) {
  root.querySelectorAll<HTMLElement>("pre > code").forEach((code) => {
    const cls = [...code.classList].find((c) => c.startsWith("language-"));
    const lang = cls ? cls.slice("language-".length) : fallback;
    if (code.parentElement === root.firstElementChild) prepareSignature?.(code, lang);
    const text = (code.textContent ?? "").replace(/\n+$/, "");
    code.textContent = text;
    void highlightInto(code, text, lang).then(() => wrapPlainNames(code));
  });
}

/**
 * Puts the names a grammar left as plain text in spans (`.tok-name`), as the ones it
 * recognised are, so a signature's names can be followed (`linkSignatureTypes` in docs.ts):
 * signatures aren't always code a grammar parses (`(method) Cart.add(product: Product)`).
 */
function wrapPlainNames(code: HTMLElement) {
  for (const node of [...code.childNodes]) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const parts = (node.textContent ?? "").split(/([\p{L}_$][\p{L}\p{N}_$]*)/u);
    if (parts.length < 2) continue;
    node.replaceWith(
      ...parts.map((p, i) =>
        i % 2 ? Object.assign(document.createElement("span"), { className: "tok-name", textContent: p }) : p,
      ),
    );
  }
}

/** A documentation link to a source position (`file://…#L12,5`, `jdt://…#L42`); null for web links. */
export function sourceLink(href: string): { path: string; line: number; col: number } | null {
  if (href.startsWith("file://")) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    // The slash before a drive belongs to the URL. Decoded separators can also be backslashes.
    const decoded = decodeURIComponent(url.pathname);
    const path = /^\/[a-z]:[\\/]/i.test(decoded) ? decoded.slice(1).replaceAll("\\", "/") : decoded;
    // Documentation is text someone else wrote.
    if (onOtherShare(path, useProject.getState().project?.root ?? "")) return null;
    // typescript-language-server encodes the comma (`#L20%2C3`).
    const m = /^#?L?(\d+)(?:[,:](\d+))?/.exec(url.hash.slice(1).replace(/%2C/gi, ","));
    return {
      path,
      line: m ? Math.max(0, Number(m[1]) - 1) : 0,
      col: m?.[2] ? Math.max(0, Number(m[2]) - 1) : 0,
    };
  }
  if (isVirtualUri(href) && !/^https?:/i.test(href) && !/^mailto:/i.test(href)) {
    // Library class links (jdtls hover: `jdt://contents/…#L42`).
    const hash = href.indexOf("#");
    const m = hash >= 0 ? /^L?(\d+)/.exec(href.slice(hash + 1)) : null;
    return { path: hash >= 0 ? href.slice(0, hash) : href, line: m ? Math.max(0, Number(m[1]) - 1) : 0, col: 0 };
  }
  return null;
}

/** Opens a documentation link: source links in the editor, web links in the browser. */
export function openDocLink(href: string) {
  const target = sourceLink(href);
  if (target) {
    void openCodeLocation(target.path, { line: target.line, col: target.col });
  } else if (/^https?:\/\//i.test(href)) {
    void openExternalUrl(href, { allowHandlers: true }).catch(() => {});
  }
}

/** Handles a link click itself (true) or leaves it to `openDocLink` (false). */
export type DocLinkHandler = (href: string, e: MouseEvent) => boolean;

function linkClickHandler(onLink?: DocLinkHandler) {
  return (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (onLink?.(href, e)) return;
    openDocLink(href);
  };
}

/** Renders markup into a `.cm-lsp-markdown` element. */
export function renderMarkup(
  m: Markup,
  fallbackLanguage: string | null = null,
  onLink?: DocLinkHandler,
  prepareSignature?: PrepareSignature,
  passive = true,
): HTMLElement {
  const dom = document.createElement("div");
  dom.className = `cm-lsp-markdown ${selectableText}`;
  dom.innerHTML = markupToHtml(m, passive, fallbackLanguage);
  highlightBlocks(dom, fallbackLanguage, prepareSignature);
  if (m.kind === "markdown" && !parser) {
    void loadMarkdown()
      .then(() => {
        dom.innerHTML = markupToHtml(m, passive, fallbackLanguage);
        highlightBlocks(dom, fallbackLanguage, prepareSignature);
      })
      .catch(() => {});
  }
  dom.addEventListener("click", linkClickHandler(onLink));
  return dom;
}

/** Renders a code snippet (e.g. a signature or definition) as highlighted mono text. */
export function renderCode(text: string, language: string | null, className = "cm-lsp-code"): HTMLElement {
  const pre = document.createElement("pre");
  pre.className = `${className} ${selectableText}`;
  const code = document.createElement("code");
  code.textContent = text;
  pre.appendChild(code);
  void highlightInto(code, text, language);
  return pre;
}
