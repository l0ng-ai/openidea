/**
 * Mermaid drawings carry their own `<style>`. When WebKit adds or removes a
 * stylesheet in a document, it restyles every element in that document. That
 * takes about a second in a large Markdown preview. A drawing kept in a shadow
 * root restyles only its own tree.
 */

const HOST_CLASS = "mermaid-drawing";

/** A drawing in the page flow, sized by `./mermaid` through `--diagram-width`. */
export const INLINE_DRAWING_CSS =
  "svg[data-natural-width]{display:block;margin:0 var(--mermaid-margin-right,auto) 0 var(--mermaid-margin-left,auto);width:calc(min(var(--diagram-width),100%) * var(--markdown-zoom-scale,1));height:auto}";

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
