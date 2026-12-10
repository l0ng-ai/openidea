import { declaresMathMacros } from "@/editor/lsp/markdownMath";
import type { Equation } from "./mathSvg.worker";

const BATCH_SIZE = 48;
const MAX_WORKERS = 3;

type Job = Equation & { nodes: HTMLElement[]; distance: number };

export function renderParallelMath(
  content: HTMLElement,
  viewport: HTMLElement,
  line: number,
  renderRemaining: () => void,
) {
  if (typeof Worker === "undefined") return;
  const inputs = content.querySelectorAll<HTMLElement>("[data-math]");
  if (inputs.length <= BATCH_SIZE) return;
  const formulas = new Map<string, Job>();
  for (const node of inputs) {
    const mode = node.dataset.math;
    const source = node.textContent?.trim();
    if (!source || (mode !== "inline" && mode !== "display")) continue;
    // Macros can affect later equations, so the document needs a single ordered renderer
    if (declaresMathMacros(source)) return;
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
  if (formulas.size <= BATCH_SIZE) return;

  const jobs = [...formulas.values()].sort((a, b) => a.distance - b.distance);
  const workers: Worker[] = [];
  try {
    const count = Math.min(MAX_WORKERS, Math.ceil(jobs.length / BATCH_SIZE));
    for (let i = 0; i < count; i++) {
      workers.push(new Worker(new URL("./mathSvg.worker.ts", import.meta.url), { type: "module" }));
    }
  } catch {
    workers.forEach((worker) => worker.terminate());
    return;
  }

  let cursor = 0;
  let remaining = jobs.length;
  let live = true;
  let showFirst!: () => void;
  let complete!: () => void;
  const first = new Promise<void>((resolve) => (showFirst = resolve));
  const done = new Promise<void>((resolve) => (complete = resolve));
  const template = content.ownerDocument.createElement("template");
  const stop = () => {
    if (!live) return;
    live = false;
    workers.forEach((worker) => worker.terminate());
    showFirst();
    complete();
  };
  const finish = () => {
    if (!live) return;
    stop();
    preserveScroll(content, viewport, renderRemaining);
  };

  const send = (worker: Worker) => {
    if (!live || cursor >= jobs.length) return;
    const from = cursor;
    const batch = jobs.slice(from, from + BATCH_SIZE);
    cursor += batch.length;
    worker.onmessage = ({ data }: MessageEvent<(string | null)[]>) => {
      if (!live) return;
      if (data.length !== batch.length) {
        finish();
        return;
      }
      preserveScroll(content, viewport, () => {
        for (const [index, job] of batch.entries()) {
          const markup = data[index];
          if (!markup) continue;
          template.innerHTML = markup;
          const svg = template.content.querySelector("svg");
          if (!svg) continue;
          svg.setAttribute("aria-label", job.source);
          for (const node of job.nodes) {
            node.replaceChildren(template.content.cloneNode(true));
            node.dataset.mathSvg = job.display ? "display" : "inline";
            delete node.dataset.math;
          }
        }
      });
      if (from === 0) showFirst();
      remaining -= batch.length;
      if (remaining === 0) finish();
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

function preserveScroll(content: HTMLElement, viewport: HTMLElement, update: () => void) {
  const top = viewport.scrollTop;
  const blocks = content.children;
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
