import { afterEach, expect, it, vi } from "vitest";
import { useLiveMarkdown, type LiveMarkdown } from "./live";
import { followMarkdownSource } from "./splitScroll";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useLiveMarkdown.setState({}, true);
});

it("retargets one animation, settles exactly, and yields to manual scrolling", () => {
  const root = document.createElement("div");
  Object.defineProperties(root, { scrollHeight: { value: 900 }, clientHeight: { value: 100 } });
  let callback: FrameRequestCallback | undefined;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const schedule = vi.fn((cb: FrameRequestCallback) => {
    callback = cb;
    return 1;
  });
  vi.stubGlobal("requestAnimationFrame", schedule);
  vi.stubGlobal("cancelAnimationFrame", () => {
    callback = undefined;
  });
  const tick = (dt: number) => {
    const cb = callback;
    callback = undefined;
    now += dt;
    cb?.(now);
  };
  const move = (topLine: number, sourceAtEnd = false, navigate = false) =>
    useLiveMarkdown.setState((s) => ({
      doc: {
        ...s.doc!,
        topLine,
        sourceAtEnd,
        scrollSeq: (s.doc?.scrollSeq ?? 0) + 1,
        caretSeq: (s.doc?.caretSeq ?? 0) + Number(navigate),
      },
    }));
  const follow = followMarkdownSource(
    "doc",
    root,
    (line) => line * 10,
    (offset) => offset / 10,
    vi.fn(),
  );
  try {
    move(10);
    move(40);
    expect(schedule).toHaveBeenCalledTimes(1);
    tick(40);
    expect(root.scrollTop).toBeCloseTo(400 * (1 - Math.exp(-1)));
    move(50, true);
    for (let i = 0; i < 10; i++) tick(40);
    expect(root.scrollTop).toBe(800);
    expect(callback).toBeUndefined();
    move(5);
    tick(16);
    root.scrollTop = 350;
    tick(16);
    expect(root.scrollTop).toBe(350);
    expect(callback).toBeUndefined();
    move(20);
    root.dispatchEvent(new Event("wheel"));
    expect(callback).toBeUndefined();

    follow.pause();
    move(30);
    expect(callback).toBeUndefined();
    follow.resume();
    expect(root.scrollTop).toBe(350);
    follow.pause();
    move(15, false, true);
    expect(root.scrollTop).toBe(350);
    follow.resume();
    expect(root.scrollTop).toBe(150);

    // Editor scrolls caused by a preview click do not bounce back to the preview.
    useLiveMarkdown.setState((s) => ({
      doc: { ...s.doc!, topLine: 45, scrollFromPreview: true },
    }));
    expect(callback).toBeUndefined();
    expect(root.scrollTop).toBe(150);

    // Explicit editor navigation (Back/Forward) realigns the preview even if topLine did not change.
    useLiveMarkdown.setState((s) => ({
      doc: { ...s.doc!, topLine: 45, scrollFromPreview: false, navSeq: (s.doc?.navSeq ?? 0) + 1 },
    }));
    expect(callback).toBeDefined();
    for (let i = 0; i < 15; i++) tick(40);
    expect(root.scrollTop).toBe(450);
  } finally {
    follow.dispose();
  }
});

it("leads the source while the reader scrolls the preview, until the source is scrolled again", () => {
  const root = document.createElement("div");
  Object.defineProperties(root, { scrollHeight: { value: 900 }, clientHeight: { value: 100 } });
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  let lineHeight = 10;
  const scrollSource = vi.fn();
  const publish = (patch: Partial<LiveMarkdown>) => useLiveMarkdown.setState((s) => ({ doc: { ...s.doc!, ...patch } }));
  const scroll = (top: number, gesture?: string) => {
    if (gesture) root.dispatchEvent(new Event(gesture));
    root.scrollTop = top;
    root.dispatchEvent(new Event("scroll"));
  };
  const follow = followMarkdownSource(
    "doc",
    root,
    (line) => line * lineHeight,
    (offset) => offset / lineHeight,
    scrollSource,
  );
  try {
    // Layout and code can move the preview too: only the reader's gestures lead the source.
    scroll(100);
    expect(scrollSource).not.toHaveBeenCalled();
    scroll(205, "wheel");
    expect(scrollSource).toHaveBeenLastCalledWith(20.5, false);
    scroll(0, "wheel");
    expect(scrollSource).toHaveBeenLastCalledWith(0, false);
    scroll(800, "pointerdown");
    expect(scrollSource).toHaveBeenLastCalledWith(80, true);
    scroll(300, "keydown");
    expect(scrollSource).toHaveBeenCalledTimes(4);

    // The source that followed doesn't move the preview, and a reflow keeps the reader's line.
    publish({ topLine: 25, sourceAtEnd: true, scrollFromPreview: true });
    expect(root.scrollTop).toBe(300);
    lineHeight = 20;
    follow.align();
    expect(root.scrollTop).toBe(600);
    root.dispatchEvent(new Event("scroll"));
    expect(scrollSource).toHaveBeenCalledTimes(4);

    publish({ topLine: 5, sourceAtEnd: false, scrollFromPreview: false });
    follow.align();
    expect(root.scrollTop).toBe(100);
    scroll(400);
    expect(scrollSource).toHaveBeenCalledTimes(4);
  } finally {
    follow.dispose();
  }
  scroll(500, "wheel");
  expect(scrollSource).toHaveBeenCalledTimes(4);
});

function containedPreview() {
  const root = document.createElement("div");
  root.innerHTML =
    '<div data-preview-blocks><div data-preview-contained data-line="50"><h2>Destination</h2></div></div>';
  Object.defineProperties(root, { scrollHeight: { value: 1000 }, clientHeight: { value: 100 } });
  let destination = 500;
  let callback: FrameRequestCallback | undefined;
  let frame = 0;
  const schedule = vi.fn((next: FrameRequestCallback) => {
    callback = next;
    return ++frame;
  });
  vi.stubGlobal("requestAnimationFrame", schedule);
  vi.stubGlobal("cancelAnimationFrame", () => {
    callback = undefined;
  });
  const tick = () => {
    const next = callback;
    callback = undefined;
    next?.(frame * 16);
  };
  return {
    root,
    follow: followMarkdownSource(
      "doc",
      root,
      () => destination,
      () => 0,
      vi.fn(),
    ),
    destination: (next: number) => {
      destination = next;
    },
    hasFrame: () => callback !== undefined,
    schedule,
    tick,
  };
}

it("realigns a contained preview when estimated heights settle on the third frame", () => {
  const { root, follow, destination, hasFrame, schedule, tick } = containedPreview();
  try {
    follow.align();
    expect(root.scrollTop).toBe(500);
    expect(hasFrame()).toBe(true);

    destination(500.1);
    tick();
    destination(500.2);
    tick();
    expect(root.scrollTop).toBe(500.2);
    // Two nearly stable frames do not end the large-preview settle window.
    destination(429.2);
    tick();

    expect(root.scrollTop).toBe(429.2);
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(hasFrame()).toBe(false);
    destination(429.3);
    tick();
    expect(root.scrollTop).toBeCloseTo(429.2);
  } finally {
    follow.dispose();
  }
});

it("lets wheel input interrupt contained-preview settling before a delayed height correction", () => {
  const { root, follow, destination, hasFrame, tick } = containedPreview();
  try {
    follow.align();
    tick();
    expect(hasFrame()).toBe(true);

    const wheel = new Event("wheel", { cancelable: true });
    root.dispatchEvent(wheel);
    root.scrollTop = 650;
    destination(429);
    tick();

    expect(wheel.defaultPrevented).toBe(false);
    expect(hasFrame()).toBe(false);
    expect(root.scrollTop).toBe(650);
    // A later explicit alignment can resume following the source.
    follow.align();
    expect(root.scrollTop).toBe(429);
  } finally {
    follow.dispose();
  }
});
