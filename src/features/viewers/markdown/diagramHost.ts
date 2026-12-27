/**
 * Mermaid drawings carry their own `<style>`. When WebKit adds or removes a
 * stylesheet in a document, it restyles every element in that document. That
 * takes about a second in a large Markdown preview. A drawing kept in a shadow
 * root restyles only its own tree.
 */

const HOST_CLASS = "mermaid-drawing";

/** Find and selection-match highlights in labels: the page's `::highlight` rules don't reach into a shadow root. */
const HIGHLIGHT_CSS =
  "::highlight(markdown-selection-match){background-color:var(--bg-identifier-under-caret,color-mix(in srgb,var(--fg) 9%,transparent))}" +
  "::highlight(markdown-find),::highlight(markdown-preview-find){background-color:var(--bg-search-match,color-mix(in srgb,var(--warning) 30%,transparent));color:var(--fg-search-match,inherit)}" +
  "::highlight(markdown-find-current),::highlight(markdown-preview-find-current){background-color:var(--bg-search-match-current,color-mix(in srgb,var(--warning) 48%,transparent));color:var(--fg-search-match,inherit)}";

/**
 * A drawing in the page flow: its natural width (`--diagram-units`, set by `./mermaid`) at the
 * host's `--diagram-unit` per pixel, never wider than the page (`INLINE_DRAWING_MAX_WIDTH`).
 * Not `calc(min(…) * n)`: WebKit applies the page zoom to that twice.
 */
export const INLINE_DRAWING_CSS =
  "svg[data-natural-width]{display:block;margin:0 var(--mermaid-margin-right,auto) 0 var(--mermaid-margin-left,auto);width:calc(var(--diagram-units) * var(--diagram-unit,1px) * var(--markdown-zoom-scale,1));height:auto}" +
  HIGHLIGHT_CSS;

/** Set inline, over the `max-width` Mermaid writes there. */
export const INLINE_DRAWING_MAX_WIDTH = "calc(100% * var(--markdown-zoom-scale, 1))";

/** A drawing with its size set in attributes (the full-screen view). */
export const SIZED_DRAWING_CSS = "svg{display:block}";

/** Wraps `drawing` in an element whose shadow root holds it. */
export function hostDrawing(drawing: Node, css: string = INLINE_DRAWING_CSS): HTMLElement {
  const host = document.createElement("div");
  host.className = HOST_CLASS;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = css;
  root.append(style, drawing);
  return host;
}

/** The drawing hosted under `container`, if any. */
export function hostedSvg(container: ParentNode): SVGSVGElement | null {
  const host = container.querySelector(`.${HOST_CLASS}`);
  return host?.shadowRoot?.querySelector("svg") ?? null;
}
