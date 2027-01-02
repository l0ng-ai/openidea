import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ipc from "@/platform/ipc";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { _resetInstalledBrowsersForTests } from "@/platform/webBrowsers";
import { DEFAULT_WEB_SETTINGS, updateWebSettings, useWebSettings, WEB_SETTINGS_KEY } from "@/platform/webSettings";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { applySettings, closeSettings, openSettings, resetPage, useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { pageLabels } from "../pages/registry";
import { TOOLS_PAGES } from "../pages/tools";

const PAGE = TOOLS_PAGES.find((p) => p.id === "tools.webBrowsers")!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();

beforeEach(() => {
  localStorage.clear();
  _resetInstalledBrowsersForTests();
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
  openSettings(PAGE.id);
});

afterEach(() => {
  cleanup();
  closeSettings();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
  localStorage.clear();
  _resetInstalledBrowsersForTests();
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
  vi.restoreAllMocks();
});

function mount() {
  return render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const checkbox = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Show browser popup in the editor" });

describe("Web Browsers and Preview settings", () => {
  it("shows Default browser and the browser popup checkbox in Tools and indexes them for search", () => {
    mount();
    expect(PAGE.group).toBe("Tools");
    expect(PAGE.title).toBe("Web Browsers and Preview");
    expect(PAGE.projectScope).toBeFalsy();
    expect(checkbox().checked).toBe(true);
    expect(screen.getByRole("button", { name: "Default browser" })).toBeTruthy();
    expect(pageLabels(PAGE.id)).toContain("Default browser");
    expect(pageLabels(PAGE.id)).toContain("Show browser popup in the editor");
    expect(pageLabels(PAGE.id)).toEqual(expect.arrayContaining(["floating browser bar", "preview button"]));
  });

  it("stages the popup toggle and saves it globally on Apply", async () => {
    mount();
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    expect(useWebSettings.getState().showBrowserPopup).toBe(true);
    expect(localStorage.getItem(WEB_SETTINGS_KEY)).toBeNull();

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useWebSettings.getState().showBrowserPopup).toBe(false);
    expect(JSON.parse(localStorage.getItem(WEB_SETTINGS_KEY)!)).toEqual({
      showBrowserPopup: false,
      defaultBrowser: { mode: "system" },
    });
    expect(checkbox().checked).toBe(false);
    expect(useSettingsDialog.getState().stagedExternal).toEqual({});
  });

  it("lets the user pick a detected browser or custom executable path and applies it globally", async () => {
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc.commands, "webBrowsers").mockResolvedValue({
      status: "ok",
      data: [
        { id: "chrome", name: "Chrome", executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
        { id: "firefox", name: "Firefox", executable: "/Applications/Firefox.app/Contents/MacOS/firefox" },
      ],
    });

    mount();
    const select = screen.getByRole("button", { name: "Default browser" });
    await waitFor(() => expect(ipc.commands.webBrowsers).toHaveBeenCalledTimes(1));

    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: /Chrome/ }));
    expect(useWebSettings.getState().defaultBrowser).toEqual({ mode: "system" });

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useWebSettings.getState().defaultBrowser).toEqual({ mode: "detected", browserId: "chrome" });

    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "Custom path" }));
    const pathInput = screen.getByLabelText<HTMLInputElement>("Browser executable");
    fireEvent.change(pathInput, { target: { value: "/Applications/Arc.app" } });

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useWebSettings.getState().defaultBrowser).toEqual({
      mode: "custom",
      customPath: "/Applications/Arc.app",
    });
  });

  it("keeps a saved but missing browser visible with a not installed indicator", async () => {
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc.commands, "webBrowsers").mockResolvedValue({
      status: "ok",
      data: [{ id: "chrome", name: "Chrome", executable: "/usr/bin/google-chrome" }],
    });
    updateWebSettings({ defaultBrowser: { mode: "detected", browserId: "edge" } });

    mount();
    await waitFor(() => expect(ipc.commands.webBrowsers).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Default browser" }).textContent).toContain("Edge (not installed)");
  });

  it("discards uncommitted changes on Reset and when Settings closes without applying", () => {
    const { unmount } = mount();
    fireEvent.click(checkbox());
    act(() => resetPage(PAGE.id));
    expect(checkbox().checked).toBe(true);
    expect(useSettingsDialog.getState().stagedExternal).toEqual({});

    fireEvent.click(checkbox());
    act(() => closeSettings());
    expect(useWebSettings.getState().showBrowserPopup).toBe(true);
    expect(localStorage.getItem(WEB_SETTINGS_KEY)).toBeNull();

    unmount();
    openSettings(PAGE.id);
    mount();
    expect(checkbox().checked).toBe(true);
  });
});
