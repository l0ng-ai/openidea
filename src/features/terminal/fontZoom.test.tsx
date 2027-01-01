import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { TerminalFontZoomIndicator } from "./TerminalFontZoomIndicator";
import { getSession, newTab, syncTerminalProject, unbindTerminals } from "./store";

describe("TerminalFontZoomIndicator", () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    useProject.setState({ settings: { terminal: { useEditorFont: false, fontSize: 14 } } } as never);
    syncTerminalProject("/term-zoom-ui");
  });

  afterEach(() => {
    cleanup();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    syncTerminalProject(null);
    unbindTerminals();
    useProject.setState({ settings: null });
  });

  it("shows on zoom, opens Tools › Terminal#font, deduplicates across panes, and resets", () => {
    const openedSettings = vi.fn();
    disposers.push(
      registerActions([{ id: "file.settings", title: "Settings", run: ({ arg }) => openedSettings(arg) }]),
    );

    const tabA = newTab("/term-zoom-ui");
    const tabB = newTab("/term-zoom-ui");
    const sessionA = getSession(tabA.session)!;
    const sessionB = getSession(tabB.session)!;

    render(
      <>
        <div data-testid="pane-a">
          <TerminalFontZoomIndicator session={sessionA} />
        </div>
        <div data-testid="pane-b">
          <TerminalFontZoomIndicator session={sessionB} />
        </div>
      </>,
    );

    expect(screen.queryByRole("group", { name: "Terminal font size" })).toBeNull();

    act(() => sessionA.stepFontSize(2));
    const indicator = screen.getByRole("group", { name: "Terminal font size" });
    expect(indicator.textContent).toContain("16 px");

    // Zooming a second split terminal dismisses the first pane's indicator.
    act(() => sessionB.stepFontSize(1));
    const allIndicators = screen.getAllByRole("group", { name: "Terminal font size" });
    expect(allIndicators).toHaveLength(1);
    expect(allIndicators[0]!.textContent).toContain("15 px");

    fireEvent.click(screen.getByRole("button", { name: "Open Terminal Settings" }));
    expect(openedSettings).toHaveBeenCalledWith("tools.terminal#font");
    expect(screen.queryByRole("group", { name: "Terminal font size" })).toBeNull();

    act(() => sessionB.stepFontSize(1));
    expect(screen.getByRole("group", { name: "Terminal font size" }).textContent).toContain("16 px");

    fireEvent.click(screen.getByRole("button", { name: "Reset Font Size" }));
    expect(sessionB.term.options.fontSize).toBe(14);
    expect(screen.queryByRole("group", { name: "Terminal font size" })).toBeNull();
  });
});
