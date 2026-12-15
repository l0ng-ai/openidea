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
});
