import type { MarkdownBlock, MarkdownMarkup } from "./render";

// Complexity matters as well as source size: a short table can expand into many nodes.
export const ASYNC_PREVIEW_LENGTH = 64 * 1024;
export const CONTAIN_PREVIEW_BLOCKS = 512;

export function previewMarkupWeight(markup: MarkdownMarkup): number {
  return typeof markup === "string"
    ? markup.length * 2
    : markup.reduce((sum, block) => sum + block.html.length * 2 + 128, 0);
}

export function largePreview(markup: MarkdownMarkup): markup is readonly MarkdownBlock[] {
  return (
    typeof markup !== "string" && (markup.length >= CONTAIN_PREVIEW_BLOCKS || previewMarkupWeight(markup) >= 512 * 1024)
  );
}

/** Estimates apply only until content-visibility has measured this block once. */
export function containPreviewBlock(node: HTMLElement, block: MarkdownBlock): void {
  const child = node.firstElementChild;
  let height: string;
  if (child instanceof HTMLTableElement && child.hasAttribute("data-markdown-table")) {
    const rows = child.rows.length;
    height = `calc(${rows * 1.6 + 1}em + ${rows * 9}px)`;
  } else {
    const code = node.querySelector("pre > code");
    if (code) {
      const lines = (code.textContent ?? "").trimEnd().split("\n").length;
      height = `calc(${lines * 1.45 * 0.93 + 1}em + 20px)`;
    } else if (child?.matches("h1,h2,h3,h4,h5,h6")) {
      height = "4em";
    } else {
      // Source lines and text length give a conservative fallback for wrapped prose/lists.
      const lines = Math.max(1, Math.min(block.endLine - block.line, 200));
      const wrapped = Math.ceil((node.textContent?.length ?? 0) / 90);
      height = `${Math.max(lines, wrapped, 1) * 1.6 + 1}em`;
    }
  }
  node.dataset.previewContained = "";
  node.style.setProperty("--preview-block-height", height);
}

export function clearPreviewContainment(node: HTMLElement): void {
  node.removeAttribute("data-preview-contained");
  node.style.removeProperty("--preview-block-height");
}
