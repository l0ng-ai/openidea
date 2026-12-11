import { afterEach, describe, expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useContributions, useSettingsPages } from "@/workbench/contributions";
import { activate } from "./index";
import { REGISTRY_PAGE, TOOL_WINDOW } from "./model";

let dispose: (() => void) | null = null;

afterEach(() => {
  dispose?.();
  dispose = null;
  useProject.setState({ settings: null, project: null });
});

const setEnabled = (enabled: boolean) => {
  const settings: Settings = { agents: { enabled } };
  useProject.setState({ settings, project: null });
};

describe("Settings › Agents › General › Enable agents", () => {
  it("off, leaves out every agent action and tool window but keeps the Agents settings pages", () => {
    setEnabled(false);
    dispose = activate();
    expect(getAction("agents.newTask")).toBeUndefined();
    expect(getAction("agents.sendToAgent")).toBeUndefined();
    expect(useContributions.getState().toolWindows.has(TOOL_WINDOW)).toBe(false);
    expect(useSettingsPages.getState().pages.has(REGISTRY_PAGE)).toBe(true);

    setEnabled(true);
    expect(getAction("agents.newTask")).toBeDefined();
    expect(useContributions.getState().toolWindows.has(TOOL_WINDOW)).toBe(true);

    setEnabled(false);
    expect(getAction("agents.newTask")).toBeUndefined();
    expect(useContributions.getState().toolWindows.has(TOOL_WINDOW)).toBe(false);
  });

  it("is on when the setting is missing (settings written before it existed)", () => {
    const settings: Settings = { agents: {} };
    useProject.setState({ settings, project: null });
    dispose = activate();
    expect(getAction("agents.newTask")).toBeDefined();
  });
});
