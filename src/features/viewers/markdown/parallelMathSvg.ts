import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import type { Equation } from "./mathSvg.worker";

const BATCH_SIZE = 48;

export function renderParallelMath(
  content: HTMLElement,
  viewport: HTMLElement,
  line: number,
  fallback: (root: HTMLElement) => void,
) {
  const formulas = new Map<string, Equation & { nodes: HTMLElement[]; distance: number }>();
  for (const node of content.querySelectorAll<HTMLElement>("[data-math]")) {
    const mode = node.dataset.math;
    const source = node.textContent?.trim();
    if (!source || (mode !== "inline" && mode !== "display")) continue;
    const key = `${mode}:${source}`;
    const at = Number(node.closest<HTMLElement>("[data-line]")?.dataset.line ?? 0);
    const distance = at >= line ? at - line : (line - at) * 2;
    const found = formulas.get(key);
    if (found) {
      found.nodes.push(node);
      found.distance = Math.min(found.distance, distance);
    } else {
      formulas.set(key, { source, display: mode === "display", nodes: [node], distance });
    }
  }
  if (formulas.size <= BATCH_SIZE || typeof Worker === "undefined") return;

  const jobs = [...formulas.values()].sort((a, b) => a.distance - b.distance);
  const workers: Worker[] = [];
  try {
    workers.push(new Worker(new URL("./mathSvg.worker.ts", import.meta.url), { type: "module" }));
    workers.push(new Worker(new URL("./mathSvg.worker.ts", import.meta.url), { type: "module" }));
  } catch {
    workers.forEach((worker) => worker.terminate());
    return;
  }

  let cursor = 0;
  let finished = 0;
  let running = true;
  let showFirst!: () => void;
  let complete!: () => void;
  const first = new Promise<void>((resolve) => (showFirst = resolve));
  const done = new Promise<void>((resolve) => (complete = resolve));
  const blocks = content.children;
  const template = content.ownerDocument.createElement("template");
  content.setAttribute("data-equations-pending", "");

  const stop = () => {
    if (!running) return;
    running = false;
    workers.forEach((worker) => worker.terminate());
    content.removeAttribute("data-equations-pending");
    showFirst();
    complete();
  };
  const finish = () => {
    if (!running) return;
    preserveScroll(viewport, blocks, () => {
      if (content.querySelector("[data-math]")) {
        fallback(content);
        renderMath(content);
      }
    });
    stop();
  };

  const send = (worker: Worker) => {
    if (!running) return;
    const from = cursor;
    const batch = jobs.slice(from, (cursor += BATCH_SIZE));
    if (!batch.length) return;
    worker.onmessage = ({ data }: MessageEvent<(string | null)[]>) => {
      if (!running) return;
      if (data.length !== batch.length) {
        finish();
        return;
      }
      preserveScroll(viewport, blocks, () => {
        for (const [index, job] of batch.entries()) {
          const markup = data[index];
          if (!markup) continue;
          template.innerHTML = markup;
          const svg = template.content.querySelector("svg");
          if (!svg) continue;
          svg.setAttribute("aria-label", job.source);
          for (const node of job.nodes) {
            if (!content.contains(node)) continue;
            node.replaceChildren(template.content.cloneNode(true));
            node.dataset.mathSvg = job.display ? "display" : "inline";
            delete node.dataset.math;
          }
        }
      });
      if (from === 0) showFirst();
      finished += batch.length;
      if (finished === jobs.length) finish();
      else send(worker);
    };
    try {
      worker.postMessage(batch.map(({ source, display }) => ({ source, display })));
    } catch {
      finish();
    }
  };
  for (const worker of workers) {
    worker.onerror = finish;
    worker.onmessageerror = finish;
    send(worker);
  }
  return { first, done, stop };
}

function preserveScroll(viewport: HTMLElement, blocks: HTMLCollection, update: () => void) {
  const top = viewport.scrollTop;
  let low = 0;
  let high = blocks.length;
  while (top > 0 && low < high) {
    const middle = (low + high) >>> 1;
    if ((blocks[middle] as HTMLElement).offsetTop <= top) low = middle + 1;
    else high = middle;
  }
  const block = top > 0 && low > 0 ? (blocks[low - 1] as HTMLElement) : undefined;
  const before = block?.offsetTop ?? 0;
  update();
  if (block) viewport.scrollTop = top + block.offsetTop - before;
}
