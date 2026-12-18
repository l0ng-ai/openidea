import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { specLabels } from "../pages/spec";
import { TOOLS_PAGES } from "../pages/tools";

const PAGE = TOOLS_PAGES.find((p) => p.id === "agents.chat")!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;

afterEach(cleanup);

function renderPage() {
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: null });
  openSettings(PAGE.id);
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "global", key);

describe("Agents › General › Optimize Prompt button", () => {
  it("is on by default and stages the choice under agents.optimizePromptButton", () => {
    renderPage();
    const toggle = screen.getByRole("checkbox", { name: "Show the Optimize Prompt button" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(staged("agents.optimizePromptButton")).toBe(false);
    fireEvent.click(toggle);
    expect(staged("agents.optimizePromptButton")).toBe(true);
  });

  it("is discoverable in settings search by label", () => {
    expect(specLabels(PAGE)).toContain("Show the Optimize Prompt button");
  });
});
