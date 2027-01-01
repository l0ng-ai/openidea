import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { revealPreviewRange } from "./highlight";
import { stabilizePreviewTarget } from "./previewReveal";

const pending = new Map<number, FrameRequestCallback>();
const disposers: Array<() => void> = [];
let sequence = 0;

beforeEach(() => {
  sequence = 0;
  pending.clear();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      const id = ++sequence;
      pending.set(id, callback);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      pending.delete(id);
    }),
  );
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  const root = document.createElement("div");
  const block = document.createElement("div");
  block.dataset.previewContained = "";
  const target = document.createElement("h2");
  target.textContent = "Target heading";
  block.append(target);
  root.append(block);
  document.body.append(root);
  let position = 450;
  Object.defineProperties(root, {
    clientHeight: { configurable: true, value: 100 },
    scrollHeight: { configurable: true, value: 1000 },
  });
  vi.spyOn(root, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 100, 400, 100));
  const targetRect = vi
    .spyOn(target, "getBoundingClientRect")
    .mockImplementation(() => new DOMRect(0, 100 + position - root.scrollTop, 200, 20));
  return {
    root,
    block,
    target,
    targetRect,
    position: (next: number) => {
      position = next;
    },
  };
}

function nextFrame() {
  const callbacks = [...pending.values()];
  pending.clear();
  for (const callback of callbacks) callback(0);
}

it.each(["text", "diagram"])("reveals a %s match inside a skipped block as nearby blocks settle", (kind) => {
  const { root, block, target, position } = fixture();
  const range = document.createRange();
  const text = target.firstChild!;
  if (kind === "diagram") target.attachShadow({ mode: "open" }).append(text);
  range.selectNodeContents(text);
  range.getBoundingClientRect = () => {
    const top = target.getBoundingClientRect().top + 120;
    if (block.style.getPropertyValue("content-visibility") !== "visible" && top > 200) return new DOMRect();
    return new DOMRect(0, top, 80, 12);
  };
  expect(range.getBoundingClientRect().height).toBe(0);
  expect(revealPreviewRange(range, root)).toBe(true);
  expect(range.getBoundingClientRect().top).toBeCloseTo(100 + 100 / 3);

  position(600);
  for (let frame = 0; frame < 8; frame++) nextFrame();
  expect(range.getBoundingClientRect().top).toBeCloseTo(100 + 100 / 3);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
  expect(pending.size).toBe(0);
});

it("uses the resolved source-line position without moving an interior line to its block's top", () => {
  const { root, block, target } = fixture();
  root.scrollTop = 750;
  const onScroll = vi.fn();
  const resolveScrollTop = vi.fn(() => 750);
  disposers.push(stabilizePreviewTarget(root, target, onScroll, resolveScrollTop));
  for (let frame = 0; frame < 4; frame++) nextFrame();

  expect(root.scrollTop).toBe(750);
  expect(onScroll).not.toHaveBeenCalled();
  expect(resolveScrollTop).toHaveBeenCalledTimes(4);
  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
});

it("recomputes the source-line destination when heights settle after restoring containment", () => {
  const { root, target, position } = fixture();
  let lineOffset = 500;
  root.scrollTop = lineOffset;
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll, () => lineOffset));
  nextFrame();
  nextFrame();
  expect(root.scrollTop).toBe(500);

  position(379);
  lineOffset = 429;
  nextFrame();
  expect(root.scrollTop).toBe(429);
  nextFrame();
  nextFrame();

  expect(onScroll).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
});

it("retains a restored position within the source line while correcting changed block heights", () => {
  const { root, target, position } = fixture();
  let lineOffset = 500;
  const withinLine = 38;
  root.scrollTop = lineOffset + withinLine;
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll, () => lineOffset + withinLine));
  nextFrame();
  nextFrame();
  expect(root.scrollTop).toBe(538);

  position(379);
  lineOffset = 429;
  nextFrame();
  nextFrame();
  nextFrame();

  expect(root.scrollTop).toBe(467);
  expect(root.scrollTop - lineOffset).toBe(withinLine);
  expect(onScroll).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
});

it("corrects a late block-height change and observes both visible and restored containment", () => {
  const { root, block, target, position, targetRect } = fixture();
  block.style.setProperty("content-visibility", "auto", "important");
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));
  expect(block.style.getPropertyValue("content-visibility")).toBe("visible");
  expect(block.style.getPropertyPriority("content-visibility")).toBe("important");
  expect(targetRect).toHaveBeenCalledOnce();
  expect(root.scrollTop).toBe(0);

  nextFrame();
  expect(root.scrollTop).toBe(450);
  position(521);
  nextFrame();
  expect(root.scrollTop).toBe(521);
  expect(onScroll).toHaveBeenCalledTimes(2);
  nextFrame();
  expect(block.style.getPropertyValue("content-visibility")).toBe("visible");
  nextFrame();
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
  expect(pending.size).toBe(1);
  nextFrame();
  nextFrame();

  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
  expect(block.style.getPropertyPriority("content-visibility")).toBe("important");
});

it("stops at the scroll boundary without repeatedly fighting an unreachable target", () => {
  const { root, block, target, position } = fixture();
  position(1400);
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));
  nextFrame();
  expect(root.scrollTop).toBe(900);
  nextFrame();
  nextFrame();
  nextFrame();

  expect(onScroll).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
});

it("limits an endlessly shifting target to eight frames including restored observations", () => {
  const { root, block, target, targetRect } = fixture();
  targetRect.mockImplementation(() => new DOMRect(0, 110, 200, 20));
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));
  for (let frame = 0; frame < 8; frame++) nextFrame();

  expect(requestAnimationFrame).toHaveBeenCalledTimes(8);
  expect(root.scrollTop).toBe(80);
  expect(onScroll).toHaveBeenCalledTimes(8);
  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
});

it.each(["wheel", "pointerdown", "touchstart", "keydown"])(
  "cancels immediately on %s without consuming input",
  (type) => {
    const { root, block, target } = fixture();
    const onScroll = vi.fn();
    disposers.push(stabilizePreviewTarget(root, target, onScroll));
    const event = new Event(type, { bubbles: true, cancelable: true });
    target.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(pending.size).toBe(0);
    expect(block.style.getPropertyValue("content-visibility")).toBe("");
    nextFrame();
    expect(onScroll).not.toHaveBeenCalled();
  },
);

it("cancels the older reveal when another target in the same root is requested", () => {
  const { root, block, target } = fixture();
  block.style.setProperty("content-visibility", "auto");
  const first = stabilizePreviewTarget(root, target, vi.fn());
  disposers.push(first);
  const nextBlock = document.createElement("div");
  nextBlock.dataset.previewContained = "";
  nextBlock.style.setProperty("content-visibility", "hidden", "important");
  const nextTarget = document.createElement("h2");
  nextBlock.append(nextTarget);
  root.append(nextBlock);
  const second = stabilizePreviewTarget(root, nextTarget, vi.fn());
  disposers.push(second);

  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
  expect(block.style.getPropertyPriority("content-visibility")).toBe("");
  expect(pending.size).toBe(1);
  first();
  expect(nextBlock.style.getPropertyValue("content-visibility")).toBe("visible");
  second();
  second();
  expect(nextBlock.style.getPropertyValue("content-visibility")).toBe("hidden");
  expect(nextBlock.style.getPropertyPriority("content-visibility")).toBe("important");
  expect(pending.size).toBe(0);
});

it("leaves small documents alone and cancels a previous reveal when asked to reveal an ordinary target", () => {
  const { root, block, target } = fixture();
  disposers.push(stabilizePreviewTarget(root, target, vi.fn()));
  const ordinary = document.createElement("h2");
  root.append(ordinary);
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, ordinary, onScroll));

  expect(block.style.getPropertyValue("content-visibility")).toBe("");
  expect(ordinary.style.getPropertyValue("content-visibility")).toBe("");
  expect(pending.size).toBe(0);
  expect(onScroll).not.toHaveBeenCalled();
});

it.each(["target", "root"])("restores the block as soon as the %s is detached", async (detached) => {
  const { root, block, target } = fixture();
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));
  if (detached === "target") target.remove();
  else root.remove();
  await Promise.resolve();

  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
  expect(onScroll).not.toHaveBeenCalled();
});

it("is bounded and leaves no pending handle with a synchronous RAF implementation", () => {
  const { root, block, target, targetRect } = fixture();
  targetRect.mockImplementation(() => new DOMRect(0, 110, 200, 20));
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return ++sequence;
    }),
  );
  const onScroll = vi.fn();
  const dispose = stabilizePreviewTarget(root, target, onScroll);
  disposers.push(dispose);

  expect(requestAnimationFrame).toHaveBeenCalledTimes(8);
  expect(onScroll).toHaveBeenCalledTimes(8);
  expect(root.scrollTop).toBe(80);
  expect(block.style.getPropertyValue("content-visibility")).toBe("");
  dispose();
  expect(cancelAnimationFrame).not.toHaveBeenCalled();
});

it("corrects a delayed 71px shift after restoring auto instead of stopping at the first stable frames", () => {
  const { root, block, target, targetRect } = fixture();
  root.scrollTop = 500;
  block.style.setProperty("content-visibility", "auto");
  let offset = 0.1;
  targetRect.mockImplementation(() => new DOMRect(0, 100 + offset, 200, 20));
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));

  nextFrame();
  nextFrame();
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
  expect(pending.size).toBe(1);
  offset = -71;
  nextFrame();
  expect(root.scrollTop).toBe(429);
  expect(onScroll).toHaveBeenCalledOnce();
  offset = 0.1;
  nextFrame();
  expect(pending.size).toBe(1);
  nextFrame();

  expect(requestAnimationFrame).toHaveBeenCalledTimes(5);
  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
});

it("yields to wheel input during the restored phase before a later height correction", () => {
  const { root, block, target, targetRect } = fixture();
  root.scrollTop = 500;
  block.style.setProperty("content-visibility", "auto", "important");
  let offset = 0.1;
  targetRect.mockImplementation(() => new DOMRect(0, 100 + offset, 200, 20));
  const onScroll = vi.fn();
  disposers.push(stabilizePreviewTarget(root, target, onScroll));
  nextFrame();
  nextFrame();
  expect(pending.size).toBe(1);
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");

  const event = new Event("wheel", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  offset = -71;
  root.scrollTop = 650;
  nextFrame();

  expect(event.defaultPrevented).toBe(false);
  expect(root.scrollTop).toBe(650);
  expect(onScroll).not.toHaveBeenCalled();
  expect(pending.size).toBe(0);
  expect(block.style.getPropertyValue("content-visibility")).toBe("auto");
  expect(block.style.getPropertyPriority("content-visibility")).toBe("important");
});
