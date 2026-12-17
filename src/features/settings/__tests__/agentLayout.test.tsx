import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_CHAT_LINE_HEIGHT_LIMITS, AGENT_CHAT_SPACING_LIMITS } from "@/platform/agentSettings";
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

function renderPage(agents: Partial<typeof DEFAULT_SETTINGS.agents> = {}) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  Object.assign(settings.agents, agents);
  useProject.setState({ settings, project: null });
  openSettings(PAGE.id);
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "global", key);

describe("Agents › General › conversation layout", () => {
  it("renders spacing and line height with their defaults and schema bounds", () => {
    renderPage();
    const spacing = screen.getByRole("textbox", { name: "Message spacing" });
    expect(spacing).toHaveValue("12");
    expect(spacing).toHaveAttribute("aria-valuemin", String(AGENT_CHAT_SPACING_LIMITS.min));
    expect(spacing).toHaveAttribute("aria-valuemax", String(AGENT_CHAT_SPACING_LIMITS.max));
    expect(spacing.parentElement).toHaveTextContent("px");
    const lineHeight = screen.getByRole("textbox", { name: "Line height" });
    expect(lineHeight).toHaveValue("1.4");
    expect(lineHeight).toHaveAttribute("aria-valuemin", String(AGENT_CHAT_LINE_HEIGHT_LIMITS.min));
    expect(lineHeight).toHaveAttribute("aria-valuemax", String(AGENT_CHAT_LINE_HEIGHT_LIMITS.max));
  });

  it("stages spacing and line height under agents.*", () => {
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Message spacing" }), { target: { value: "20" } });
    expect(staged("agents.chatSpacing")).toBe(20);
    fireEvent.change(screen.getByRole("textbox", { name: "Line height" }), { target: { value: "1.65" } });
    expect(staged("agents.chatLineHeight")).toBe(1.65);
  });

  it("ignores fractional message spacing, which the backend rejects", () => {
    renderPage();
    const spacing = screen.getByRole("textbox", { name: "Message spacing" });
    fireEvent.change(spacing, { target: { value: "12.5" } });
    expect(staged("agents.chatSpacing")).toBe(12);
    fireEvent.change(spacing, { target: { value: "20" } });
    expect(staged("agents.chatSpacing")).toBe(20);
  });

  it("is discoverable in settings search by its labels and keywords", () => {
    expect(specLabels(PAGE)).toEqual(
      expect.arrayContaining(["Layout", "Message spacing", "Line height", "layout", "spacing", "line height"]),
    );
  });
});
