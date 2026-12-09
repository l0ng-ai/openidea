/**
 * Plugin Overview / What's New: Markdown → sanitized HTML (marked + DOMPurify).
 * Loaded lazily by `pluginMarkdown.tsx` so `marked` stays out of the Settings
 * window's static boot graph. Follows the same security policy as the built-in
 * Markdown preview: no script execution and no external resource loading.
 */
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { takeDetachedHtml } from "@/platform/detachedDocument";

const marked = new Marked({ gfm: true, breaks: true });

// Own instance so hooks never leak into other Markdown renderers.
let purifier: ReturnType<typeof DOMPurify> | null = null;

/** Only safe navigable link schemes are kept on `<a href>`. */
const ALLOWED_LINK_URI = /^(?:https?:|mailto:)/i;

/** Tags that could load external resources or alter surrounding IDE styles/forms. */
const FORBID_TAGS = [
  "style",
  "form",
  "img",
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "iframe",
  "object",
  "embed",
  "link",
  "base",
  "meta",
];

const FORBID_ATTR = ["style", "src", "srcset", "poster", "background", "ping", "action", "formaction"];

/** Whether the webview would read `value` as an address on another host. */
const namesHost = (value: string) =>
  /^(?:https?:|[\\/]{2})/i.test([...value].filter((c) => c.charCodeAt(0) > 32).join(""));

function purify(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  const p = DOMPurify(window);
  p.addHook("uponSanitizeAttribute", (node, data) => {
    if (data.attrName === "href" && node.tagName === "A") {
      if (!ALLOWED_LINK_URI.test(data.attrValue.trim())) data.keepAttr = false;
      return;
    }
    if (data.attrName === "alt" || data.attrName === "title") return;
    if (namesHost(data.attrValue)) data.keepAttr = false;
  });
  p.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
  purifier = p;
  return p;
}

export function renderPluginMarkdown(markdown: string): string {
  const html = marked.parse(markdown, { async: false }) as string;
  const root = purify().sanitize(html, {
    USE_PROFILES: { html: true },
    ALLOWED_URI_REGEXP: ALLOWED_LINK_URI,
    FORBID_TAGS,
    FORBID_ATTR,
    RETURN_DOM: true,
  });
  return takeDetachedHtml(root instanceof HTMLElement ? root : null);
}
