import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TOOLTIP_DELAY, TooltipHost, tooltipAttrs } from "./Tooltip";
import styles from "./Tooltip.module.css";

describe("tooltipAttrs", () => {
  it("returns empty object when text is missing", () => {
    expect(tooltipAttrs(undefined)).toEqual({});
    expect(tooltipAttrs("")).toEqual({});
  });

  it("sets data-tooltip and optional shortcut", () => {
    expect(tooltipAttrs("Close Tab")).toEqual({ "data-tooltip": "Close Tab" });
    expect(tooltipAttrs("Save All", "Ctrl+S")).toEqual({
      "data-tooltip": "Save All",
      "data-tooltip-shortcut": "Ctrl+S",
    });
  });
});

describe("TooltipHost", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows tooltip text with styles.text class and shortcut after delay", async () => {
    render(
      <div>
        <TooltipHost />
        <button type="button" {...tooltipAttrs("d:/project/src/main.rs", "Ctrl+Shift+S")}>
          Tab
        </button>
      </div>,
    );

    const button = screen.getByRole("button", { name: "Tab" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.pointerOver(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY);
    });

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(tooltip).toHaveClass(styles.tooltip!);

    const textSpan = tooltip.querySelector(`.${styles.text!}`);
    expect(textSpan).toBeInTheDocument();
    expect(textSpan?.textContent).toBe("d:/project/src/main.rs");

    const shortcutSpan = tooltip.querySelector(`.${styles.shortcut!}`);
    expect(shortcutSpan).toBeInTheDocument();
    expect(shortcutSpan?.textContent).toBe("Ctrl+Shift+S");

    // Pointer out hides the tooltip
    fireEvent.pointerOut(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("refreshes an already visible tooltip when an asynchronous preview arrives", async () => {
    const view = (text: string) => (
      <>
        <TooltipHost />
        <button type="button" {...tooltipAttrs(text)}>
          Run
        </button>
      </>
    );
    const { rerender } = render(view("Checking…"));
    const button = screen.getByRole("button");
    fireEvent.pointerOver(button);
    act(() => vi.advanceTimersByTime(TOOLTIP_DELAY));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Checking…");
    await act(async () => rerender(view("Air is enabled. worker.toml")));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Air is enabled. worker.toml");
    fireEvent.pointerOut(button);
    await act(async () => rerender(view("Checking…")));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it.each(["left", "right", undefined, "invalid"])("keeps dismissal behavior for %s tooltips", (stripe) => {
    render(
      <>
        <TooltipHost />
        <button type="button" data-tooltip-stripe={stripe} {...tooltipAttrs("Project", "⌘1", true)}>
          Project
        </button>
      </>,
    );
    const button = screen.getByRole("button");
    for (const dismiss of [
      () => fireEvent.pointerOut(button),
      () => fireEvent.pointerDown(button),
      () => fireEvent.keyDown(button, { key: "Escape" }),
      () => fireEvent.scroll(document),
      () => fireEvent.wheel(document),
      () => fireEvent.blur(window),
    ]) {
      fireEvent.pointerOver(button);
      act(() => vi.advanceTimersByTime(TOOLTIP_DELAY));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.classList.contains(styles.stripe!)).toBe(stripe === "left" || stripe === "right");
      dismiss();
      expect(screen.queryByRole("tooltip")).toBeNull();
    }
  });
});

describe("TooltipHost on cut-off text", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  /** jsdom lays nothing out: give `el` the widths a browser would. */
  const widths = (el: HTMLElement, scroll: number, client: number) => {
    Object.defineProperty(el, "scrollWidth", { configurable: true, value: scroll });
    Object.defineProperty(el, "clientWidth", { configurable: true, value: client });
  };

  const hover = (el: Element) => {
    fireEvent.pointerOver(el);
    act(() => {
      vi.advanceTimersByTime(TOOLTIP_DELAY);
    });
    return screen.queryByRole("tooltip")?.textContent ?? null;
  };

  it("shows the whole text only while it is cut off", () => {
    render(
      <>
        <TooltipHost />
        <div style={{ textOverflow: "ellipsis", overflow: "hidden" }} data-testid="row">
          <span>origin/feature/REQ-126-明细汇总多选</span>
        </div>
      </>,
    );
    const row = screen.getByTestId("row");
    widths(row, 300, 120);
    expect(hover(row.firstElementChild!)).toBe("origin/feature/REQ-126-明细汇总多选");
    fireEvent.pointerOut(row);

    widths(row, 120, 120);
    expect(hover(row.firstElementChild!)).toBeNull();
  });

  it("leaves text with a title alone, and text without an ellipsis; adds its own tooltip beside it", () => {
    render(
      <>
        <TooltipHost />
        <div style={{ textOverflow: "ellipsis" }} title="native" data-testid="titled">
          long name
        </div>
        <div style={{ textOverflow: "ellipsis" }} data-no-tooltip="" data-testid="opted-out">
          long name
        </div>
        <div style={{ textOverflow: "clip" }} data-testid="clipped">
          long name
        </div>
        <div style={{ textOverflow: "ellipsis" }} data-testid="own" {...tooltipAttrs("Own tooltip", undefined, true)}>
          long name
        </div>
      </>,
    );
    for (const id of ["titled", "opted-out", "clipped", "own"]) widths(screen.getByTestId(id), 300, 120);
    expect(hover(screen.getByTestId("titled"))).toBeNull();
    expect(hover(screen.getByTestId("opted-out"))).toBeNull();
    expect(hover(screen.getByTestId("clipped"))).toBeNull();
    expect(hover(screen.getByTestId("own"))).toBe("long nameOwn tooltip");
  });
});

it("shows a tab's cut-off title whole, with the tab's own tooltip beside it", () => {
  vi.useFakeTimers();
  render(
    <>
      <TooltipHost />
      <div role="tab" {...tooltipAttrs("/repo/src/history/PscPrinted.js", undefined, true)}>
        <span style={{ textOverflow: "ellipsis" }} data-testid="label">
          历史记录: PscPrinted.js
        </span>
      </div>
    </>,
  );
  const label = screen.getByTestId("label");
  Object.defineProperty(label, "scrollWidth", { configurable: true, value: 300 });
  Object.defineProperty(label, "clientWidth", { configurable: true, value: 100 });
  fireEvent.pointerOver(label);
  act(() => {
    vi.advanceTimersByTime(TOOLTIP_DELAY);
  });
  const tip = screen.getByRole("tooltip");
  expect(tip.textContent).toBe("历史记录: PscPrinted.js/repo/src/history/PscPrinted.js");
  expect(tip).toHaveClass(styles.withNote!);
  expect(tip.querySelector(`.${styles.note!}`)?.textContent).toBe("/repo/src/history/PscPrinted.js");
  expect(tip.querySelector(`.${styles.shortcut!}`)).toBeNull();
  cleanup();
  vi.useRealTimers();
});

it("respects data-no-tooltip on a tooltip owner so truncated children show only the owner's own tooltip", () => {
  vi.useFakeTimers();
  render(
    <>
      <TooltipHost />
      <button
        type="button"
        data-no-tooltip=""
        {...tooltipAttrs("CPU 1.8% · Memory 2.4 GB / 56 GB · RTT 128 ms", undefined, true)}
      >
        <span style={{ textOverflow: "ellipsis" }} data-testid="pill-text">
          1.8% · 2.4G
        </span>
      </button>
    </>,
  );
  const pillText = screen.getByTestId("pill-text");
  Object.defineProperty(pillText, "scrollWidth", { configurable: true, value: 120 });
  Object.defineProperty(pillText, "clientWidth", { configurable: true, value: 60 });
  fireEvent.pointerOver(pillText);
  act(() => {
    vi.advanceTimersByTime(TOOLTIP_DELAY);
  });
  const tip = screen.getByRole("tooltip");
  expect(tip.textContent).toBe("CPU 1.8% · Memory 2.4 GB / 56 GB · RTT 128 ms");
  expect(tip.querySelector(`.${styles.note!}`)).toBeNull();
  cleanup();
  vi.useRealTimers();
});

describe("rows cut off by their panel", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function row(contentRight: number) {
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 10, y: 0, width: contentRight - 10, height: 20 }),
    );
    render(
      <div>
        <TooltipHost />
        <div data-testid="panel" style={{ overflowX: "auto" }}>
          <span data-tooltip-clipped="src/views/Orders/index.vue">
            <span {...tooltipAttrs("Modified")}>index.vue</span>
            <span>src/views/Orders</span>
          </span>
        </div>
      </div>,
    );
    const panel = screen.getByTestId("panel");
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 400 }));
    Object.defineProperty(panel, "clientWidth", { value: 200 });
  }

  it("shows the row's whole text over any part of a cut-off row", () => {
    row(320);
    fireEvent.pointerOver(screen.getByText("src/views/Orders"));
    act(() => void vi.advanceTimersByTime(TOOLTIP_DELAY));
    expect(screen.getByRole("tooltip").textContent).toBe("src/views/Orders/index.vue");
  });

  it("keeps a part's own tooltip while the row fits", () => {
    row(180);
    fireEvent.pointerOver(screen.getByText("src/views/Orders"));
    act(() => void vi.advanceTimersByTime(TOOLTIP_DELAY));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerOver(screen.getByText("index.vue"));
    act(() => void vi.advanceTimersByTime(TOOLTIP_DELAY));
    expect(screen.getByRole("tooltip").textContent).toBe("Modified");
  });
});

it("replaces a parent row's tooltip with an inner control's tooltip so only one is shown", () => {
  vi.useFakeTimers();
  render(
    <>
      <TooltipHost />
      <div data-testid="row" {...tooltipAttrs("openidea_server · PID 417", undefined, true)}>
        <span>rustc</span>
        <button type="button" title="" {...tooltipAttrs("End Process rustc (PID 417)", undefined, true)}>
          End
        </button>
      </div>
    </>,
  );

  const row = screen.getByTestId("row");
  const button = screen.getByRole("button", { name: "End" });

  fireEvent.pointerOver(row);
  act(() => vi.advanceTimersByTime(TOOLTIP_DELAY));
  expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  expect(screen.getByRole("tooltip").textContent).toBe("openidea_server · PID 417");

  // Moving onto the inner button immediately replaces the row tooltip rather than stacking a second one.
  fireEvent.pointerOut(row, { relatedTarget: button });
  fireEvent.pointerOver(button);
  expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  expect(screen.getByRole("tooltip").textContent).toBe("End Process rustc (PID 417)");

  // Moving back onto the row restores the row tooltip via the warm transition.
  fireEvent.pointerOut(button, { relatedTarget: row });
  fireEvent.pointerOver(row);
  act(() => vi.advanceTimersByTime(0));
  expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  expect(screen.getByRole("tooltip").textContent).toBe("openidea_server · PID 417");

  cleanup();
  vi.useRealTimers();
});
