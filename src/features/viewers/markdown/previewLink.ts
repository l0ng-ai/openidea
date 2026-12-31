/** The raw link under a composed click, before the browser resolves it against the app URL. */
export function clickedPreviewLink(event: Event, root: HTMLElement): { element: Element; href: string } | null {
  const path = event.composedPath();
  const end = path.indexOf(root);
  if (end < 0) return null;
  for (const node of path.slice(0, end)) {
    if (!(node instanceof Element) || node.localName !== "a") continue;
    const href =
      node.getAttribute("href") ??
      node.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
      node.getAttribute("xlink:href");
    if (href !== null) return { element: node, href };
  }
  return null;
}

/** Full-screen drawings live outside their Markdown host; let that host route their links. */
export const DIAGRAM_LINK_CLICK = "openidea:diagram-link-click";
