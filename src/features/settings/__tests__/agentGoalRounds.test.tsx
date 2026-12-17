import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_GOAL_ROUND_LIMITS } from "@/platform/agentSettings";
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

function renderPage(goalMaxRounds = DEFAULT_SETTINGS.agents.goalMaxRounds) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.agents.goalMaxRounds = goalMaxRounds;
  useProject.setState({ settings, project: null });
  openSettings(PAGE.id);
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "global", key);

describe("Agents › General › goal mode", () => {
  it("renders maximum goal rounds with default 20 and schema bounds", () => {
    renderPage();
    const input = screen.getByRole("textbox", { name: "Maximum rounds per goal" });
    expect(input).toHaveValue("20");
    expect(input).toHaveAttribute("aria-valuemin", String(AGENT_GOAL_ROUND_LIMITS.min));
    expect(input).toHaveAttribute("aria-valuemax", String(AGENT_GOAL_ROUND_LIMITS.max));
    expect(input).toHaveAttribute("inputmode", "numeric");
    expect(screen.getByText("rounds")).toBeInTheDocument();
  });

  it("stages 0 (unlimited) and custom round limits under global agents.goalMaxRounds", () => {
    renderPage();
    const input = screen.getByRole("textbox", { name: "Maximum rounds per goal" });
    fireEvent.change(input, { target: { value: "0" } });
    expect(staged("agents.goalMaxRounds")).toBe(0);
    fireEvent.change(input, { target: { value: "50" } });
    expect(staged("agents.goalMaxRounds")).toBe(50);
  });

  it("is discoverable in settings search by label and goal keywords", () => {
    expect(specLabels(PAGE)).toEqual(
      expect.arrayContaining(["Maximum rounds per goal", "goal", "goal mode", "rounds", "autonomous"]),
    );
  });
});
