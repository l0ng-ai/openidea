/** Markdown → sanitized HTML (marked + DOMPurify); loaded on demand by `markdown.ts`. */
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { takeDetachedHtml } from "@/platform/detachedDocument";
import { externalDocsMappings } from "@/platform/externalDocsSettings";
import { useI18n } from "@/platform/i18n";
import { ALLOWED_URI } from "./allowedUri";
import { mathExtension } from "./markdownMath";
import { isPythonLanguage, preprocessPythonDocstring, pythonDocstringExtension } from "./pythonDocstring";
import { renderMath } from "./renderMarkdownMath";

// Servers escape literal brackets and parens into hover prose (`\[`, `\(`), see `isPaddedMath`.
const marked = new Marked({ gfm: true, breaks: false }).use(mathExtension({ strictBrackets: true }));
const pythonMarked = new Marked({ gfm: true, breaks: false })
  .use(mathExtension({ strictBrackets: true }))
  .use(pythonDocstringExtension());

const HTML_CACHE_LIMIT = 128;
// The render is pure in (markdown, passive, language) given the locale/catalogs and external-doc mappings the
// Python renderer reads, so hover/signature/completion repeats reuse the HTML; bounded to cap memory.
const htmlCache = new Map<string, string>();

// Both inputs are store snapshots, compared by identity: when either changes the cached HTML is dropped.
let cacheI18n: unknown;
let cacheMappings: unknown;

function syncCacheContext() {
  const i18n = useI18n.getState();
  const mappings = externalDocsMappings();
  if (i18n === cacheI18n && mappings === cacheMappings) return;
  cacheI18n = i18n;
  cacheMappings = mappings;
  htmlCache.clear();
}

export function markdownToSafeHtml(markdown: string, passive = true, language: string | null = null): string {
  syncCacheContext();
  const key = `${passive ? "1" : "0"}\u0000${language === null ? "" : `#${language}`}\u0000${markdown}`;
  const cached = htmlCache.get(key);
  if (cached !== undefined) {
    // Map keeps insertion order: deleting and re-inserting refreshes recency for eviction.
    htmlCache.delete(key);
    htmlCache.set(key, cached);
    return cached;
  }
  const html = (
    isPythonLanguage(language)
      ? pythonMarked.parse(preprocessPythonDocstring(markdown), { async: false })
      : marked.parse(markdown, { async: false })
  ) as string;
  // Comments and docs come from anyone; a `<style>` here would restyle the whole IDE.
  const root = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    ADD_ATTR: ["data-math"],
    FORBID_TAGS: passive
      ? ["style", "form", "img", "picture", "audio", "video", "source", "track", "iframe", "object", "embed", "link"]
      : ["style", "form"],
    FORBID_ATTR: passive ? ["style", "src", "srcset", "poster", "background"] : ["style"],
    RETURN_DOM: true,
  });
  let result = "";
  if (root instanceof HTMLElement) {
    renderMath(root);
    result = takeDetachedHtml(root);
  }
  htmlCache.set(key, result);
  if (htmlCache.size > HTML_CACHE_LIMIT) {
    const oldest = htmlCache.keys().next().value;
    if (oldest !== undefined) htmlCache.delete(oldest);
  }
  return result;
}

/** Sanitizes documentation HTML from a plugin (`rendered-doc`): the same passive policy as Markdown output. */
export function sanitizeDocHtml(html: string): string {
  const root = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    FORBID_TAGS: [
      "style",
      "form",
      "img",
      "picture",
      "audio",
      "video",
      "source",
      "track",
      "iframe",
      "object",
      "embed",
      "link",
    ],
    FORBID_ATTR: ["style", "src", "srcset", "poster", "background"],
    RETURN_DOM: true,
  });
  if (!(root instanceof HTMLElement)) return "";
  return takeDetachedHtml(root);
}
