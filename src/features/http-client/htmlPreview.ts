import { releaseDetached } from "@/platform/detachedDocument";

/** Markup and what it holds itself: the preview loads nothing over the network and runs no scripts. */
const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

/**
 * The HTML response `html` for the `srcdoc` of a frame sandboxed without scripts. Links ask for a
 * new window, which the sandbox refuses, so a click doesn't replace the response.
 */
export function previewDocument(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  // The policy covers what a `<link>` loads, but not the connections it can ask for in advance.
  for (const link of doc.querySelectorAll("link")) link.remove();
  for (const el of doc.querySelectorAll("[target]")) el.removeAttribute("target");
  const policy = doc.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = PREVIEW_CSP;
  const base = doc.createElement("base");
  base.target = "_blank";
  doc.head.prepend(policy, base);
  // The doctype as sent: it decides between standards and quirks mode.
  const doctype = doc.doctype ? new XMLSerializer().serializeToString(doc.doctype) : "";
  const out = doctype + doc.documentElement.outerHTML;
  releaseDetached(doc.documentElement);
  return out;
}
