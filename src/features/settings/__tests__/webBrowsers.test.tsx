import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { DEFAULT_WEB_SETTINGS, useWebSettings, WEB_SETTINGS_KEY } from "@/features/web/settings";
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
  useWebSettings.setState(DEFAULT_WEB_SETTINGS, true);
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
  it("shows the browser popup checkbox on by default in Tools and indexes it for search", () => {
    mount();
    expect(PAGE.group).toBe("Tools");
    expect(PAGE.title).toBe("Web Browsers and Preview");
    expect(PAGE.projectScope).toBeFalsy();
    expect(checkbox().checked).toBe(true);
    expect(pageLabels(PAGE.id)).toContain("Show browser popup in the editor");
    expect(pageLabels(PAGE.id)).toEqual(expect.arrayContaining(["floating browser bar", "preview button"]));
  });

  it("stages the change and saves it globally on Apply", async () => {
    mount();
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    expect(useWebSettings.getState().showBrowserPopup).toBe(true);
    expect(localStorage.getItem(WEB_SETTINGS_KEY)).toBeNull();

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useWebSettings.getState().showBrowserPopup).toBe(false);
    expect(JSON.parse(localStorage.getItem(WEB_SETTINGS_KEY)!)).toEqual({ showBrowserPopup: false });
    expect(checkbox().checked).toBe(false);
    expect(useSettingsDialog.getState().stagedExternal).toEqual({});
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
