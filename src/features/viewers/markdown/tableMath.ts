import { inlineMathSpans } from "@/editor/lsp/markdownMath";

export function hasPreviewMathMarkup(html: string): boolean {
  if (/\sdata-math(?:\s*=|[\s/>])/i.test(html)) return true;
  if (!html.includes("$") && !html.includes("\\(") && !html.includes("\\[")) return false;
  // GFM and front matter cells are already tokenized; only raw tables need text scanning.
  for (const table of html.matchAll(/<table(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const attributes = table[0].replace(/"[^"]*"|'[^']*'/g, "");
    if (!/\sdata-(?:markdown-table|front-matter)(?=[\s=/>])/i.test(attributes)) return true;
  }
  return false;
}

export function markTableMath(root: HTMLElement) {
  const document = root.ownerDocument;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const cells: globalThis.Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as globalThis.Text;
    if (!/[$\\]/.test(text.data)) continue;
    const parent = text.parentElement;
    if (!parent) continue;
    const table = parent.closest("table");
    if (!table || table.matches("[data-markdown-table], [data-front-matter]")) continue;
    if (parent.closest("td, th")?.closest("table") !== table) continue;
    if (parent.closest("pre, code, [data-math], [data-math-svg], .katex")) continue;
    cells.push(text);
  }
  for (const text of cells) {
    let from = 0;
    const parts = document.createDocumentFragment();
    for (const math of inlineMathSpans(text.data)) {
      parts.append(text.data.slice(from, math.index));
      const span = document.createElement("span");
      span.dataset.math = math.display ? "display" : "inline";
      span.textContent = math.text;
      parts.append(span);
      from = math.index + math.raw.length;
    }
    if (!from) continue;
    parts.append(text.data.slice(from));
    text.replaceWith(parts);
  }
}
