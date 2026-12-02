import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import type { LiteElement } from "@mathjax/src/js/adaptors/lite/Element.js";
import { createSvgRenderer } from "./mathSvgConversion";

export type Equation = { source: string; display: boolean };

const adaptor = liteAdaptor();
const convert = createSvgRenderer(adaptor);

self.onmessage = ({ data }: MessageEvent<Equation[]>) => {
  const output = data.map(({ source, display }) => {
    try {
      const markup = adaptor.innerHTML(convert(source, display) as LiteElement);
      // Tagged output must be rendered separately for each occurrence.
      return /\sid=/.test(markup) ? null : markup;
    } catch {
      return null;
    }
  });
  self.postMessage(output);
};
