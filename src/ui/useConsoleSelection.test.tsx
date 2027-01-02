import { act, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { PopupDocument } from "./popupDocument";
import { useConsoleSelection } from "./useConsoleSelection";

const viewport = { startIndex: 100, endIndex: 110, overscan: 2, count: 500 };

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

function setup() {
  const host = document.createElement("div");
  document.body.append(host);
  const rows = [5, 6, 7].map((index) => {
    const row = document.createElement("div");
    row.dataset.index = String(index);
    row.textContent = `output ${index}`;
    host.append(row);
    return row;
  });
  const ref = { current: host };
  const pause = vi.fn();
  const hook = renderHook(({ pause }) => useConsoleSelection(ref, pause), { initialProps: { pause } });
  const select = (backward = false) => {
    act(() => {
      const [anchor, focus] = backward ? [rows[2]!, rows[0]!] : [rows[0]!, rows[2]!];
      window.getSelection()!.setBaseAndExtent(anchor.firstChild!, 1, focus.firstChild!, 3);
      document.dispatchEvent(new Event("selectionchange"));
    });
  };
  return { ...hook, host, rows, pause, select };
}

describe("console selection retention", () => {
  it("follows the selection of a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const host = doc.body.appendChild(doc.createElement("div"));
    const rows = [5, 6, 7].map((index) => {
      const row = host.appendChild(doc.createElement("div"));
      row.dataset.index = String(index);
      row.textContent = `output ${index}`;
      return row;
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PopupDocument.Provider value={doc}>{children}</PopupDocument.Provider>
    );
    const { result } = renderHook(() => useConsoleSelection({ current: host }, () => {}), { wrapper });
    act(() => {
      doc.getSelection()!.setBaseAndExtent(rows[0]!.firstChild!, 1, rows[2]!.firstChild!, 3);
      doc.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.rangeExtractor(viewport).slice(0, 3)).toEqual([5, 6, 7]);
  });

  it("drops the rows a selection pinned when the console moves into a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const host = document.body.appendChild(document.createElement("div"));
    const rows = [5, 6, 7].map((index) => {
      const row = host.appendChild(document.createElement("div"));
      row.dataset.index = String(index);
      row.textContent = `output ${index}`;
      return row;
    });
    let owner: Document = document;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PopupDocument.Provider value={owner}>{children}</PopupDocument.Provider>
    );
    const { result, rerender } = renderHook(() => useConsoleSelection({ current: host }, () => {}), { wrapper });
    act(() => {
      window.getSelection()!.setBaseAndExtent(rows[0]!.firstChild!, 1, rows[2]!.firstChild!, 3);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.rangeExtractor(viewport)).toContain(5);
    doc.body.append(host);
    owner = doc;
    rerender();
    expect(result.current.rangeExtractor(viewport)).not.toContain(5);
  });

  it("forgets a keyboard selection when the console moves into a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const host = document.body.appendChild(document.createElement("div"));
    let owner: Document = document;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PopupDocument.Provider value={owner}>{children}</PopupDocument.Provider>
    );
    const { result, rerender } = renderHook(() => useConsoleSelection({ current: host }, () => {}), { wrapper });
    result.current.markKeyboardSelection();
    expect(result.current.keyboardSelection()).toBe(true);
    owner = frame.contentDocument!;
    owner.body.append(host);
    rerender();
    expect(result.current.keyboardSelection()).toBe(false);
  });

  it("does not bring back an earlier selection when the console docks again", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const host = document.body.appendChild(document.createElement("div"));
    const rows = [5, 6, 7].map((index) => {
      const row = host.appendChild(document.createElement("div"));
      row.dataset.index = String(index);
      row.textContent = `output ${index}`;
      return row;
    });
    let owner: Document = document;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <PopupDocument.Provider value={owner}>{children}</PopupDocument.Provider>
    );
    const { result, rerender } = renderHook(() => useConsoleSelection({ current: host }, () => {}), { wrapper });
    act(() => {
      result.current.markKeyboardSelection();
      window.getSelection()!.setBaseAndExtent(rows[0]!.firstChild!, 1, rows[2]!.firstChild!, 3);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.selecting).toBe(true);
    // Detach, select nothing there, dock again.
    owner = frame.contentDocument!;
    owner.body.append(host);
    rerender();
    owner = document;
    document.body.append(host);
    rerender();
    expect(result.current.selecting).toBe(false);
    expect(result.current.keyboardSelection()).toBe(false);
    expect(result.current.rangeExtractor(viewport)).not.toContain(5);
  });

  it.each([false, true])("keeps the full selected interval mounted (backward=%s)", (backward) => {
    const { result, select, pause } = setup();
    select(backward);
    const indices = result.current.rangeExtractor(viewport);
    expect(indices.slice(0, 3)).toEqual([5, 6, 7]);
    expect(indices).not.toContain(50);
    expect(indices).toContain(100);
    expect(pause).toHaveBeenCalled();
  });

  it("renders the intervening text when dragging beyond the viewport", () => {
    const { result, rows, select } = setup();
    fireEvent.mouseDown(rows[0]!, { button: 0 });
    select();
    const indices = result.current.rangeExtractor(viewport);
    expect(indices[0]).toBe(5);
    expect(indices).toHaveLength(108);
    fireEvent.mouseUp(document);
    expect(result.current.rangeExtractor(viewport)).not.toContain(50);
    expect(result.current.rangeExtractor(viewport)).toContain(5);
  });

  it("releases pinned rows when the selection is cleared or moved outside the console", () => {
    const { result, select } = setup();
    select();
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.selecting).toBe(false);
    expect(result.current.rangeExtractor(viewport)[0]).toBe(98);
    select();
    const other = document.createTextNode("other output");
    document.body.append(other);
    act(() => {
      window.getSelection()!.setBaseAndExtent(other, 0, other, 5);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.selecting).toBe(false);
    expect(result.current.rangeExtractor(viewport)[0]).toBe(98);
  });

  it("keeps a drag active when incoming output rerenders the parent", () => {
    const { result, rows, select, rerender } = setup();
    fireEvent.mouseDown(rows[0]!, { button: 0 });
    const pause = vi.fn();
    rerender({ pause });
    select();
    expect(result.current.rangeExtractor(viewport)).toContain(50);
    expect(pause).toHaveBeenCalled();
  });

  it("pins the anchor of a keyboard jump before selectionchange reaches the console", () => {
    const { result } = setup();
    act(() => result.current.markKeyboardSelection({ anchor: 205, focus: 0 }));
    const indices = result.current.rangeExtractor({ ...viewport, startIndex: 0, endIndex: 10 });
    expect(indices).toContain(205);
    expect(indices).not.toContain(204);
  });

  it("keeps only the ends of a keyboard selection mounted", () => {
    const { result, select } = setup();
    result.current.markKeyboardSelection();
    select();
    const indices = result.current.rangeExtractor({ ...viewport, startIndex: 300, endIndex: 310 });
    expect(indices.slice(0, 2)).toEqual([5, 7]);
    expect(indices).not.toContain(6);
    expect(result.current.selecting).toBe(true);
    expect(result.current.keyboardSelection()).toBe(true);
  });

  it("keeps the caret's row mounted without counting it as a selection", () => {
    const { result, rows, pause } = setup();
    act(() => {
      window.getSelection()!.collapse(rows[1]!.firstChild!, 2);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.rangeExtractor(viewport)[0]).toBe(6);
    expect(result.current.selecting).toBe(false);
    expect(pause).not.toHaveBeenCalled();
  });

  it("does not pin rows or pause output for a context click", () => {
    const { result, rows, pause } = setup();
    fireEvent.mouseDown(rows[0]!, { button: 2 });
    expect(result.current.selecting).toBe(false);
    expect(pause).not.toHaveBeenCalled();
  });

  it("keeps the drag anchor pinned and pulls focus back inside when focus escapes during an edge drag", () => {
    const { result, host, rows } = setup();
    host.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 100,
        right: 300,
        bottom: 300,
        width: 300,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;
    const external = document.createElement("span");
    external.textContent = "External toast";
    document.body.append(external);

    fireEvent.mouseDown(rows[0]!, { button: 0, clientX: 20, clientY: 120 });
    act(() => {
      window.getSelection()!.collapse(rows[0]!.firstChild!, 1);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const outsideMove = new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 20, clientY: 340 });
    act(() => {
      document.dispatchEvent(outsideMove);
    });
    expect(outsideMove.defaultPrevented).toBe(true);

    // Simulate WebKit jumping focusNode to a selectable element outside the console mid-drag.
    act(() => {
      window.getSelection()!.setBaseAndExtent(rows[0]!.firstChild!, 1, external.firstChild!, 5);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(result.current.rangeExtractor(viewport)).toContain(5);
    expect(result.current.rangeExtractor(viewport)).toContain(50);
    expect(host.contains(window.getSelection()!.focusNode)).toBe(true);

    // Even if focus escapes right before mouseup, mouseup clamps it back inside `[data-index]`.
    act(() => {
      window.getSelection()!.setBaseAndExtent(rows[0]!.firstChild!, 1, external.firstChild!, 5);
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: 20, clientY: 340 }));
    });
    expect(window.getSelection()!.anchorNode).toBe(rows[0]!.firstChild);
    expect(window.getSelection()!.focusNode).toBe(rows[2]!.firstChild);
    expect(result.current.rangeExtractor(viewport).slice(0, 3)).toEqual([5, 6, 7]);
  });

  it("restores the selection from the pinned anchor if both endpoints escape into another pane mid-drag", () => {
    const { result, host, rows } = setup();
    host.tabIndex = 0;
    host.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 100,
        right: 300,
        bottom: 300,
        width: 300,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;
    const editor = document.createElement("div");
    editor.tabIndex = 0;
    editor.textContent = "editor line";
    document.body.append(editor);

    host.focus();
    fireEvent.mouseDown(rows[2]!, { button: 0, clientX: 20, clientY: 280 });
    act(() => {
      window.getSelection()!.collapse(rows[2]!.firstChild!, 4);
      document.dispatchEvent(new Event("selectionchange"));
      document.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 20, clientY: 40 }),
      );
    });
    act(() => {
      editor.focus();
      window.getSelection()!.setBaseAndExtent(editor.firstChild!, 0, editor.firstChild!, 6);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.activeElement).toBe(host);
    expect(result.current.rangeExtractor(viewport)).toContain(7);
    expect(window.getSelection()!.anchorNode).toBe(rows[2]!.firstChild);
    expect(window.getSelection()!.focusNode).toBe(rows[0]!.firstChild);
    expect(window.getSelection()!.focusOffset).toBe(0);
  });

  it("excludes scrollbars and padding when probing caretRangeFromPoint during edge drags", () => {
    const { host, rows } = setup();
    host.style.padding = "6px 10px";
    host.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 100,
        right: 310,
        bottom: 300,
        width: 300,
        height: 200,
        x: 10,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;
    // 10px vertical scrollbar (clientWidth = 290) and 10px horizontal scrollbar (clientHeight = 190).
    Object.defineProperty(host, "clientWidth", { configurable: true, value: 290 });
    Object.defineProperty(host, "clientHeight", { configurable: true, value: 190 });
    Object.defineProperty(host, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(host, "scrollTop", { configurable: true, writable: true, value: 200 });

    const points: Array<{ x: number; y: number }> = [];
    const prevCaretRange = document.caretRangeFromPoint;
    document.caretRangeFromPoint = (x: number, y: number) => {
      points.push({ x, y });
      const range = document.createRange();
      range.setStart(rows[2]!.firstChild!, 3);
      range.collapse(true);
      return range;
    };
    try {
      fireEvent.mouseDown(rows[0]!, { button: 0, clientX: 50, clientY: 120 });
      act(() => {
        window.getSelection()!.collapse(rows[0]!.firstChild!, 0);
        document.dispatchEvent(new Event("selectionchange"));
        // Drag past both right (over vertical scrollbar) and bottom (over horizontal scrollbar).
        document.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 350, clientY: 340 }),
        );
      });
      // Client box is x: 10..300, y: 100..290; padded content box is x: 20..290, y: 106..284.
      expect(points.length).toBeGreaterThan(0);
      expect(points[0]!.x).toBeLessThanOrEqual(289);
      expect(points[0]!.y).toBeLessThanOrEqual(283);
      expect(window.getSelection()!.focusNode).toBe(rows[2]!.firstChild);
      expect(window.getSelection()!.focusOffset).toBe(3);
    } finally {
      document.caretRangeFromPoint = prevCaretRange;
    }
  });

  it("ignores scrollbar clicks and pins the nearest row when starting a drag in console padding", () => {
    const { result, host, rows, pause } = setup();
    host.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 100,
        right: 300,
        bottom: 300,
        width: 300,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;
    Object.defineProperty(host, "clientWidth", { configurable: true, value: 290 });
    Object.defineProperty(host, "clientHeight", { configurable: true, value: 190 });
    rows.forEach((row, i) => {
      const top = 104 + i * 20;
      row.getBoundingClientRect = () =>
        ({
          left: 0,
          top,
          right: 290,
          bottom: top + 20,
          width: 290,
          height: 20,
          x: 0,
          y: top,
          toJSON: () => {},
        }) as DOMRect;
    });

    // Clicking on vertical or horizontal scrollbar must not start dragging.
    fireEvent.mouseDown(host, { button: 0, clientX: 295, clientY: 150 });
    fireEvent.mouseDown(host, { button: 0, clientX: 50, clientY: 295 });
    expect(result.current.selecting).toBe(false);
    expect(pause).not.toHaveBeenCalled();

    // Clicking in the 4px top padding inside the client box pins the nearest row (row 5).
    fireEvent.mouseDown(host, { button: 0, clientX: 50, clientY: 101 });
    expect(result.current.selecting).toBe(true);
    expect(result.current.rangeExtractor(viewport)).toContain(5);
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.mouseUp(document);
  });

  it("auto-scrolls when holding a drag past the bottom edge without native scroll events", () => {
    const { host, rows } = setup();
    host.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 100,
        right: 300,
        bottom: 300,
        width: 300,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => {},
      }) as DOMRect;
    Object.defineProperty(host, "clientWidth", { configurable: true, value: 290 });
    Object.defineProperty(host, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(host, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(host, "scrollTop", { configurable: true, writable: true, value: 0 });

    const frames: FrameRequestCallback[] = [];
    const prevRaf = window.requestAnimationFrame;
    const prevCancel = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => frames.push(cb);
    window.cancelAnimationFrame = () => {
      frames.length = 0;
    };
    try {
      fireEvent.mouseDown(rows[0]!, { button: 0, clientX: 20, clientY: 120 });
      act(() => {
        window.getSelection()!.collapse(rows[0]!.firstChild!, 0);
        document.dispatchEvent(new Event("selectionchange"));
        document.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 20, clientY: 360 }),
        );
      });
      expect(frames.length).toBe(1);
      act(() => {
        frames.shift()!(1000);
      });
      expect(host.scrollTop).toBeGreaterThan(0);
      expect(window.getSelection()!.focusNode).toBe(rows[2]!.firstChild);

      fireEvent.mouseUp(document);
      expect(frames.length).toBe(0);
    } finally {
      window.requestAnimationFrame = prevRaf;
      window.cancelAnimationFrame = prevCancel;
    }
  });
});
