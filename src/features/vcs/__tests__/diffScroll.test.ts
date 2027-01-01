import { describe, expect, it, vi } from "vitest";
import { Chunk, MergeView, uncollapseUnchanged } from "@codemirror/merge";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { usePlatform } from "@/platform/platformInfo";
import { bandAt, bandPath, transferY, PaddedPanes, UnalignedPanes, type Band } from "../diffScroll";
import { collapsedDiffLines } from "../collapsedDiffLines";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const doc = (s: string) => Text.of(s.split("\n"));
const LINE = 20;

/** The band at `y` of side `from` in two texts with every line LINE px tall. */
function bands(a: string, b: string) {
  const da = doc(a);
  const db = doc(b);
  const ext = (d: Text, from: number, to: number): [number, number] => {
    if (from > d.length) return [d.lines * LINE, d.lines * LINE];
    const top = (d.lineAt(from).number - 1) * LINE;
    return from >= to ? [top, top] : [top, d.lineAt(Math.min(to - 1, d.length)).number * LINE];
  };
  const chunks = Chunk.build(da, db);
  return (y: number, from: "a" | "b"): Band =>
    bandAt(
      chunks,
      (c) => ext(da, c.fromA, c.toA),
      (c) => ext(db, c.fromB, c.toB),
      da.lines * LINE,
      db.lines * LINE,
      y,
      from,
    );
}

describe("unaligned side-by-side scrolling", () => {
  // Right side inserts three lines after line 2 and changes line 5 into two lines.
  const a = "1\n2\n3\n4\n5\n6\n7";
  const b = "1\n2\nx\ny\nz\n3\n4\nfive\nfive'\n6\n7";
  const bandOf = bands(a, b);
  const at = (y: number, from: "a" | "b") => transferY([bandOf(y, from)], y, from);

  it("splits both documents into unchanged and changed bands", () => {
    const row = (x: Band) => [x.a0, x.a1, x.b0, x.b1, x.changed];
    expect([0, 39, 40, 79, 80, 99, 100, 139].map((y) => row(bandOf(y, "a")))).toEqual([
      [0, 40, 0, 40, false],
      [0, 40, 0, 40, false],
      [40, 80, 100, 140, false],
      [40, 80, 100, 140, false],
      [80, 100, 140, 180, true],
      [80, 100, 140, 180, true],
      [100, 140, 180, 220, false],
      [100, 140, 180, 220, false],
    ]);
    expect([0, 40, 99, 100, 140, 179, 180].map((y) => row(bandOf(y, "b")))).toEqual([
      [0, 40, 0, 40, false],
      [40, 40, 40, 100, true],
      [40, 40, 40, 100, true],
      [40, 80, 100, 140, false],
      [80, 100, 140, 180, true],
      [80, 100, 140, 180, true],
      [100, 140, 180, 220, false],
    ]);
  });

  it("maps unchanged text straight through", () => {
    expect(at(10, "a")).toBe(10);
    expect(at(50, "a")).toBe(110);
    expect(at(130, "a")).toBe(210);
    expect(at(210, "b")).toBe(130);
  });

  it("jumps over an insertion when scrolling the side without it", () => {
    expect(at(39, "a")).toBe(39);
    expect(at(40, "a")).toBe(100);
  });

  it("waits at the boundary while the inserted lines scroll by", () => {
    for (const y of [40, 60, 99]) expect(at(y, "b")).toBe(40);
  });

  it("follows line by line inside a change, then waits at the shorter end", () => {
    expect(at(150, "b")).toBe(90);
    expect(at(170, "b")).toBe(100);
    expect(at(90, "a")).toBe(150);
  });

  it("scales unchanged text of different heights (wrapped lines)", () => {
    const stretched = [{ a0: 0, a1: 100, b0: 0, b1: 200, changed: false }];
    expect(transferY(stretched, 50, "a")).toBe(100);
    expect(transferY(stretched, 50, "b")).toBe(25);
  });

  it("draws an empty side as a sliver on its boundary", () => {
    expect(bandPath(30, 40, 40, 40, 100)).toBe("M0 39C9 39 21 40 30 40L30 100C21 100 9 41 0 41Z");
  });

  it("can keep MergeView from padding the panes", () => {
    // UnalignedPanes replaces this (private) method; a rename upstream would bring the padding back.
    expect(typeof (MergeView.prototype as unknown as { measure: unknown }).measure).toBe("function");
  });
});

describe("synchronized navigation scrolling", () => {
  function panes(sync = true, aligned = false) {
    const root = document.createElement("div");
    const text = doc(Array.from({ length: 200 }, () => "line").join("\n"));
    const view = () => {
      const wrapper = root.appendChild(document.createElement("div"));
      const dom = wrapper.appendChild(document.createElement("div"));
      const scrollDOM = dom.appendChild(document.createElement("div"));
      Object.defineProperty(scrollDOM, "scrollHeight", { value: 4000 });
      scrollDOM.scrollTo = vi.fn();
      return {
        dom,
        scrollDOM,
        state: { doc: text },
        defaultLineHeight: LINE,
        get documentTop() {
          return -scrollDOM.scrollTop;
        },
        lineBlockAt: (pos: number) => ({ bottom: text.lineAt(pos).number * LINE }),
        lineBlockAtHeight: (h: number) => ({
          from: text.line(Math.floor(h / LINE) + 1).from,
          top: Math.floor(h / LINE) * LINE,
        }),
        dispatch: vi.fn(),
      } as unknown as EditorView;
    };
    const a = view();
    const b = view();
    const controller = aligned ? new PaddedPanes(sync) : new UnalignedPanes({ sync });
    controller.attach({ a, b, chunks: [] } as unknown as MergeView);
    const scroll = (view: EditorView, top: number) => {
      view.scrollDOM.scrollTop = top;
      view.scrollDOM.dispatchEvent(new Event("scroll"));
    };
    return { a, b, controller, scroll };
  }

  it.each(["a", "b"] as const)("keeps %s as the source during a jump", (side) => {
    vi.useFakeTimers();
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      const leader = p[side];
      const follower = p[side === "a" ? "b" : "a"];
      p.controller.lead(side, () => () => {});
      p.scroll(leader, 1000);
      expect(follower.scrollDOM.scrollTop).toBe(1000);
      // Layout moved the follower (WebKit clamps it while CodeMirror redraws after a far jump).
      // Setting scrollTop again would redraw and clamp it again, for ever: CodeMirror scrolls it back.
      p.scroll(follower, 200);
      expect(leader.scrollDOM.scrollTop).toBe(1000);
      expect(follower.scrollDOM.scrollTop).toBe(200);
      expect(follower.dispatch).toHaveBeenCalledTimes(1);
      p.scroll(follower, 1000);
      expect(leader.scrollDOM.scrollTop).toBe(1000);
      expect(follower.dispatch).toHaveBeenCalledTimes(1);
      p.scroll(leader, 2000);
      expect(follower.scrollDOM.scrollTop).toBe(2000);
      vi.advanceTimersByTime(150);
      p.scroll(follower, 300);
      expect(leader.scrollDOM.scrollTop).toBe(300);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["a", "b"] as const)("brings the other pane along in the same frame of a jump from %s", (side) => {
    // Issue #7433: both panes arrive together.
    const p = panes();
    try {
      const leader = p[side];
      const follower = p[side === "a" ? "b" : "a"];
      p.controller.lead(side, (step) => {
        for (const top of [800, 2400, 3000]) {
          leader.scrollDOM.scrollTop = top;
          step();
          expect(follower.scrollDOM.scrollTop, `at ${top}`).toBe(top);
        }
        return () => {};
      });
      expect(leader.scrollDOM.scrollTo).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
    }
  });

  it.each(["wheel", "pointerdown"])("lets %s interrupt an animated jump", (event) => {
    vi.useFakeTimers();
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      const stop = vi.fn();
      p.controller.lead("a", () => stop);
      p.scroll(p.a, 1000);
      p.b.scrollDOM.dispatchEvent(new Event(event));
      expect(stop).toHaveBeenCalled();
      expect(p.a.scrollDOM.scrollTo).toHaveBeenLastCalledWith({ top: 1000, behavior: "instant" });
      p.scroll(p.b, 400);
      expect(p.a.scrollDOM.scrollTop).toBe(400);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ["windows", false],
    ["windows", true],
    ["linux", false],
  ] as const)("moves both panes in every frame of a mouse notch only on Windows (%s, aligned: %s)", (os, aligned) => {
    const before = usePlatform.getState();
    usePlatform.setState({ os });
    vi.useFakeTimers();
    const p = panes(true, aligned);
    try {
      const [a, b] = [p.a.scrollDOM, p.b.scrollDOM];
      a.scrollTo = ((to: ScrollToOptions) => (a.scrollTop = to.top!)) as typeof a.scrollTo;
      const notch = new WheelEvent("wheel", { deltaY: 6, deltaMode: WheelEvent.DOM_DELTA_LINE, cancelable: true });
      a.dispatchEvent(notch);
      expect(notch.defaultPrevented).toBe(os === "windows");
      const tops: number[] = [];
      for (let i = 0; i < 60; i++) {
        vi.advanceTimersByTime(16);
        expect(Math.abs(b.scrollTop - a.scrollTop)).toBeLessThan(1);
        tops.push(a.scrollTop);
      }
      expect(tops.at(-1)).toBe(os === "windows" ? 6 * LINE : 0);
      if (os === "windows") expect(new Set(tops).size).toBeGreaterThan(5);
    } finally {
      p.controller.destroy();
      vi.useRealTimers();
      usePlatform.setState(before);
    }
  });

  it.each([false, true])("keeps a wheel at the bottom while the follower redraws (aligned: %s)", (aligned) => {
    vi.useFakeTimers();
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, aligned);
    try {
      p.a.scrollDOM.dispatchEvent(new Event("wheel"));
      const end = p.a.scrollDOM.scrollHeight - p.a.scrollDOM.clientHeight;
      p.scroll(p.a, end);
      expect(p.b.scrollDOM.scrollTop).toBe(end);
      // WebKit clamps the follower while CodeMirror replaces its viewport gaps.
      vi.advanceTimersByTime(100);
      p.scroll(p.b, 800);
      vi.advanceTimersByTime(100);
      p.scroll(p.b, 0);
      expect(p.a.scrollDOM.scrollTop).toBe(end);
      expect(p.b.scrollDOM.scrollTop).toBe(0);
      expect(p.b.dispatch).toHaveBeenLastCalledWith({
        effects: EditorView.scrollIntoView(p.b.lineBlockAtHeight(end).from, { y: "start", yMargin: 0 }),
      });
      p.scroll(p.b, end);
      vi.advanceTimersByTime(3000);
      expect(p.a.scrollDOM.scrollTop).toBe(end);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the wheel-scrolled pane in charge when the follower pane adjusts scrollTop on measure", () => {
    vi.useFakeTimers();
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      p.b.scrollDOM.dispatchEvent(new Event("wheel"));
      p.scroll(p.b, 1200);
      expect(p.a.scrollDOM.scrollTop).toBe(1200);
      // Repeated wheel events must not cancel native momentum with scrollTo(instant).
      p.b.scrollDOM.dispatchEvent(new Event("wheel"));
      expect(p.b.scrollDOM.scrollTo).not.toHaveBeenCalled();
      // Follower shifts from CodeMirror height measurement must not yank the wheel source back.
      p.scroll(p.a, 800);
      expect(p.b.scrollDOM.scrollTop).toBe(1200);
      expect(p.a.dispatch).toHaveBeenCalledTimes(1);
      p.scroll(p.a, 1200);
      // Pointer interaction on the other pane hands control back immediately.
      p.a.scrollDOM.dispatchEvent(new Event("pointerdown"));
      p.scroll(p.a, 400);
      expect(p.b.scrollDOM.scrollTop).toBe(400);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("wheel over a pane that cannot scroll further", () => {
  const movedBy = new WeakMap<Element, ReturnType<typeof vi.fn>>();
  const moved = (view: EditorView) => movedBy.get(view.scrollDOM)!;
  let wheeling = false;
  // Lines deleted at the end: the left pane is long, the right one fits without scrolling.
  // `lead` lines come above those in the left pane only.
  function panes(sync = true, { left = 200, right = 25, lead = 0 } = {}) {
    const root = document.createElement("div");
    const text = (lines: number, own = 0) =>
      doc(Array.from({ length: own + lines }, (_, i) => (i < own ? `lead ${i}` : `line ${i - own}`)).join("\n"));
    const view = (text: Text) => {
      const lines = text.lines;
      const wrapper = root.appendChild(document.createElement("div"));
      const dom = wrapper.appendChild(document.createElement("div"));
      const scrollDOM = dom.appendChild(document.createElement("div"));
      Object.defineProperty(scrollDOM, "scrollHeight", { value: lines * LINE });
      Object.defineProperty(scrollDOM, "clientHeight", { value: 500 });
      // A scroll made while handling a wheel is recorded as the distance asked for; any is clamped to the pane.
      const moved = vi.fn();
      let top = 0;
      Object.defineProperty(scrollDOM, "scrollTop", {
        get: () => top,
        set: (to: number) => {
          if (wheeling) moved(0, to - top);
          top = Math.max(0, Math.min(to, lines * LINE - 500));
        },
      });
      movedBy.set(scrollDOM, moved);
      return {
        dom,
        scrollDOM,
        defaultLineHeight: LINE,
        state: { doc: text },
        get documentTop() {
          return -scrollDOM.scrollTop;
        },
        dispatch: vi.fn(),
        lineBlockAtHeight: (h: number) => ({
          from: text.line(Math.floor(h / LINE) + 1).from,
          top: Math.floor(h / LINE) * LINE,
        }),
        lineBlockAt: (pos: number) => {
          const line = text.lineAt(pos).number;
          return { top: (line - 1) * LINE, bottom: line * LINE };
        },
      } as unknown as EditorView;
    };
    const a = view(text(left, lead));
    const b = view(text(right));
    const controller = new UnalignedPanes({ sync });
    controller.attach({ a, b, chunks: Chunk.build(a.state.doc, b.state.doc) } as unknown as MergeView);
    const wheel = (el: Element, deltaY: number, deltaMode = 0, init: WheelEventInit = {}) => {
      const e = new WheelEvent("wheel", { deltaY, deltaMode, cancelable: true, ...init });
      wheeling = true;
      try {
        el.dispatchEvent(e);
      } finally {
        wheeling = false;
      }
      return e.defaultPrevented;
    };
    return { a, b, controller, wheel, divider: root.querySelector(".cm-diffDivider")! };
  }

  it("scrolls the other pane when synchronized", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      expect(p.wheel(p.b.scrollDOM, 120)).toBe(false);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, 120);
      p.wheel(p.divider, 80);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, 80);
      // The left pane can still scroll down itself: nothing is passed on.
      moved(p.b).mockClear();
      p.wheel(p.a.scrollDOM, 120);
      expect(moved(p.b)).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it.each([
    [3, WheelEvent.DOM_DELTA_LINE, 3 * LINE],
    [1, WheelEvent.DOM_DELTA_PAGE, 500],
  ])("scrolls both panes from the divider in wheel delta mode %i/%i", (delta, mode, pixels) => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { right: 200 });
    try {
      expect(p.wheel(p.divider, delta, mode)).toBe(true);
      expect(p.b.scrollDOM.scrollTop).toBe(pixels);
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBe(pixels);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("scrolls the right pane over a left pane at its end (lines added at the end)", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 25, right: 200 });
    try {
      expect(p.wheel(p.a.scrollDOM, 120)).toBe(false);
      expect(moved(p.b)).toHaveBeenLastCalledWith(0, 120);
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.b.scrollDOM.scrollTop).toBe(120);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("animates a passed-on wheel, its way back and the divider on Windows", () => {
    const before = usePlatform.getState();
    usePlatform.setState({ os: "windows" });
    vi.useFakeTimers();
    // The right pane's end is where the left one is at 500 of 3500.
    const p = panes(true, { left: 200, right: 50 });
    const [a, b] = [p.a.scrollDOM, p.b.scrollDOM];
    for (const el of [a, b]) el.scrollTo = ((to: ScrollToOptions) => (el.scrollTop = to.top!)) as typeof el.scrollTo;
    const notch = (el: Element, lines: number) => {
      p.wheel(el, lines, WheelEvent.DOM_DELTA_LINE);
      const steps = new Set<number>();
      for (let i = 0; i < 40; i++) {
        vi.advanceTimersByTime(16);
        steps.add(a.scrollTop);
      }
      expect(steps.size).toBeGreaterThan(5);
      return [a.scrollTop, b.scrollTop].map(Math.round);
    };
    try {
      expect(notch(p.divider, 20)).toEqual([400, 400]);
      expect(notch(p.divider, 20)).toEqual([500, 500]);
      expect(notch(b, 6)).toEqual([620, 500]);
      expect(notch(p.divider, 6)).toEqual([740, 500]);
      // Twice as far as the right pane, until they line up again.
      expect(notch(b, -5)).toEqual([540, 400]);
      expect(notch(b, -10)).toEqual([200, 200]);
    } finally {
      p.controller.destroy();
      vi.useRealTimers();
      usePlatform.setState(before);
    }
  });

  it("scrolls the other pane back when a wheel turns after taking it past where this one maps it", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      p.wheel(p.b.scrollDOM, 3000);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBe(3000);
      // The right pane can't scroll at all: the left one comes back by the wheel's own distance.
      expect(p.wheel(p.b.scrollDOM, -3, WheelEvent.DOM_DELTA_LINE)).toBe(false);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, -3 * LINE);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBe(3000 - 3 * LINE);
      p.wheel(p.divider, -80);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, -80);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBe(3000 - 3 * LINE - 80);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("forgets a passed-on wheel once the user scrolls that pane", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      p.wheel(p.b.scrollDOM, 3000);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      p.a.scrollDOM.scrollTop = 2000;
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      moved(p.a).mockClear();
      expect(p.wheel(p.b.scrollDOM, -120)).toBe(false);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, -120);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("forgets a passed-on wheel once that pane is back where this one maps it", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    // The right pane scrolls, so a wheel up over it at its end is not passed on for being stuck.
    const p = panes(true, { left: 200, right: 50 });
    try {
      p.b.scrollDOM.scrollTop = 50 * LINE - 500;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      p.wheel(p.b.scrollDOM, 120);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      p.wheel(p.b.scrollDOM, -120);
      p.b.scrollDOM.scrollTop -= 120; // the native scroll
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(p.b.scrollDOM.scrollTop);
      moved(p.a).mockClear();
      expect(p.wheel(p.b.scrollDOM, -120)).toBe(false);
      // Elsewhere again, by something other than a wheel passed on.
      p.a.scrollDOM.scrollTop = 3000;
      expect(p.wheel(p.b.scrollDOM, -120)).toBe(false);
      expect(moved(p.a)).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("leaves a wheel the same way over the pane a wheel was passed on to", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 200, right: 50 });
    try {
      p.b.scrollDOM.scrollTop = 50 * LINE - 500;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      const mapped = p.a.scrollDOM.scrollTop;
      for (let i = 1; i <= 4; i++) {
        expect(p.wheel(p.b.scrollDOM, 120)).toBe(false);
        p.a.scrollDOM.dispatchEvent(new Event("scroll"));
        expect(p.a.scrollDOM.scrollTop).toBe(mapped + i * 120);
      }
      // The pointer moves to the left pane, which can still scroll: the wheel is its own.
      expect(p.wheel(p.a.scrollDOM, 120)).toBe(false);
      expect(moved(p.b)).not.toHaveBeenCalled();
      expect(p.a.scrollDOM.scrollTop).toBe(mapped + 480);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("scrolls the other pane back no further than where this one maps it", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 200, right: 50 });
    try {
      p.b.scrollDOM.scrollTop = 50 * LINE - 500;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      const mapped = p.a.scrollDOM.scrollTop;
      p.wheel(p.b.scrollDOM, 100);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBe(mapped + 100);
      // A wheel longer than what is left: the left pane stops where the right one will map it.
      p.wheel(p.b.scrollDOM, -120);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, -220);
      p.b.scrollDOM.scrollTop -= 120; // the native scroll
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(mapped - 120);
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(p.b.scrollDOM.scrollTop);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("leaves the wheel to a pane whose other pane is elsewhere without a wheel passed on", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    // The left pane starts with 1,000 lines of its own: the right one's first lines map far down it.
    const p = panes(true, { left: 300, right: 300, lead: 1000 });
    try {
      for (let i = 0; i < 3; i++) expect(p.wheel(p.b.scrollDOM, 120)).toBe(false);
      expect(p.wheel(p.divider, 120)).toBe(true);
      expect(moved(p.b)).toHaveBeenLastCalledWith(0, 120);
      expect(moved(p.a)).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("keeps a horizontal wheel on the pane under the pointer at its end", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(); // both panes at the top
    try {
      p.wheel(p.b.scrollDOM, -1, 0, { deltaX: 40 });
      p.b.scrollDOM.scrollLeft = 40; // the native horizontal scroll
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.b.scrollDOM.scrollLeft).toBe(40);
      expect(p.a.scrollDOM.scrollLeft).toBe(40);
      p.wheel(p.b.scrollDOM, 120, 0, { shiftKey: true });
      expect(moved(p.a)).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("passes on the vertical part of a mostly vertical wheel and keeps its horizontal part", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes();
    try {
      expect(p.wheel(p.b.scrollDOM, 120, 0, { deltaX: 10 })).toBe(false);
      expect(moved(p.a)).toHaveBeenLastCalledWith(0, 120);
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      p.b.scrollDOM.scrollLeft = 10; // the native horizontal scroll
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.b.scrollDOM.scrollLeft).toBe(10);
      expect(p.a.scrollDOM.scrollLeft).toBe(10);
      expect(p.a.scrollDOM.scrollTop).toBe(120);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("closes an overshoot over several uncancellable wheels back, never in one jump", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 200, right: 50 });
    try {
      const end = 50 * LINE - 500;
      p.b.scrollDOM.scrollTop = end;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      for (let i = 0; i < 3; i++) {
        p.wheel(p.b.scrollDOM, 120, 0, { cancelable: false });
        p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      }
      expect(p.a.scrollDOM.scrollTop - p.b.scrollDOM.scrollTop).toBe(360);
      // A trackpad gesture back: WebKit lets none of these be cancelled, so the right pane scrolls natively.
      for (let i = 0; i < 12; i++) {
        const before = p.a.scrollDOM.scrollTop;
        expect(p.wheel(p.b.scrollDOM, -40, 0, { cancelable: false })).toBe(false);
        p.b.scrollDOM.scrollTop -= 40;
        p.b.scrollDOM.dispatchEvent(new Event("scroll"));
        p.a.scrollDOM.dispatchEvent(new Event("scroll"));
        expect(Math.abs(p.a.scrollDOM.scrollTop - before)).toBeLessThanOrEqual(80);
        expect(p.a.scrollDOM.scrollTop).toBeGreaterThan(p.b.scrollDOM.scrollTop - 1);
      }
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(p.b.scrollDOM.scrollTop);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("never writes the wheeled pane when it reaches its end before the other one followed", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 200, right: 50 });
    try {
      const end = 50 * LINE - 500;
      p.b.scrollDOM.scrollTop = end - 60;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      // Several wheels in one frame: the right pane's scroll event arrives after all of them.
      for (const native of [40, 20, 0]) {
        p.wheel(p.b.scrollDOM, 40);
        p.b.scrollDOM.scrollTop += native;
      }
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      p.a.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.b.scrollDOM.scrollTop).toBe(end);
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      expect(p.b.scrollDOM.scrollTop).toBe(end);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("holds the passed pane while a wheel turns down again halfway through closing the gap", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(true, { left: 200, right: 50 });
    try {
      const end = 50 * LINE - 500;
      p.b.scrollDOM.scrollTop = end;
      p.b.scrollDOM.dispatchEvent(new Event("scroll"));
      const step = (dy: number, native: number) => {
        const before = p.a.scrollDOM.scrollTop;
        p.wheel(p.b.scrollDOM, dy, 0, { cancelable: false });
        p.b.scrollDOM.scrollTop += native;
        p.b.scrollDOM.dispatchEvent(new Event("scroll"));
        p.a.scrollDOM.dispatchEvent(new Event("scroll"));
        expect(Math.abs(p.a.scrollDOM.scrollTop - before)).toBeLessThanOrEqual(2 * Math.abs(dy));
      };
      for (let i = 0; i < 6; i++) step(40, 0); // 240 past
      for (let i = 0; i < 2; i++) step(-40, -40); // 160 past
      const held = p.a.scrollDOM.scrollTop;
      step(40, 40); // down again: the right pane scrolls, the left one waits for it
      expect(p.a.scrollDOM.scrollTop).toBe(held);
      step(40, 40);
      expect(p.a.scrollDOM.scrollTop).toBe(held);
      expect(p.a.scrollDOM.scrollTop).toBeGreaterThan(p.b.scrollDOM.scrollTop);
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });

  it("leaves the other pane alone when scrolling is not synchronized", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const p = panes(false);
    try {
      p.wheel(p.b.scrollDOM, 120);
      p.a.scrollDOM.scrollTop = 3000;
      p.wheel(p.b.scrollDOM, -120);
      expect(moved(p.a)).not.toHaveBeenCalled();
    } finally {
      p.controller.destroy();
      frame.mockRestore();
    }
  });
});

describe("padded pane scrolling (aligned diff)", () => {
  const EQUAL = Array.from({ length: 200 }, () => "line").join("\n");

  // Every line LINE px tall; the pane scrolls its own document-height content.
  function panes(sync = true, { aDoc = EQUAL, bDoc = EQUAL, clientHeight = 500 } = {}) {
    const root = document.createElement("div");
    const view = (docText: string) => {
      const text = doc(docText);
      const lines = text.lines;
      const wrapper = root.appendChild(document.createElement("div"));
      const dom = wrapper.appendChild(document.createElement("div"));
      const scrollDOM = dom.appendChild(document.createElement("div"));
      Object.defineProperty(scrollDOM, "scrollHeight", { value: lines * LINE });
      Object.defineProperty(scrollDOM, "clientHeight", { value: clientHeight });
      let top = 0;
      Object.defineProperty(scrollDOM, "scrollTop", {
        get: () => top,
        set: (to: number) => {
          top = Math.max(0, Math.min(to, lines * LINE - clientHeight));
        },
      });
      scrollDOM.scrollTo = vi.fn();
      return {
        dom,
        scrollDOM,
        defaultLineHeight: LINE,
        state: { doc: text },
        get documentTop() {
          return -scrollDOM.scrollTop;
        },
        lineBlockAt: (pos: number) => {
          const line = text.lineAt(pos).number;
          return { top: (line - 1) * LINE, bottom: line * LINE };
        },
        lineBlockAtHeight: (h: number) => {
          const line = text.line(Math.min(lines, Math.floor(h / LINE) + 1));
          return { from: line.from, top: (line.number - 1) * LINE };
        },
        dispatch: vi.fn(),
      } as unknown as EditorView;
    };
    const a = view(aDoc);
    const b = view(bDoc);
    const controller = new PaddedPanes(sync);
    controller.attach({ a, b, chunks: Chunk.build(a.state.doc, b.state.doc) } as unknown as MergeView);
    const scroll = (view: EditorView, top: number) => {
      view.scrollDOM.scrollTop = top;
      view.scrollDOM.dispatchEvent(new Event("scroll"));
    };
    return { a, b, controller, scroll };
  }

  it("copies the scrolled pane's top to the other one", () => {
    const p = panes();
    try {
      p.scroll(p.b, 500);
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(500, 5);
      p.scroll(p.a, 200);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(200, 5);
    } finally {
      p.controller.destroy();
    }
  });

  it("leaves the panes alone when synchronized scrolling is off", () => {
    const p = panes(false);
    try {
      p.scroll(p.b, 500);
      expect(p.a.scrollDOM.scrollTop).toBe(0);
    } finally {
      p.controller.destroy();
    }
  });

  it("keeps the navigation source in charge while its scroll animates", () => {
    vi.useFakeTimers();
    const p = panes();
    try {
      p.controller.lead("b", () => () => {});
      p.scroll(p.b, 300);
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(300, 5);
      // The follower's echo must not pull the source back.
      p.scroll(p.a, 300);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(300, 5);
      // Nor its layout shift; CodeMirror scrolls it back rather than a scrollTop WebKit clamps again.
      p.scroll(p.a, 40);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(300, 5);
      expect(p.a.scrollDOM.scrollTop).toBe(40);
      expect(p.a.dispatch).toHaveBeenCalledTimes(1);
      p.scroll(p.a, 300);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(300, 5);
      vi.advanceTimersByTime(150);
      p.scroll(p.a, 100);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(100, 5);
    } finally {
      p.controller.destroy();
      vi.useRealTimers();
    }
  });

  it("keeps the wheel-scrolled pane in charge when the follower shifts during layout", () => {
    vi.useFakeTimers();
    const p = panes();
    try {
      p.b.scrollDOM.dispatchEvent(new Event("wheel"));
      p.scroll(p.b, 900);
      expect(p.a.scrollDOM.scrollTop).toBeCloseTo(900, 5);
      p.scroll(p.a, 500);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(900, 5);
      expect(p.a.dispatch).toHaveBeenCalledTimes(1);
      p.scroll(p.a, 900);
      vi.advanceTimersByTime(150);
      p.scroll(p.a, 200);
      expect(p.b.scrollDOM.scrollTop).toBeCloseTo(200, 5);
    } finally {
      p.controller.destroy();
      vi.useRealTimers();
    }
  });

  it("copies the top even where the documents differ, since the spacers pad the panes equal (#9187)", () => {
    const inserted = Array.from({ length: 320 }, (_, n) => (n >= 60 && n < 180 ? "added" : "line")).join("\n");
    const p = panes(true, { aDoc: EQUAL, bDoc: inserted });
    p.scroll(p.b, 1500);
    expect(p.a.scrollDOM.scrollTop).toBe(Math.min(1500, 200 * LINE - 500));
  });
});

describe("expanding unchanged lines in one pane expands the other", () => {
  // The right side inserts two lines after line 2: the position after the chunk maps 6 → 10.
  const aDoc = "a\nb\nc\nd\ne";
  const bDoc = "a\nb\nX\nY\nc\nd\ne";

  function panes(make: (sync: boolean) => PaddedPanes | UnalignedPanes) {
    const parent = document.body.appendChild(document.createElement("div"));
    const controller = make(true);
    const a = new EditorView({ doc: aDoc, extensions: [controller.extension], parent });
    const b = new EditorView({ doc: bDoc, extensions: [controller.extension], parent });
    const chunks = Chunk.build(a.state.doc, b.state.doc);
    controller.attach({ a, b, chunks } as unknown as MergeView);
    return { parent, controller, a, b };
  }

  it.each([
    ["padded panes", (sync: boolean) => new PaddedPanes(sync)],
    ["unaligned panes", (sync: boolean) => new UnalignedPanes({ sync })],
  ] as const)("%s: a programmatic expansion mirrors to the other pane, as the collapse button does", (_, make) => {
    const p = panes(make);
    try {
      const bDispatch = vi.spyOn(p.b, "dispatch");
      const aDispatch = vi.spyOn(p.a, "dispatch");
      p.a.dispatch({ effects: uncollapseUnchanged.of(6) });
      expect(bDispatch).toHaveBeenCalledWith({ effects: [uncollapseUnchanged.of(10)] });
      // The mirrored pane's own update must not mirror back (no loop).
      expect(aDispatch).toHaveBeenCalledTimes(1);
      // A document edit is not an expansion: nothing mirrors.
      p.a.dispatch({ changes: { from: 8, insert: "!" } });
      expect(bDispatch).toHaveBeenCalledTimes(1);
    } finally {
      p.controller.destroy();
      p.parent.remove();
    }
  });
});

describe("collapsed diff lines", () => {
  it("defers button DOM replacement from docViewUpdate into CodeMirror's measure write phase", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: EditorState.create({ doc: "a\nb\nc", extensions: [collapsedDiffLines()] }),
      parent,
    });
    const measureSpy = vi.spyOn(view, "requestMeasure");
    try {
      const row = document.createElement("div");
      row.className = "cm-collapsedLines";
      row.textContent = "10 unchanged lines";
      view.contentDOM.appendChild(row);
      const plugin = (
        view as unknown as { plugins: Array<{ value: { docViewUpdate?: () => void } | null }> }
      ).plugins.find((p) => typeof p.value?.docViewUpdate === "function");
      expect(plugin).toBeDefined();
      measureSpy.mockClear();
      plugin!.value!.docViewUpdate!();
      // Must not mutate DOM synchronously during docViewUpdate (triggers WebKit scrollTop clamping).
      expect(row.querySelector("button")).toBeNull();
      expect(measureSpy).toHaveBeenCalledTimes(1);
      const req = measureSpy.mock.calls[0]![0] as { write?: (v: unknown, view: EditorView) => void };
      req.write?.(null, view);
      expect(row.querySelector("button")).not.toBeNull();
      expect(row.querySelector("button")?.textContent).toBe("10 unchanged lines");
    } finally {
      measureSpy.mockRestore();
      view.destroy();
      parent.remove();
    }
  });
});

describe("diff controls in the stylesheet", () => {
  // jsdom has no layout, so the selectors that decide how the controls are centred are read from the source.
  const css = readFileSync(resolve(import.meta.dirname, "../DiffEditor.module.css"), "utf8");

  it("centres the hover Revert button on the line's own height", () => {
    const rule = css.match(/\.cm-diffHoverRevert\)\s*\{([^}]*)\}/)![1]!;
    expect(rule).toContain("top: calc((var(--openidea-editor-line-height, var(--lh-code)) - var(--space-4)) / 2);");
    expect(rule).not.toMatch(/top: 0;/);
  });
});
