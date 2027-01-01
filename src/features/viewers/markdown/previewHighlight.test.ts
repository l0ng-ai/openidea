import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPreviewHighlight } from "./previewHighlight";

const { highlight } = vi.hoisted(() => ({ highlight: vi.fn() }));
vi.mock("@/editor/lsp/markdown", () => ({ highlightIntoCurrent: highlight }));
vi.mock("./mermaid", () => ({ MERMAID_SELECTOR: "[data-mermaid]" }));

class Observer {
  static instances: Observer[] = [];
  targets = new Set<Element>();
  observe = vi.fn((target: Element) => this.targets.add(target));
  unobserve = vi.fn((target: Element) => this.targets.delete(target));
  disconnect = vi.fn(() => this.targets.clear());
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    Observer.instances.push(this);
  }
  emit(...entries: [HTMLElement, boolean][]) {
    this.callback(
      entries.map(([target, isIntersecting]) => ({
        target,
        isIntersecting,
        boundingClientRect: target.getBoundingClientRect(),
        intersectionRect: target.getBoundingClientRect(),
        intersectionRatio: isIntersecting ? 1 : 0,
        rootBounds: null,
        time: 0,
      })),
      this as unknown as IntersectionObserver,
    );
  }
}

interface Job {
  code: HTMLElement;
  source: string;
  language: string;
  current: () => boolean;
  finish: (success: boolean) => void;
}
let jobs: Job[];
let handles: { dispose(): void }[];

const rect = (top: number, height = 40) => new DOMRect(0, top, 800, height);
function fixture(positions: number[]) {
  const root = document.createElement("div");
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(rect(0, 400));
  const codes = positions.map((top, index) => {
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.className = "language-json";
    code.textContent = `{"value": ${index}}\n`;
    vi.spyOn(code, "getBoundingClientRect").mockReturnValue(rect(top));
    pre.append(code);
    root.append(pre);
    return code;
  });
  return { root, codes };
}
function start(root: HTMLElement, completed = new WeakSet<HTMLElement>()) {
  const handle = startPreviewHighlight(root, completed);
  handles.push(handle);
  return { handle, completed, observer: Observer.instances.at(-1)! };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", Observer);
  Observer.instances = [];
  jobs = [];
  handles = [];
  highlight.mockReset();
  highlight.mockImplementation(
    (code: HTMLElement, source: string, language: string, current: () => boolean) =>
      new Promise<boolean>((finish) => jobs.push({ code, source, language, current, finish })),
  );
});

afterEach(() => {
  handles.forEach((handle) => handle.dispose());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("preview code highlighting", () => {
  it("waits for visibility, prioritizes the viewport, and never starts two blocks together", async () => {
    const { root, codes } = fixture([700, 50, 4000]);
    const { completed, observer } = start(root);
    await vi.runOnlyPendingTimersAsync();
    expect(highlight).not.toHaveBeenCalled();
    expect(observer.options).toEqual({ root, rootMargin: "600px 0px" });

    observer.emit([codes[0]!, true], [codes[1]!, true], [codes[2]!, false]);
    await vi.runOnlyPendingTimersAsync();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.code).toBe(codes[1]);
    expect(jobs[0]!.source).toBe('{"value": 1}');
    expect(completed.has(codes[1]!)).toBe(false);

    jobs[0]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(codes[1]!)).toBe(true);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.code).toBe(codes[0]);
    jobs[1]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(highlight).toHaveBeenCalledTimes(2);
    expect(completed.has(codes[2]!)).toBe(false);
  });

  it("cancels queued and active work on disposal without marking unfinished code", async () => {
    const { root, codes } = fixture([50, 150]);
    const { completed, observer, handle } = start(root);
    observer.emit([codes[0]!, true], [codes[1]!, true]);
    await vi.runOnlyPendingTimersAsync();
    expect(jobs[0]!.current()).toBe(true);
    handle.dispose();
    expect(jobs[0]!.current()).toBe(false);
    jobs[0]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    expect(highlight).toHaveBeenCalledTimes(1);
    expect(completed.has(codes[0]!)).toBe(false);
    expect(completed.has(codes[1]!)).toBe(false);
  });

  it("cancels a block that leaves the prefetch range and retries when it returns", async () => {
    const { root, codes } = fixture([50]);
    const code = codes[0]!;
    const { completed, observer } = start(root);
    observer.emit([code, true]);
    await vi.runOnlyPendingTimersAsync();
    observer.emit([code, false]);
    expect(jobs[0]!.current()).toBe(false);
    observer.emit([code, true]);
    jobs[0]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(code)).toBe(false);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.current()).toBe(true);
    jobs[1]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(code)).toBe(true);
  });

  it.each(["source", "language", "removed"])("rejects a stale result after its %s changes", async (change) => {
    const { root, codes } = fixture([50]);
    const code = codes[0]!;
    const { completed, observer } = start(root);
    observer.emit([code, true]);
    await vi.runOnlyPendingTimersAsync();
    if (change === "source") code.textContent = "new source";
    else if (change === "language") code.className = "language-typescript";
    else code.remove();
    expect(jobs[0]!.current()).toBe(false);
    jobs[0]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(code)).toBe(false);
  });

  it("keeps failed highlights retryable and skips completed blocks and Mermaid", async () => {
    const { root, codes } = fixture([50, 150, 250]);
    codes[2]!.parentElement!.dataset.mermaid = "";
    const completed = new WeakSet([codes[1]!]);
    const { observer } = start(root, completed);
    expect([...observer.targets]).toEqual([codes[0]]);
    observer.emit([codes[0]!, true]);
    await vi.runOnlyPendingTimersAsync();
    jobs[0]!.finish(false);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(codes[0]!)).toBe(false);
    observer.emit([codes[0]!, false], [codes[0]!, true]);
    await vi.runOnlyPendingTimersAsync();
    expect(jobs).toHaveLength(2);
    jobs[1]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    expect(completed.has(codes[0]!)).toBe(true);
    expect(codes[0]!.textContent).toBe('{"value": 0}');
  });

  it("measures the viewport when IntersectionObserver is unavailable", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const { root, codes } = fixture([50, 4000]);
    start(root);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.code).toBe(codes[0]);
    jobs[0]!.finish(true);
    await vi.runOnlyPendingTimersAsync();
    vi.mocked(codes[1]!.getBoundingClientRect).mockReturnValue(rect(100));
    root.dispatchEvent(new Event("scroll"));
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.code).toBe(codes[1]);
  });

  it("does not eagerly highlight unmeasurable hidden roots in the fallback", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const { root, codes } = fixture([0, 0, 0]);
    vi.mocked(root.getBoundingClientRect).mockReturnValue(new DOMRect());
    start(root);
    await vi.runOnlyPendingTimersAsync();
    await vi.runOnlyPendingTimersAsync();
    expect(highlight).not.toHaveBeenCalled();
    expect(codes.every((code) => code.querySelector("span") === null)).toBe(true);
  });
});
