import { browserAdaptor } from "@mathjax/src/js/adaptors/browserAdaptor.js";
import { declaresMathMacros } from "@/editor/lsp/markdownMath";
import { createSvgRenderer } from "./mathSvgConversion";

let convert: ReturnType<typeof createSvgRenderer<HTMLElement, Text, Document>> | undefined;

export function renderMathSvg(root: HTMLElement) {
  const inputs = [...root.querySelectorAll<HTMLElement>("[data-math]")];
  const copies = inputs.some((el) => declaresMathMacros(el.textContent ?? "")) ? null : new Map<string, HTMLElement>();
  for (const element of inputs) {
    const mode = element.getAttribute("data-math");
    const source = element.textContent?.trim();
    if (!source || (mode !== "inline" && mode !== "display")) continue;
    try {
      const key = mode + ":" + source;
      const cached = copies?.get(key);
      if (cached) {
        element.replaceChildren(...Array.from(cached.childNodes, (node) => node.cloneNode(true)));
        element.setAttribute("data-math-svg", mode);
        element.removeAttribute("data-math");
        continue;
      }
      convert ??= createSvgRenderer(browserAdaptor());
      const output = convert(source, mode === "display");
      const svg = output.querySelector("svg");
      if (!svg) continue;
      svg.setAttribute("aria-label", source);
      element.setAttribute("data-math-svg", mode);
      element.removeAttribute("data-math");
      element.replaceChildren(...output.childNodes);
      if (copies && !element.querySelector("[id]")) copies.set(key, element);
    } catch {
      // Keep unsupported TeX for the existing KaTeX renderer.
    }
  }
}
