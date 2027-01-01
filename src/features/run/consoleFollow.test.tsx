import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";

let frames: FrameRequestCallback[] = [];
const runFrames = () => {
  const pending = frames;
  frames = [];
  act(() => pending.forEach((frame) => frame(0)));
};

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => {
    frames.push(frame);
    return frames.length;
  });
  window.getSelection()?.removeAllRanges();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function setup(softWrap: boolean) {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text: Array.from({ length: 40 }, (_, i) => `initial ${i}`).join("\n") + "\n" });
  model.flush();
  const onFollowChange = vi.fn();
  function Harness({ version }: { version: number }) {
    const [follow, setFollow] = useState(true);
    return (
      <ConsoleView
        model={model}
        version={version}
        softWrap={softWrap}
        follow={follow}
        onFollowChange={(next) => {
          onFollowChange(next);
          setFollow(next);
        }}
        cwd="/"
      />
    );
  }
  const view = render(<Harness version={0} />);
  const log = screen.getByRole("log");
  const clientHeight = 100;
  let contentHeight = 800;
  let top = 0;
  const clamp = (value: number) => Math.max(0, Math.min(value, contentHeight - clientHeight));
  Object.defineProperty(log, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => contentHeight });
  Object.defineProperty(log, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = clamp(value);
    },
  });
  view.rerender(<Harness version={1} />);
  runFrames();
  return {
    log,
    onFollowChange,
    top: () => top,
    setContentHeight: (height: number) => {
      contentHeight = height;
    },
    setTop: (value: number) => {
      top = clamp(value);
    },
    append: (version: number, text: string) => {
      model.append({ kind: "stdout", text });
      model.flush();
      view.rerender(<Harness version={version} />);
      runFrames();
    },
  };
}

describe("Following run output after layout changes", () => {
  it.each([false, true])("keeps following after a clear-screen redraw grows the content (softWrap=%s)", (softWrap) => {
    const { log, onFollowChange, top, setContentHeight, append } = setup(softWrap);
    expect(top()).toBe(700);
    setContentHeight(1200);
    append(2, "\x1b[2J\x1b[H" + Array.from({ length: 20 }, (_, i) => `lint line ${i}`).join("\n") + "\n");
    expect(top()).toBe(1100);
    onFollowChange.mockClear();

    // Wrapped rows measured after the pin, or WebView2 settling its scroll offset, grow the content
    // while scrollTop stays where the layout effect put it.
    setContentHeight(1500);
    expect(1500 - top() - 100).toBeGreaterThanOrEqual(20);
    fireEvent.scroll(log);

    expect(onFollowChange).not.toHaveBeenCalledWith(false);
    expect(top()).toBe(1400);
  });

  it("stops following on an upward user wheel and leaves the viewport where the reader left it", () => {
    const { log, onFollowChange, top, setContentHeight, setTop, append } = setup(false);
    fireEvent.wheel(log, { deltaY: -120 });
    setTop(400);
    fireEvent.scroll(log);
    expect(onFollowChange).toHaveBeenCalledWith(false);

    setContentHeight(1500);
    append(2, "more output\n");
    expect(top()).toBe(400);
  });

  it("stops following when the scrollbar or touch moves the viewport up", () => {
    const { log, onFollowChange, top, setTop } = setup(false);
    setTop(400);
    fireEvent.scroll(log);
    expect(onFollowChange).toHaveBeenCalledWith(false);
    expect(top()).toBe(400);

    // Scrolling back to the bottom re-enables follow.
    onFollowChange.mockClear();
    setTop(700);
    fireEvent.scroll(log);
    expect(onFollowChange).toHaveBeenCalledWith(true);
  });

  it("does not re-pin on scroll growth while text is selected", () => {
    const { log, top, setContentHeight } = setup(true);
    const row = log.querySelector('[data-index="0"]')!;
    const range = document.createRange();
    range.selectNodeContents(row);
    window.getSelection()!.addRange(range);
    const before = top();
    setContentHeight(1500);
    fireEvent.scroll(log);
    expect(top()).toBe(before);
  });
});
