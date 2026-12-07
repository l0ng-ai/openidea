import katex from "katex";
import "katex/dist/katex.min.css";
import "./markdownMath.css";

/** Renders every `[data-math]` placeholder inside `root` synchronously using KaTeX. */
export function renderMath(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-math]").forEach((el) => {
    const mode = el.getAttribute("data-math");
    el.removeAttribute("data-math");
    if (mode !== "inline" && mode !== "display") return;
    const tex = (el.textContent ?? "").trim();
    if (!tex) return;
    katex.render(tex, el, {
      displayMode: mode === "display",
      throwOnError: false,
      strict: false,
      trust: false,
    });
  });
}
