/**
 * Click-to-line mapping and target highlight pulse for the rendered Markdown preview.
 */
import { reducedMotion } from "@/platform/motion";
import { previewLineAtOffset } from "./render";

export interface PreviewBlockGeometry {
  line: number;
  endLine?: number;
  top: number;
}

const IGNORED_CLICK_SELECTOR = 'button, summary, [data-mermaid-tools], [data-dragging="true"], [data-table-col-handle]';

/**
 * Resolves a pointer click inside the Markdown preview to a 0-based source line,
 * or `null` when the click hit an interactive control that should not record history.
 */
export function previewLineAtClick(
  root: HTMLElement,
  blocks: ReadonlyArray<PreviewBlockGeometry>,
  target: EventTarget | null,
  clientY: number,
  lineCount: number,
): number | null {
  if (lineCount <= 0) return null;
  const maxLine = lineCount - 1;
  const clamp = (line: number) => Math.max(0, Math.min(maxLine, Math.floor(line)));

  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (element?.closest(IGNORED_CLICK_SELECTOR)) return null;

  const block = element?.closest<HTMLElement>("[data-line][data-end-line]");
  if (block && root.contains(block)) {
    const start = Number(block.dataset.line);
    const end = Number(block.dataset.endLine);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0) {
      // GFM table row: header is `start`, body row `i` (1-based in table.rows) is `start + i + 1`.
      const tr = element?.closest<HTMLTableRowElement>("tr");
      const table = tr?.closest<HTMLTableElement>("table[data-markdown-table]");
      if (tr && table && block.contains(table) && table.rows.length + 1 === end - start) {
        const index = tr.rowIndex;
        if (index >= 0) return clamp(index === 0 ? start : start + index + 1);
      }

      // List item with exact source line offset relative to the enclosing list block.
      const li = element?.closest<HTMLElement>("li[data-markdown-line-offset]");
      if (li && block.contains(li)) {
        const offset = Number(li.dataset.markdownLineOffset);
        if (Number.isInteger(offset) && offset >= 0 && start + offset < end) {
          return clamp(start + offset);
        }
      }

      return clamp(interpolateLine(block, start, Math.max(start + 1, end), clientY));
    }
  }

  const rootRect = root.getBoundingClientRect();
  const offset = clientY - rootRect.top + root.scrollTop;
  return clamp(previewLineAtOffset(blocks, Math.max(0, offset)));
}

function interpolateLine(el: HTMLElement, start: number, end: number, clientY: number): number {
  const span = end - start;
  if (span <= 1) return start;
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return start;
  const fraction = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return Math.min(end - 1, start + Math.floor(fraction * span));
}

/** Finds the most specific rendered DOM element in `root` representing 0-based `line`. */
export function previewElementForLine(root: HTMLElement, line: number): HTMLElement | null {
  const blocks = [...root.querySelectorAll<HTMLElement>(":scope > [data-preview-blocks] > [data-line]")];
  if (!blocks.length) return null;

  let chosen: HTMLElement | null = null;
  for (const block of blocks) {
    const start = Number(block.dataset.line);
    const end = Number(block.dataset.endLine ?? start + 1);
    if (!Number.isInteger(start)) continue;
    if (start <= line) chosen = block;
    if (start <= line && line < end) {
      chosen = block;
      break;
    }
    if (start > line) break;
  }
  if (!chosen) return blocks[0] ?? null;

  const start = Number(chosen.dataset.line);
  const end = Number(chosen.dataset.endLine ?? start + 1);

  const table = chosen.firstElementChild;
  if (
    table instanceof HTMLTableElement &&
    table.hasAttribute("data-markdown-table") &&
    table.rows.length + 1 === end - start
  ) {
    const rowIndex = line <= start + 1 ? 0 : Math.min(table.rows.length - 1, line - start - 1);
    return table.rows[rowIndex] ?? chosen;
  }

  let matchedItem: HTMLElement | null = null;
  for (const li of chosen.querySelectorAll<HTMLElement>("li[data-markdown-line-offset]")) {
    const offset = Number(li.dataset.markdownLineOffset);
    if (!Number.isInteger(offset)) continue;
    const itemLine = start + offset;
    if (itemLine <= line) matchedItem = li;
    else break;
  }
  return matchedItem ?? chosen;
}

const activePulses = new WeakMap<HTMLElement, () => void>();

/** Plays a brief highlight pulse on the preview element at `line` (no-op under reduced motion). */
export function pulsePreviewLine(root: HTMLElement, line: number, className: string): () => void {
  activePulses.get(root)?.();
  if (!className || reducedMotion()) return () => {};
  const target = previewElementForLine(root, line);
  if (!target) return () => {};

  target.classList.remove(className);
  // Restart the CSS animation when navigating repeatedly to the same block.
  void target.offsetWidth;
  target.classList.add(className);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    target.removeEventListener("animationend", cleanup);
    target.classList.remove(className);
    if (activePulses.get(root) === cleanup) activePulses.delete(root);
  };
  const timer = setTimeout(cleanup, 1100);
  target.addEventListener("animationend", cleanup, { once: true });
  activePulses.set(root, cleanup);
  return cleanup;
}
