/**
 * Documents built by `DOMParser` / DOMPurify (`RETURN_DOM`) are not part of the page.
 * WebKit keeps one alive after a non-empty `querySelectorAll` until a child-list
 * change clears that result cache (WebKit bug 332532). Copy the markup out, then
 * drop the document. A node that belongs to the page is left as it is.
 */
export function releaseDetached(node: Node): void {
  const doc = node.ownerDocument;
  if (!doc || doc === document) return;
  if (node instanceof Element || node instanceof DocumentFragment) node.replaceChildren();
  const parent = node.parentNode;
  if (parent && parent !== doc) parent.replaceChildren();
  doc.documentElement?.replaceChildren();
}

/**
 * `node.innerHTML`, then {@link releaseDetached}.
 * DOMPurify returns `null` instead of a `<body>` when the input replaces it (a `<frameset>`);
 * its string API returns `""` for that input.
 */
export function takeDetachedHtml(node: HTMLElement | null): string {
  if (!node) return "";
  const html = node.innerHTML;
  releaseDetached(node);
  return html;
}
