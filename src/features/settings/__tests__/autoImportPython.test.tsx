import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { closeSettings, openSettings, stageKey, useSettingsDialog } from "../model/staging";
import { GENERAL_PAGES } from "../pages/editor/general";
import { pageLabels } from "../pages/registry";

const PAGE = GENERAL_PAGES.find((p) => p.id === "editor.general.autoImport")!;
const Page = PAGE.component!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;
const savedDialog = useSettingsDialog.getState();
const savedProject = useProject.getState();

beforeEach(() => {
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
  openSettings(PAGE.id);
});

afterEach(() => {
  cleanup();
  closeSettings();
  useSettingsDialog.setState(savedDialog, true);
  useProject.setState(savedProject, true);
});

function mount() {
  return render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <Page />
    </PageContext.Provider>,
  );
}

describe("Editor › Auto Import Python settings", () => {
  it("shows PyCharm's Python options with their defaults and indexes them for search", () => {
    mount();
    expect(screen.getByRole("checkbox", { name: "Show import popup" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "from <module> import <name>" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "import <module>.<name>" })).not.toBeChecked();
    expect(pageLabels(PAGE.id)).toEqual(
      expect.arrayContaining([
        "Python",
        "Show import popup",
        "Preferred import style",
        "from <module> import <name>",
        "import <module>.<name>",
        "python",
        "popup",
      ]),
    );
  });

  it("stages Show import popup and Preferred import style", () => {
    mount();
    fireEvent.click(screen.getByRole("checkbox", { name: "Show import popup" }));
    fireEvent.click(screen.getByRole("radio", { name: "import <module>.<name>" }));
    const staged = useSettingsDialog.getState().staged;
    expect(staged[stageKey("global", "editor.autoImport.showImportPopup")]).toMatchObject({
      scope: "global",
      key: "editor.autoImport.showImportPopup",
      value: true,
      page: PAGE.id,
    });
    expect(staged[stageKey("global", "editor.autoImport.preferredImportStyle")]).toMatchObject({
      scope: "global",
      key: "editor.autoImport.preferredImportStyle",
      value: "import",
      page: PAGE.id,
    });
    expect(screen.getByRole("checkbox", { name: "Show import popup" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "import <module>.<name>" })).toBeChecked();
  });
});
