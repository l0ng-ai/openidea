import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { scrollRepaint } from "../scrollRepaint";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  vi.useRealTimers();
});

const open = (linux: boolean) =>
  (view = new EditorView({
    state: EditorState.create({ doc: "a\n".repeat(200), extensions: scrollRepaint(linux) }),
    parent: document.body,
  }));

it("repaints the text once scrolling has settled, on Linux only", () => {
  vi.useFakeTimers();
  const v = open(true);
  for (let i = 0; i < 5; i++) {
    v.scrollDOM.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(50);
  }
  // 150 ms after the last scroll event.
  vi.advanceTimersByTime(99);
  expect(v.contentDOM.style.opacity).toBe("");
  vi.advanceTimersByTime(1);
  expect(v.contentDOM.style.opacity).toBe("0.999");
  vi.advanceTimersByTime(50);
  expect(v.contentDOM.style.opacity).toBe("");

  v.destroy();
  const other = open(false);
  other.scrollDOM.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(500);
  expect(other.contentDOM.style.opacity).toBe("");
});
