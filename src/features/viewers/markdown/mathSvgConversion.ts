import { MathJaxTexFont } from "@mathjax/mathjax-tex-font/js/svg.js";
import { AssistiveMmlHandler } from "@mathjax/src/js/a11y/assistive-mml.js";
import type { DOMAdaptor } from "@mathjax/src/js/core/DOMAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import "@mathjax/src/js/input/tex/base/BaseConfiguration.js";
import "@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js";
import "@mathjax/src/js/input/tex/textmacros/TextMacrosConfiguration.js";
import { mathjax } from "@mathjax/src/js/mathjax.js";
import { SVG } from "@mathjax/src/js/output/svg.js";
import { SafeHandler } from "@mathjax/src/js/ui/safe/SafeHandler.js";

export function createSvgRenderer<N, T, D>(adaptor: DOMAdaptor<N, T, D>) {
  const handler = RegisterHTMLHandler(adaptor);
  SafeHandler<N, T, D>(handler);
  AssistiveMmlHandler<N, T, D>(handler);
  const tex = new TeX<N, T, D>({
    packages: ["base", "ams", "newcommand", "textmacros"],
    formatError: (_jax: unknown, error: unknown) => {
      throw error;
    },
  });
  const math = mathjax.document("", {
    InputJax: tex,
    OutputJax: new SVG({ fontData: MathJaxTexFont, fontCache: "none" }),
    safeOptions: { allow: { URLs: "none", classes: "none", cssIDs: "none", styles: "none" } },
  });
  return (source: string, display: boolean) => {
    tex.reset();
    return math.convert(source, { display, em: 16, ex: 8, containerWidth: 1280 }) as N;
  };
}
