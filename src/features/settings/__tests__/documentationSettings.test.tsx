import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  DEFAULT_DOCUMENTATION_SETTINGS,
  DOCUMENTATION_SETTINGS_KEY,
  syncDocumentationSettingsFromStorage,
  useDocumentationSettings,
} from "@/platform/documentationSettings";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { applySettings, closeSettings, openSettings, resetPage, useSettingsDialog } from "../model/staging";
import { GENERAL_PAGES } from "../pages/editor/general";
import { pageLabels } from "../pages/registry";

const PAGE = GENERAL_PAGES.find((p) => p.id === "editor.codeEditing")!;
const Page = PAGE.component!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;
const STAGE_KEY = "editor.codeEditing|openInPopup";
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();

beforeEach(() => {
  localStorage.clear();
  useDocumentationSettings.setState(DEFAULT_DOCUMENTATION_SETTINGS, true);
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
  openSettings(PAGE.id);
});

afterEach(() => {
  cleanup();
  closeSettings();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
  localStorage.clear();
  useDocumentationSettings.setState(DEFAULT_DOCUMENTATION_SETTINGS, true);
});

function mount() {
  return render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <Page />
    </PageContext.Provider>,
  );
}

describe("Editor › Code Editing documentation settings", () => {
  it("shows the popup-first option under Quick Documentation and indexes it for settings search", () => {
    mount();
    expect(screen.getByRole("checkbox", { name: "Open quick documentation in popup" })).not.toBeChecked();
    expect(pageLabels(PAGE.id)).toEqual(
      expect.arrayContaining([
        "quick documentation",
        "Open quick documentation in popup",
        "popup",
        "tool window",
        "keep this documentation",
        "auto-update",
      ]),
    );
  });

  it("stages the popup-first preference and saves it on Apply", async () => {
    mount();
    const toggle = screen.getByRole("checkbox", { name: "Open quick documentation in popup" });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(useDocumentationSettings.getState().openInPopup).toBe(false);
    expect(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)).toBeNull();
    expect(useSettingsDialog.getState().stagedExternal).toEqual({
      [STAGE_KEY]: expect.objectContaining({ page: PAGE.id, value: true }),
    });

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useDocumentationSettings.getState().openInPopup).toBe(true);
    expect(JSON.parse(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)!)).toEqual({
      openInPopup: true,
      autoUpdate: true,
    });
    expect(useSettingsDialog.getState().stagedExternal).toEqual({});
  });

  it("follows a change saved by the main window after Apply and re-applies a staged toggle", async () => {
    const stop = syncDocumentationSettingsFromStorage();
    try {
      mount();
      const toggle = () => screen.getByRole("checkbox", { name: "Open quick documentation in popup" });
      fireEvent.click(toggle());
      await act(async () => expect(await applySettings()).toBe(true));
      expect(toggle()).toBeChecked();
      expect(useSettingsDialog.getState().externalApplied).toEqual({ [STAGE_KEY]: true });

      localStorage.setItem(DOCUMENTATION_SETTINGS_KEY, JSON.stringify({ openInPopup: false, autoUpdate: true }));
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: DOCUMENTATION_SETTINGS_KEY }));
      });
      expect(useDocumentationSettings.getState().openInPopup).toBe(false);
      expect(toggle()).not.toBeChecked();

      fireEvent.click(toggle());
      expect(toggle()).toBeChecked();
      expect(useDocumentationSettings.getState().openInPopup).toBe(false);
      expect(useSettingsDialog.getState().stagedExternal).toEqual({
        [STAGE_KEY]: expect.objectContaining({ page: PAGE.id, value: true }),
      });

      await act(async () => expect(await applySettings()).toBe(true));
      expect(useDocumentationSettings.getState().openInPopup).toBe(true);
      expect(JSON.parse(localStorage.getItem(DOCUMENTATION_SETTINGS_KEY)!)).toEqual({
        openInPopup: true,
        autoUpdate: true,
      });
      expect(useSettingsDialog.getState().stagedExternal).toEqual({});
    } finally {
      stop();
    }
  });

  it("discards staged changes on Reset or close while keeping saved values", () => {
    useDocumentationSettings.setState({ ...DEFAULT_DOCUMENTATION_SETTINGS, openInPopup: true }, true);
    const { unmount } = mount();
    const toggle = screen.getByRole("checkbox", { name: "Open quick documentation in popup" });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(useSettingsDialog.getState().stagedExternal[STAGE_KEY]).toBeDefined();
    act(() => resetPage(PAGE.id));
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    act(() => closeSettings());
    expect(useDocumentationSettings.getState().openInPopup).toBe(true);

    unmount();
    openSettings(PAGE.id);
    mount();
    expect(screen.getByRole("checkbox", { name: "Open quick documentation in popup" })).toBeChecked();
  });
});
