import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { MergeNavigation, ScrollEchoes, syncMergeScroll } from "../mergeScroll";

const pane = () => {
  const view = new EditorView({ doc: "line\n".repeat(200) });
  Object.defineProperty(view.scrollDOM, "scrollHeight", { value: 3000 });
  Object.defineProperty(view, "documentTop", { get: () => -view.scrollDOM.scrollTop });
  vi.spyOn(view, "dispatch").mockImplementation(() => {});
  return view;
};

it("keeps a jump in charge through delayed side scrolls until input or a quiet interval", () => {
  vi.useFakeTimers();
  const views = { ours: pane(), result: pane(), theirs: pane() };
  const scroll = (view: EditorView, top: number) => {
    view.scrollDOM.scrollTop = top;
    view.scrollDOM.dispatchEvent(new Event("scroll"));
  };
  const navigation = new MergeNavigation();
  const stop = syncMergeScroll(views, navigation);
  try {
    navigation.lead("result");
    scroll(views.result, 1500);
    expect(views.ours.scrollDOM.scrollTop).toBe(1500);
    vi.advanceTimersByTime(100);
    scroll(views.ours, 200);
    expect(views.result.scrollDOM.scrollTop).toBe(1500);
    vi.advanceTimersByTime(100);
    scroll(views.theirs, 300);
    expect(views.result.scrollDOM.scrollTop).toBe(1500);
    expect(views.ours.dispatch).toHaveBeenCalledOnce();
    expect(views.theirs.dispatch).toHaveBeenCalledOnce();
    navigation.interrupt();
    scroll(views.ours, 400);
    expect(views.result.scrollDOM.scrollTop).toBe(400);

    navigation.lead("result");
    scroll(views.result, 1000);
    vi.advanceTimersByTime(150);
    scroll(views.theirs, 500);
    expect(views.result.scrollDOM.scrollTop).toBe(500);

    // A direct jump to the end of a side pane has the same delayed layout risk.
    scroll(views.ours, 3000);
    scroll(views.result, 200);
    expect(views.ours.scrollDOM.scrollTop).toBe(3000);
    navigation.interrupt();
    scroll(views.theirs, 600);
    scroll(views.theirs, 3000);
    scroll(views.result, 800);
    expect(views.theirs.scrollDOM.scrollTop).toBe(800);
  } finally {
    stop();
    for (const view of Object.values(views)) view.destroy();
    vi.useRealTimers();
  }
});

it.each(["ours", "result", "theirs"] as const)("moves all panes in every frame of a mouse notch over %s", (over) => {
  const before = usePlatform.getState();
  usePlatform.setState({ os: "windows" });
  vi.useFakeTimers();
  const views = { ours: pane(), result: pane(), theirs: pane() };
  const el = views[over].scrollDOM;
  el.scrollTo = ((to: ScrollToOptions) => (el.scrollTop = to.top!)) as typeof el.scrollTo;
  const stop = syncMergeScroll(views);
  try {
    const notch = new WheelEvent("wheel", { deltaY: 120, deltaMode: WheelEvent.DOM_DELTA_PIXEL, cancelable: true });
    Object.defineProperty(notch, "wheelDeltaY", { value: -120 });
    el.dispatchEvent(notch);
    expect(notch.defaultPrevented).toBe(true);
    const tops = new Set<number>();
    for (let i = 0; i < 60; i++) {
      vi.advanceTimersByTime(16);
      for (const view of Object.values(views))
        expect(Math.abs(view.scrollDOM.scrollTop - el.scrollTop)).toBeLessThan(1);
      tops.add(el.scrollTop);
    }
    expect(el.scrollTop).toBe(120);
    expect(tops.size).toBeGreaterThan(5);
  } finally {
    stop();
    for (const view of Object.values(views)) view.destroy();
    vi.useRealTimers();
    usePlatform.setState(before);
  }
});

describe("ScrollEchoes", () => {
  it("recognizes the scroll event a move causes, once", () => {
    const echoes = new ScrollEchoes<string>();
    echoes.mark("result", 120);
    // The browser may round the position it scrolled to.
    expect(echoes.take("result", 120.5)).toBe(true);
    // The next event of that pane is the user's.
    expect(echoes.take("result", 120.5)).toBe(false);
  });

  it("treats a pane the user scrolled past the move as the user's", () => {
    const echoes = new ScrollEchoes<string>();
    echoes.mark("theirs", 120);
    expect(echoes.take("theirs", 180)).toBe(false);
    expect(echoes.take("ours", 0)).toBe(false);
  });

  it("keeps moves of each pane apart", () => {
    const echoes = new ScrollEchoes<string>();
    echoes.mark("ours", 10);
    echoes.mark("theirs", 40);
    expect(echoes.take("theirs", 40)).toBe(true);
    expect(echoes.take("ours", 10)).toBe(true);
  });
});
