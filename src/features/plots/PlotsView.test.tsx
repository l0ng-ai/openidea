import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { PlotsView } from "./PlotsView";
import { addPlot, clearPlots, usePlots } from "./store";

vi.mock("@/features/viewers/ImageViewer", () => ({
  ImageViewer: ({ input }: { input: { path: string } }) => <div data-testid="viewer">{input.path}</div>,
}));
vi.spyOn(commands, "fsReadImage").mockResolvedValue({ status: "ok", data: "data:image/png;base64," });
vi.spyOn(commands, "plotsDelete").mockResolvedValue({ status: "ok", data: null });

const scrolled: string[] = [];
const thumbnail = (n: number) => screen.getByRole("option", { name: `Plot ${n}` });
const selected = () => usePlots.getState().selected;

describe("Plots thumbnails", () => {
  const original = Element.prototype.scrollIntoView;
  beforeEach(() => {
    clearPlots();
    scrolled.length = 0;
    // jsdom has no layout: record which thumbnail is brought into view.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute("aria-label") ?? "");
    };
    ["/p/a.png", "/p/b.png", "/p/c.png"].forEach(addPlot);
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = original;
  });

  it("moves the selection with the arrow keys and stops at the ends", () => {
    render(<PlotsView />);
    act(() => usePlots.setState({ selected: "/p/a.png" }));
    thumbnail(1).focus();
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(selected()).toBe("/p/b.png");
    expect(document.activeElement).toBe(thumbnail(2));
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(selected()).toBe("/p/c.png");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(selected()).toBe("/p/b.png");
    expect(screen.getByTestId("viewer").textContent).toBe("/p/b.png");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(selected()).toBe("/p/a.png");
    expect(document.activeElement).toBe(thumbnail(1));
  });

  it("jumps to the first and last figure with Home/End and Page Up/Down", () => {
    render(<PlotsView />);
    const list = screen.getByRole("listbox");
    thumbnail(3).focus();
    fireEvent.keyDown(list, { key: "Home" });
    expect(selected()).toBe("/p/a.png");
    expect(document.activeElement).toBe(thumbnail(1));
    fireEvent.keyDown(list, { key: "End" });
    expect(selected()).toBe("/p/c.png");
    expect(document.activeElement).toBe(thumbnail(3));
    fireEvent.keyDown(list, { key: "PageUp" });
    expect(selected()).toBe("/p/a.png");
    fireEvent.keyDown(list, { key: "PageDown" });
    expect(selected()).toBe("/p/c.png");
  });

  it("leaves other keys and modified arrows alone", () => {
    render(<PlotsView />);
    const list = screen.getByRole("listbox");
    for (const init of [{ key: "ArrowUp", altKey: true }, { key: "ArrowUp", metaKey: true }, { key: "a" }]) {
      const event = fireEvent.keyDown(list, init);
      expect(event).toBe(true);
    }
    expect(selected()).toBe("/p/c.png");
    expect(fireEvent.keyDown(list, { key: "ArrowUp" })).toBe(false);
  });

  it("keeps a single tab stop on the selected thumbnail", () => {
    render(<PlotsView />);
    expect([1, 2, 3].map((n) => thumbnail(n).tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.click(thumbnail(1));
    expect([1, 2, 3].map((n) => thumbnail(n).tabIndex)).toEqual([0, -1, -1]);
    // No (or a stale) selection still leaves the column reachable with Tab.
    act(() => usePlots.setState({ selected: "/p/gone.png" }));
    expect([1, 2, 3].map((n) => thumbnail(n).tabIndex)).toEqual([0, -1, -1]);
    act(() => usePlots.setState({ selected: null }));
    expect([1, 2, 3].map((n) => thumbnail(n).tabIndex)).toEqual([0, -1, -1]);
  });

  it("moves focus to a new figure only while focus is in the column", () => {
    render(<PlotsView />);
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus();
    act(() => void addPlot("/p/d.png"));
    expect(document.activeElement).toBe(outside);
    thumbnail(4).focus();
    act(() => void addPlot("/p/e.png"));
    expect(document.activeElement).toBe(thumbnail(5));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowUp" });
    expect(selected()).toBe("/p/d.png");
    expect(document.activeElement).toBe(thumbnail(4));
    outside.remove();
  });

  it("brings the selected thumbnail into view, also when a new figure arrives", () => {
    render(<PlotsView />);
    expect(scrolled).toEqual(["Plot 3"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Home" });
    expect(scrolled).toEqual(["Plot 3", "Plot 1"]);
    act(() => void addPlot("/p/d.png"));
    expect(scrolled).toEqual(["Plot 3", "Plot 1", "Plot 4"]);
  });
});
