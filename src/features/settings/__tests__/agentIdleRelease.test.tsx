import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_IDLE_RELEASE_LIMITS } from "@/platform/agentSettings";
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

function renderPage(idleReleaseMinutes = DEFAULT_SETTINGS.agents.idleReleaseMinutes) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.agents.idleReleaseMinutes = idleReleaseMinutes;
  useProject.setState({ settings, project: null });
  openSettings(PAGE.id);
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "global", key);

describe("Agents › General › idle release timeout", () => {
  it("renders the idle release input with default 5 min and schema bounds", () => {
    renderPage();
    const input = screen.getByRole("textbox", { name: "Stop idle resumable agents after" });
    expect(input).toHaveValue("5");
    expect(input).toHaveAttribute("aria-valuemin", String(AGENT_IDLE_RELEASE_LIMITS.min));
    expect(input).toHaveAttribute("aria-valuemax", String(AGENT_IDLE_RELEASE_LIMITS.max));
    expect(input).toHaveAttribute("inputmode", "numeric");
    expect(screen.getByText("min")).toBeInTheDocument();
  });

  it("stages 0 (off) and custom timeouts under global agents.idleReleaseMinutes", () => {
    renderPage();
    const input = screen.getByRole("textbox", { name: "Stop idle resumable agents after" });
    fireEvent.change(input, { target: { value: "0" } });
    expect(staged("agents.idleReleaseMinutes")).toBe(0);
    fireEvent.change(input, { target: { value: "60" } });
    expect(staged("agents.idleReleaseMinutes")).toBe(60);
  });

  it("is discoverable in settings search by label and idle/cache keywords", () => {
    expect(specLabels(PAGE)).toEqual(
      expect.arrayContaining(["Stop idle resumable agents after", "idle", "timeout", "prompt cache"]),
    );
  });
});
