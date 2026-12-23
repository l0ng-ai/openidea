import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  DEFAULT_EXTERNAL_DOCS_SETTINGS,
  EXTERNAL_DOCS_SETTINGS_KEY,
  useExternalDocsSettings,
} from "@/platform/externalDocsSettings";
import { PageContext } from "../components/context";
import { ExternalDocumentationPage } from "../languages/ExternalDocumentationPage";
import { DEFAULT_SETTINGS } from "../model/schema";
import { applySettings, closeSettings, openSettings, resetPage, useSettingsDialog } from "../model/staging";
import { LANGUAGE_PAGES } from "../pages/languages";
import { pageLabels } from "../pages/registry";

const PAGE = LANGUAGE_PAGES.find((p) => p.id === "python.externalDocumentation")!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;
const STAGE_KEY = "python.externalDocumentation|mappings";
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();

beforeEach(() => {
  localStorage.clear();
  useExternalDocsSettings.setState(DEFAULT_EXTERNAL_DOCS_SETTINGS, true);
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
  openSettings(PAGE.id);
});

afterEach(() => {
  cleanup();
  closeSettings();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
  localStorage.clear();
  useExternalDocsSettings.setState(DEFAULT_EXTERNAL_DOCS_SETTINGS, true);
});

function mount() {
  return render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <ExternalDocumentationPage />
    </PageContext.Provider>,
  );
}

describe("Python External Documentation settings", () => {
  it("lives under Python, starts empty and is indexed for settings search", () => {
    mount();
    expect(PAGE.group).toBe("Languages & Frameworks");
    expect(PAGE.title).toBe("External Documentation");
    expect(PAGE.projectScope).toBeFalsy();
    expect(screen.getByRole("table", { name: "External Documentation mappings" })).toBeInTheDocument();
    expect(screen.getByText("No mappings")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add" })).toBeInTheDocument();
    expect(pageLabels(PAGE.id)).toEqual(
      expect.arrayContaining(["external documentation", "url mappings", "mappings", "shift+f1"]),
    );
  });

  it("stages a new mapping and saves it globally on Apply", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const prefix = screen.getByRole("textbox", { name: "Prefix" });
    const url = screen.getByRole("textbox", { name: "URL template" });
    fireEvent.change(prefix, { target: { value: " .numpy.linalg. " } });
    fireEvent.change(url, { target: { value: " https://docs.example.com/{qname} " } });
    fireEvent.keyDown(url, { key: "Enter" });

    expect(screen.getByText("numpy.linalg")).toBeInTheDocument();
    expect(screen.getByText("https://docs.example.com/{qname}")).toBeInTheDocument();
    expect(useExternalDocsSettings.getState().mappings).toEqual([]);
    expect(localStorage.getItem(EXTERNAL_DOCS_SETTINGS_KEY)).toBeNull();
    expect(useSettingsDialog.getState().stagedExternal).toEqual({
      [STAGE_KEY]: expect.objectContaining({
        page: PAGE.id,
        value: [{ prefix: "numpy.linalg", url: "https://docs.example.com/{qname}" }],
      }),
    });

    await act(async () => expect(await applySettings()).toBe(true));
    expect(useExternalDocsSettings.getState().mappings).toEqual([
      { prefix: "numpy.linalg", url: "https://docs.example.com/{qname}" },
    ]);
    expect(JSON.parse(localStorage.getItem(EXTERNAL_DOCS_SETTINGS_KEY)!)).toEqual({
      mappings: [{ prefix: "numpy.linalg", url: "https://docs.example.com/{qname}" }],
    });
    expect(useSettingsDialog.getState().stagedExternal).toEqual({});
  });

  it("shows saved mappings and discards staged removals on Reset or close", () => {
    const saved = [{ prefix: "numpy", url: "https://docs.example.com/{name}" }];
    useExternalDocsSettings.setState({ mappings: saved }, true);
    const { unmount } = mount();
    expect(screen.getByText("numpy")).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByText("numpy"));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByText("No mappings")).toBeInTheDocument();
    expect(useSettingsDialog.getState().stagedExternal[STAGE_KEY]).toBeDefined();
    act(() => resetPage(PAGE.id));
    expect(screen.getByText("numpy")).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByText("numpy"));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    act(() => closeSettings());
    expect(useExternalDocsSettings.getState().mappings).toEqual(saved);
    expect(localStorage.getItem(EXTERNAL_DOCS_SETTINGS_KEY)).toBeNull();

    unmount();
    openSettings(PAGE.id);
    mount();
    expect(screen.getByText("numpy")).toBeInTheDocument();
  });
});
