import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { navigationScrollDuration, smoothScrollIntoView } from "./smoothScroll";

const LINE = 20;

type MeasureRequest = NonNullable<Parameters<EditorView["requestMeasure"]>[0]>;

/** A view whose scroller is 400 px tall and whose line `n` starts at `tops[n]`. */
function fakeView(tops: number[]) {
  const scrollDOM = document.createElement("div");
  Object.defineProperty(scrollDOM, "clientHeight", { value: 400 });
  scrollDOM.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  const dispatch = vi.fn();
  const view = {
    scrollDOM,
    dom: document.createElement("div"),
    state: { doc: {}, selection: {} },
    defaultLineHeight: LINE,
    get documentTop() {
      return -scrollDOM.scrollTop;
    },
    lineBlockAt: (pos: number) => ({ top: tops[pos] }),
    coordsAtPos: (pos: number) => ({
      top: view.documentTop + tops[pos]!,
      bottom: view.documentTop + tops[pos]! + LINE,
    }),
    requestMeasure: (m: MeasureRequest) => m.write?.(m.read(view as unknown as EditorView), view as never),
    dispatch,
  };
  return { view: view as unknown as EditorView, scrollDOM, dispatch };
}

describe("smoothScrollIntoView", () => {
  let frames: FrameRequestCallback[];
  beforeEach(() => {
    frames = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((f) => frames.push(f));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  it("animates for at most 100 ms however far it goes, as IntelliJ does", () => {
    expect([0, 1, 6, 11, 5000].map((lines) => navigationScrollDuration(lines * LINE, LINE))).toEqual([
      0, 0, 50, 100, 100,
    ]);
  });

  it("follows the position when lines drawn on the way turn out taller than estimated", () => {
    // Line 1 is estimated at 4000 px; once the lines above it are drawn (wrapped), it is at 6000.
    const tops = [0, 4000];
    const { view, scrollDOM, dispatch } = fakeView(tops);
    const step = vi.fn();
    smoothScrollIntoView(view, 1, { step });
    frames.shift()!(50);
    tops[1] = 6000;
    frames.shift()!(100);
    expect(scrollDOM.scrollTop).toBe(6000 + LINE / 2 - 200);
    expect(step).toHaveBeenCalledTimes(3);
    // CodeMirror's own scrollIntoView, which measures the drawn target, has the last word.
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("jumps at once without animation when motion is reduced", () => {
    const { view, scrollDOM, dispatch } = fakeView([0, 4000]);
    smoothScrollIntoView(view, 1, { smooth: false });
    expect(scrollDOM.scrollTop).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("aims again when lines drawn after the jump move the position, until it rests", () => {
    // The other pane of an aligned diff draws its lines after following, resizing the spacers above.
    const tops = [0, 4000];
    const { view, scrollDOM, dispatch } = fakeView(tops);
    dispatch.mockImplementation(() => {
      scrollDOM.scrollTop = tops[1]! + LINE / 2 - 200;
    });
    const step = vi.fn();
    smoothScrollIntoView(view, 1, { smooth: false, step });
    frames.shift()!(0);
    frames.shift()!(16);
    tops[1] = 4172;
    frames.shift()!(32);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(step).toHaveBeenCalledTimes(2);
    while (frames.length) frames.shift()!(48);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("keeps tracking a jump when the first caret measurement adjusts the scroll position", () => {
    const tops = [0, 4000];
    const { view, scrollDOM, dispatch } = fakeView(tops);
    scrollDOM.scrollTop = 4000 + LINE / 2 - 200;
    const measure = view.coordsAtPos.bind(view);
    vi.spyOn(view, "coordsAtPos").mockImplementationOnce((pos) => {
      scrollDOM.scrollTop -= 22;
      return measure(pos);
    });
    smoothScrollIntoView(view, 1, { smooth: false });
    frames.shift()!(0);
    expect(scrollDOM.scrollTop).toBe(4000 + LINE / 2 - 200);
    tops[1] = 4020;
    while (frames.length) frames.shift()!(16);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("leaves the scroll to the user once they scroll, even as lines arrive in the same frame", () => {
    const tops = [0, 4000];
    const { view, scrollDOM, dispatch } = fakeView(tops);
    smoothScrollIntoView(view, 1, { smooth: false });
    frames.shift()!(0);
    scrollDOM.dispatchEvent(new WheelEvent("wheel"));
    scrollDOM.scrollTop = 900;
    tops[1] = 4172;
    while (frames.length) frames.shift()!(16);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("stops without reading the position once the document has changed under it", () => {
    // An edit from outside (a file changed on disk) can leave `pos` past the end of the document.
    const { view, dispatch } = fakeView([0, 4000]);
    smoothScrollIntoView(view, 1, { smooth: false });
    const edited = view as unknown as { state: object; coordsAtPos: () => never };
    edited.state = { ...view.state, doc: {} };
    edited.coordsAtPos = () => {
      throw new RangeError("Invalid position");
    };
    expect(() => frames.shift()!(0)).not.toThrow();
    expect(frames).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("leaves the scroll alone once the selection moves elsewhere", () => {
    // Another navigation (the diff overview, a key) has scrolled to its own position.
    const tops = [0, 4000];
    const { view, dispatch } = fakeView(tops);
    smoothScrollIntoView(view, 1, { smooth: false });
    frames.shift()!(0);
    (view as unknown as { state: object }).state = { ...view.state, selection: {} };
    tops[1] = 4172;
    while (frames.length) frames.shift()!(16);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("leaves the scroll where it was stopped", () => {
    const { view, scrollDOM, dispatch } = fakeView([0, 4000]);
    const stop = smoothScrollIntoView(view, 1);
    frames.shift()!(50);
    const top = scrollDOM.scrollTop;
    stop();
    frames.shift()?.(100);
    expect(scrollDOM.scrollTop).toBe(top);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
