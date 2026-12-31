import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { EditorShownProvider } from "@/workbench/contributions";
import { useContextKeys } from "@/platform/context";
import { PREVIEW_FIND_CURRENT_HIGHLIGHT, PREVIEW_FIND_HIGHLIGHT } from "./highlight";
import { PreviewFind } from "./PreviewFind";

function rangeText(range: AbstractRange): string {
  if (range instanceof Range) return range.toString();
  const live = document.createRange();
  live.setStart(range.startContainer, range.startOffset);
  live.setEnd(range.endContainer, range.endOffset);
  return live.toString();
}

function highlightTexts(name: string): string[] {
  const registry = (globalThis as unknown as { CSS: { highlights: Map<string, Set<AbstractRange>> } }).CSS.highlights;
  const set = registry.get(name);
  return set ? [...set].map(rangeText) : [];
}

function Harness({ shown, previewOnly = true }: { shown: boolean; previewOnly?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <EditorShownProvider value={shown}>
      <div data-pane-id="p1">
        <PreviewFind root={root} shown={shown} previewOnly={previewOnly} />
        <div ref={root} role="document" aria-label="Markdown preview" tabIndex={-1}>
          <p data-y="40">First needle match</p>
          <p data-y="600">Middle filler paragraph</p>
          <p data-y="1200">Second needle match</p>
          <p data-y="2400">Bottom reading position</p>
        </div>
      </div>
    </EditorShownProvider>
  );
}

describe("PreviewFind", () => {
  beforeEach(() => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    useContextKeys.setState({ popupOpen: false });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useContextKeys.setState({}, true);
  });

  function installGeometry(preview: HTMLElement) {
    let scrollTop = 0;
    Object.defineProperty(preview, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, value);
      },
    });
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 300));
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
      const container = this.startContainer;
      const el = container instanceof Element ? container : container.parentElement;
      const y = Number(el?.closest<HTMLElement>("[data-y]")?.dataset.y ?? 0);
      return new DOMRect(0, y - scrollTop, 100, 20);
    });
    return {
      getScrollTop: () => scrollTop,
      setScrollTop: (value: number) => {
        scrollTop = value;
      },
    };
  }

  it("retains the reader's scroll position, match index, and focus across tab switches", () => {
    const { rerender } = render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const geo = installGeometry(preview);

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    expect(field).toHaveFocus();

    fireEvent.change(field, { target: { value: "needle" } });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(highlightTexts(PREVIEW_FIND_CURRENT_HIGHLIGHT)).toEqual(["needle"]);
    expect(highlightTexts(PREVIEW_FIND_HIGHLIGHT)).toEqual(["needle"]);

    // Step to the second match so we verify the active match index is also preserved.
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(geo.getScrollTop()).toBe(1100);

    // Reader clicks into the preview and scrolls somewhere unrelated to any match.
    preview.focus();
    geo.setScrollTop(2400);
    fireEvent.wheel(preview);
    fireEvent.scroll(preview);

    // Switch to another tab and back (`shown` toggles false -> true).
    rerender(<Harness shown={false} />);
    expect(CSS.highlights.has(PREVIEW_FIND_CURRENT_HIGHLIGHT)).toBe(false);
    expect(CSS.highlights.has(PREVIEW_FIND_HIGHLIGHT)).toBe(false);

    rerender(<Harness shown />);
    expect(geo.getScrollTop()).toBe(2400);
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(highlightTexts(PREVIEW_FIND_CURRENT_HIGHLIGHT)).toEqual(["needle"]);
    expect(highlightTexts(PREVIEW_FIND_HIGHLIGHT)).toEqual(["needle"]);
    expect(screen.getByRole("textbox", { name: "Find in Preview" })).not.toHaveFocus();

    // Explicit Next still navigates to the next match from the preserved index (wraps to 1/2).
    fireEvent.click(screen.getByRole("button", { name: "Next Occurrence" }));
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(geo.getScrollTop()).toBe(0);
  });

  it("cancels a pending reveal if the reader scrolls before late-rendered matches arrive", async () => {
    render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const geo = installGeometry(preview);

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    fireEvent.change(field, { target: { value: "late-diagram-label" } });
    expect(screen.getByText("0 results")).toBeInTheDocument();

    geo.setScrollTop(2400);
    fireEvent.wheel(preview);
    fireEvent.scroll(preview);

    const late = document.createElement("p");
    late.dataset.y = "40";
    late.textContent = "late-diagram-label";
    await act(async () => {
      preview.prepend(late);
      await Promise.resolve();
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(geo.getScrollTop()).toBe(2400);
  });

  it("reveals late-rendered matches when the reader has not scrolled", async () => {
    render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const geo = installGeometry(preview);

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    fireEvent.change(field, { target: { value: "late-diagram-label" } });
    expect(screen.getByText("0 results")).toBeInTheDocument();

    const late = document.createElement("p");
    late.dataset.y = "1200";
    late.textContent = "late-diagram-label";
    await act(async () => {
      preview.append(late);
      await Promise.resolve();
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(geo.getScrollTop()).toBe(1100);
  });

  it("keeps the reader's scroll position when closing and reopening Find with the previous query", () => {
    render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const geo = installGeometry(preview);

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    fireEvent.change(field, { target: { value: "needle" } });
    expect(screen.getByText("1/2")).toBeInTheDocument();

    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Find in Preview" })).toBeNull();

    geo.setScrollTop(2400);
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const reopened = screen.getByRole("textbox", { name: "Find in Preview" });
    expect(reopened).toHaveFocus();
    expect(reopened).toHaveValue("needle");
    expect(geo.getScrollTop()).toBe(2400);
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });

  it("still reveals the first match when the query or options change after returning to the tab", () => {
    const { rerender } = render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    const geo = installGeometry(preview);

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    fireEvent.change(field, { target: { value: "needle" } });
    geo.setScrollTop(2400);

    rerender(<Harness shown={false} />);
    rerender(<Harness shown />);
    expect(geo.getScrollTop()).toBe(2400);

    act(() => {
      fireEvent.change(screen.getByRole("textbox", { name: "Find in Preview" }), { target: { value: "Middle" } });
    });
    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(geo.getScrollTop()).toBe(500);
  });

  it("registers StaticRanges in CSS.highlights and reuses the preview text index across keystrokes", () => {
    render(<Harness shown />);
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    installGeometry(preview);
    const scan = vi.spyOn(preview, "querySelectorAll");

    preview.focus();
    fireEvent.keyDown(preview, { key: "f", metaKey: true });
    const field = screen.getByRole("textbox", { name: "Find in Preview" });
    fireEvent.change(field, { target: { value: "n" } });
    fireEvent.change(field, { target: { value: "ne" } });
    fireEvent.change(field, { target: { value: "needle" } });

    expect(scan).toHaveBeenCalledTimes(1);
    const registry = (globalThis as unknown as { CSS: { highlights: Map<string, Set<AbstractRange>> } }).CSS.highlights;
    for (const r of registry.get(PREVIEW_FIND_HIGHLIGHT) ?? []) {
      expect(r).toBeInstanceOf(StaticRange);
    }
  });
});
