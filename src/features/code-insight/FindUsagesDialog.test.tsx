import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import {
  DEFAULT_FIND_USAGES_OPTIONS,
  FIND_USAGES_OPTIONS_KEY,
  saveFindUsagesOptions,
  useFindUsagesOptions,
} from "./findUsagesOptions";
import { FindUsagesDialog, FindUsagesSettingsOverlay, closeFindUsagesSettings } from "./FindUsagesDialog";
import { UsagesPopup } from "./UsagesPopup";
import { useUsagesOptions, useUsagesPopup } from "./usages";
import { useUsageFileSets } from "./UsageAccessFilter";

beforeEach(() => {
  useFindUsagesOptions.setState(DEFAULT_FIND_USAGES_OPTIONS, true);
  useUsagesOptions.setState({ preview: true, autoscroll: false, openInNewTab: false });
  useUsageFileSets.setState({}, true);
  useProject.setState({ project: null });
  useUsagesPopup.setState({ open: false, loading: false, scope: null, groups: [], note: null });
  localStorage.removeItem(FIND_USAGES_OPTIONS_KEY);
  closeFindUsagesSettings();
});

afterEach(() => {
  closeFindUsagesSettings();
  localStorage.clear();
});

describe("Find Usages Settings dialog", () => {
  it("shows the confirmed options and their defaults", () => {
    render(<FindUsagesDialog initialScope="all" allowLibraries={false} />);
    expect(screen.getByRole("dialog", { name: "Find Usages" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Open results in new tab" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Search for text occurrences" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Skip results tab with one usage" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project Files");
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    expect(screen.queryByRole("option", { name: "Project and Libraries" })).toBeNull();
  });

  it("reflects saved options when opened again", () => {
    saveFindUsagesOptions({ skipSingle: true, searchTextOccurrences: false, scope: "production" });
    useUsagesOptions.setState({ preview: true, autoscroll: false, openInNewTab: true });
    render(<FindUsagesDialog initialScope="production" allowLibraries={false} />);
    expect(screen.getByRole("checkbox", { name: "Open results in new tab" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Search for text occurrences" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Skip results tab with one usage" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project Production Files");
  });

  it("keeps edits local until OK: Cancel and Escape persist nothing", () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <FindUsagesDialog initialScope="all" allowLibraries onApply={onApply} onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Skip results tab with one usage" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for text occurrences" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Open results in new tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Project Test Files" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
    expect(useFindUsagesOptions.getState()).toEqual(DEFAULT_FIND_USAGES_OPTIONS);
    expect(useUsagesOptions.getState().openInNewTab).toBe(false);
    expect(useUsageFileSets.getState()).toEqual({});
    expect(localStorage.getItem(FIND_USAGES_OPTIONS_KEY)).toBeNull();
    unmount();

    const onCloseEscape = vi.fn();
    render(<FindUsagesDialog initialScope="all" allowLibraries onClose={onCloseEscape} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Skip results tab with one usage" }));
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    expect(onCloseEscape).toHaveBeenCalled();
    expect(useFindUsagesOptions.getState().skipSingle).toBe(false);
    expect(localStorage.getItem(FIND_USAGES_OPTIONS_KEY)).toBeNull();
  });

  it("persists all options and applies the chosen scope on OK", () => {
    useProject.setState({ project: { root: "/p" } as never });
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(<FindUsagesDialog initialScope="all" allowLibraries onApply={onApply} onClose={onClose} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Skip results tab with one usage" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for text occurrences" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Open results in new tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Project and Libraries" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    const saved = { skipSingle: true, searchTextOccurrences: true, scope: "libraries" as const };
    expect(useFindUsagesOptions.getState()).toEqual(saved);
    expect(JSON.parse(localStorage.getItem(FIND_USAGES_OPTIONS_KEY)!)).toEqual(saved);
    expect(useUsagesOptions.getState().openInNewTab).toBe(true);
    expect(useUsageFileSets.getState()).toEqual({ "/p": "all" });
    expect(onApply).toHaveBeenCalledWith(saved);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens from the Show Usages popup gear button", () => {
    render(
      <>
        <UsagesPopup />
        <FindUsagesSettingsOverlay />
      </>,
    );
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        groups: [{ path: "/p/a.ts", usages: [{ path: "/p/a.ts", line: 0, col: 0, endCol: 3, text: "foo()" }] }],
        note: null,
        scope: null,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Find Usages Settings" }));
    expect(screen.getByRole("dialog", { name: "Find Usages" })).toBeInTheDocument();
  });
});
