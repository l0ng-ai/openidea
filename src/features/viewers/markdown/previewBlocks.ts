import { markdownMarkupHtml, type MarkdownBlock } from "./render";

type MountedBlock = { html: string; node: HTMLElement };
const mounted = new WeakMap<HTMLElement, MountedBlock[]>();

export function hasPreviewBlocks(content: HTMLElement): boolean {
  return mounted.has(content);
}

export function patchPreviewBlocks(content: HTMLElement, blocks: readonly MarkdownBlock[]): void {
  const previous = mounted.get(content);
  if (!previous) {
    content.innerHTML = markdownMarkupHtml(blocks);
    mounted.set(
      content,
      blocks.map(({ html }, index) => ({ html, node: content.children[index] as HTMLElement })),
    );
    return;
  }

  const available = new Map<string, MountedBlock[]>();
  for (let index = previous.length - 1; index >= 0; index--) {
    const block = previous[index]!;
    const copies = available.get(block.html);
    if (copies) copies.push(block);
    else available.set(block.html, [block]);
  }

  const next = blocks.map(({ line, endLine, html }) => {
    const block = available.get(html)?.pop() ?? newBlock(html);
    const start = String(line);
    const end = String(endLine);
    if (block.node.dataset.line !== start) block.node.dataset.line = start;
    if (block.node.dataset.endLine !== end) block.node.dataset.endLine = end;
    return block;
  });

  for (const copies of available.values()) for (const block of copies) block.node.remove();
  let cursor = content.firstElementChild;
  for (const { node } of next) {
    if (node === cursor) cursor = node.nextElementSibling;
    else content.insertBefore(node, cursor);
  }
  mounted.set(content, next);
}

function newBlock(html: string): MountedBlock {
  const node = document.createElement("div");
  node.innerHTML = html;
  return { html, node };
}
