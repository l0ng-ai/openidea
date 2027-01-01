import { markdownMarkupHtml, type MarkdownBlock } from "./render";
import { clearPreviewContainment, containPreviewBlock, largePreview } from "./previewLayout";
import { yieldPreviewWork } from "./previewTasks";

type MountedBlock = { html: string; node: HTMLElement };
const mounted = new WeakMap<HTMLElement, MountedBlock[]>();

export function hasPreviewBlocks(content: HTMLElement): boolean {
  return mounted.has(content);
}

/** Small edits keep DOM identity; bulk replacements/reorders are built offscreen. */
export function needsPreviewPreparation(
  content: Element | null | undefined,
  blocks: readonly MarkdownBlock[],
): boolean {
  const previous = content instanceof HTMLElement ? mounted.get(content) : undefined;
  if (!previous) return true;
  let changed = 0;
  let size = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (previous[i]?.html === blocks[i]!.html) continue;
    changed++;
    size += blocks[i]!.html.length;
    if (changed >= 128 || size >= 64 * 1024) return true;
  }
  return previous.length - blocks.length >= 128;
}

/**
 * Build the complete, already-sanitized document offscreen in bounded tasks.
 * Publish it atomically so native find/copy never see a truncated document.
 */
export async function preparePreviewBlocks(
  blocks: readonly MarkdownBlock[],
  signal: AbortSignal,
): Promise<HTMLElement> {
  const content = document.createElement("div");
  content.dataset.previewBlocks = "";
  const entries: MountedBlock[] = [];
  const contain = largePreview(blocks);
  let index = 0;
  while (index < blocks.length) {
    signal.throwIfAborted();
    const start = index;
    let size = 0;
    do {
      size += blocks[index++]!.html.length;
    } while (index < blocks.length && index - start < 64 && size < 32 * 1024);
    const slice = blocks.slice(start, index);
    const template = document.createElement("template");
    template.innerHTML = markdownMarkupHtml(slice);
    const nodes = Array.from(template.content.children) as HTMLElement[];
    for (let i = 0; i < slice.length; i++) {
      const block = slice[i]!;
      const node = nodes[i]!;
      if (contain) containPreviewBlock(node, block);
      entries.push({ html: block.html, node });
    }
    content.append(template.content);
    // Sequential tasks bound main-thread work and retain block order.
    // eslint-disable-next-line no-await-in-loop
    if (index < blocks.length) await yieldPreviewWork(signal);
  }
  signal.throwIfAborted();
  mounted.set(content, entries);
  return content;
}

export function patchPreviewBlocks(content: HTMLElement, blocks: readonly MarkdownBlock[]): void {
  const previous = mounted.get(content);
  const contain = largePreview(blocks);
  if (!previous) {
    content.innerHTML = markdownMarkupHtml(blocks);
    mounted.set(
      content,
      blocks.map((block, index) => {
        const node = content.children[index] as HTMLElement;
        if (contain) containPreviewBlock(node, block);
        return { html: block.html, node };
      }),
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
    if (contain && !block.node.hasAttribute("data-preview-contained"))
      containPreviewBlock(block.node, { line, endLine, html });
    else if (!contain && block.node.hasAttribute("data-preview-contained")) clearPreviewContainment(block.node);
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
