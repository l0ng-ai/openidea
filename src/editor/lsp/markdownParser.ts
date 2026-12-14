/** Markdown → sanitized HTML (marked + DOMPurify); loaded on demand by `markdown.ts`. */
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { takeDetachedHtml } from "@/platform/detachedDocument";
import { mathExtension } from "./markdownMath";
import { renderMath } from "./renderMarkdownMath";

/** DOMPurify's default link schemes plus `file:` and jdtls' `jdt:` (library classes). */
const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|file|jdt):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

// Servers escape literal brackets in hover signatures (`\[`), see `isPaddedBracketMath`.
const marked = new Marked({ gfm: true, breaks: false }).use(mathExtension({ strictBrackets: true }));

export function markdownToSafeHtml(markdown: string): string {
  const html = marked.parse(markdown, { async: false }) as string;
  // Comments and docs come from anyone; a `<style>` here would restyle the whole IDE.
  const root = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    ADD_ATTR: ["data-math"],
    FORBID_TAGS: ["style", "form"],
    FORBID_ATTR: ["style"],
    RETURN_DOM: true,
  });
  if (!(root instanceof HTMLElement)) return "";
  renderMath(root);
  return takeDetachedHtml(root);
}
