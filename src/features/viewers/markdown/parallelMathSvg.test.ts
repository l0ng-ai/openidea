import { afterEach, expect, it, vi } from "vitest";
import { renderParallelMath } from "./parallelMathSvg";
import type { Equation } from "./mathSvg.worker";

afterEach(() => vi.unstubAllGlobals());

it("prioritizes equations near the reading position, deduplicates input, and completes in batches", async () => {
  const workers: MockWorker[] = [];
  class MockWorker {
    onmessage?: (event: MessageEvent<(string | null)[]>) => void;
    readonly postMessage = vi.fn<(equations: Equation[]) => void>();
    readonly terminate = vi.fn();

    constructor() {
      workers.push(this);
    }

    reply() {
      const [batch] = this.postMessage.mock.lastCall!;
      this.onmessage?.(
        new MessageEvent("message", {
          data: batch.map(() => "<svg><path d='M0 0'/></svg><mjx-assistive-mml><math/></mjx-assistive-mml>"),
        }),
      );
    }
  }
  vi.stubGlobal("Worker", MockWorker);
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  for (let i = 0; i < 55; i++) {
    const block = content.appendChild(document.createElement("div"));
    block.dataset.line = String(i);
    Object.defineProperty(block, "offsetTop", {
      get: () =>
        i * 10 + [...content.children].slice(0, i).filter((node) => node.querySelector("[data-math-svg]")).length * 2,
    });
    const math = block.appendChild(document.createElement("span"));
    math.dataset.math = "inline";
    math.textContent = `x_{${i}}`;
  }
  viewport.scrollTop = 200;
  content.lastElementChild!.appendChild(content.lastElementChild!.firstChild!.cloneNode(true));
  const fallback = vi.fn();
  const flight = renderParallelMath(content, viewport, 54, fallback)!;
  expect(workers.map((worker) => worker.postMessage.mock.lastCall?.[0].length)).toEqual([48, 7]);
  expect(workers[0]!.postMessage.mock.lastCall?.[0][0]).toEqual({ source: "x_{54}", display: false });

  workers[0]!.reply();
  await flight.first;
  expect(content.querySelectorAll("[data-math-svg]")).toHaveLength(49);
  expect(content.hasAttribute("data-equations-pending")).toBe(true);
  expect(viewport.scrollTop).toBe(226);

  workers[1]!.reply();
  await flight.done;
  expect(content.hasAttribute("data-equations-pending")).toBe(false);
  expect(content.querySelectorAll("[data-math-svg] svg")).toHaveLength(56);
  expect(content.querySelectorAll("mjx-assistive-mml math")).toHaveLength(56);
  expect(viewport.scrollTop).toBe(240);
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1]);
  expect(fallback).not.toHaveBeenCalled();
});
