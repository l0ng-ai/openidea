import { afterEach, expect, it, vi } from "vitest";
import { renderParallelMath } from "./parallelMathSvg";
import type { Equation } from "./mathSvg.worker";

afterEach(() => vi.unstubAllGlobals());

const output = '<svg><path d="M0 0"/></svg><mjx-assistive-mml><math/></mjx-assistive-mml>';

function fixtures(count: number) {
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  for (let i = 0; i < count; i++) {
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
  return { content, viewport };
}

function mockWorkers() {
  const workers: MockWorker[] = [];
  class MockWorker {
    onmessage?: (event: MessageEvent<(string | null)[]>) => void;
    onerror?: () => void;
    readonly postMessage = vi.fn<(equations: Equation[]) => void>();
    readonly terminate = vi.fn();

    constructor() {
      workers.push(this);
    }

    reply(markup: string | null = output) {
      const [batch] = this.postMessage.mock.lastCall!;
      this.onmessage?.(new MessageEvent("message", { data: batch.map(() => markup) }));
    }
  }
  vi.stubGlobal("Worker", MockWorker);
  return workers;
}

it("prioritizes the reading position and applies deduplicated batches in place", async () => {
  const workers = mockWorkers();
  const { content, viewport } = fixtures(100);
  viewport.scrollTop = 200;
  content.lastElementChild!.appendChild(content.lastElementChild!.firstChild!.cloneNode(true));
  const finish = vi.fn();
  const flight = renderParallelMath(content, viewport, 99, finish)!;
  expect(workers.map((worker) => worker.postMessage.mock.lastCall?.[0].length)).toEqual([48, 48, 4]);
  expect(workers[0]!.postMessage.mock.lastCall?.[0][0]).toEqual({ source: "x_{99}", display: false });

  workers[2]!.reply();
  expect(viewport.scrollTop).toBe(208);
  workers[0]!.reply();
  await flight.first;
  expect(content.querySelectorAll("[data-math-svg]")).toHaveLength(53);
  expect(viewport.scrollTop).toBe(208);
  workers[1]!.reply();
  await flight.done;

  expect(content.querySelectorAll("[data-math-svg] svg")).toHaveLength(101);
  expect(content.querySelectorAll("mjx-assistive-mml math")).toHaveLength(101);
  expect(content.querySelectorAll('svg[aria-label="x_{99}"]')).toHaveLength(2);
  expect(content.querySelectorAll("[data-math]")).toHaveLength(0);
  expect(viewport.scrollTop).toBe(240);
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1, 1]);
  expect(finish).toHaveBeenCalledTimes(1);
});

it("uses the ordered renderer for small previews and macro declarations", () => {
  const workers = mockWorkers();
  const small = fixtures(48);
  const macros = fixtures(49);
  macros.content.querySelector("[data-math]")!.textContent = String.raw`\newcommand{\A}{x}`;
  const finish = vi.fn();
  expect(renderParallelMath(small.content, small.viewport, 0, finish)).toBeUndefined();
  expect(renderParallelMath(macros.content, macros.viewport, 0, finish)).toBeUndefined();
  expect(workers).toHaveLength(0);
});

it("leaves unsupported results and unfinished batches for the fallback on error", () => {
  const workers = mockWorkers();
  const { content, viewport } = fixtures(49);
  const finish = vi.fn(() => [...content.querySelectorAll("[data-math]")].map((math) => math.textContent));
  renderParallelMath(content, viewport, 0, finish);
  workers[1]!.reply(null);
  workers[0]!.onerror?.();
  workers[0]!.reply();

  expect(finish.mock.results.map(({ value }) => value)).toEqual([Array.from({ length: 49 }, (_, i) => `x_{${i}}`)]);
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1]);
});

it("discards a reply when the preview revision has been replaced", async () => {
  const workers = mockWorkers();
  const { content, viewport } = fixtures(49);
  const finish = vi.fn();
  const flight = renderParallelMath(content, viewport, 0, finish)!;
  flight.stop();
  await Promise.all([flight.first, flight.done]);
  workers[0]!.reply();
  workers[1]!.onerror?.();

  expect(content.querySelectorAll("[data-math]")).toHaveLength(49);
  expect(content.querySelectorAll("[data-math-svg]")).toHaveLength(0);
  expect(workers.map((worker) => worker.terminate.mock.calls.length)).toEqual([1, 1]);
  expect(finish).toHaveBeenCalledTimes(0);
});
