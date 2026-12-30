import { afterEach, describe, expect, it } from "vitest";
import { useAiPolicy } from "@/platform/aiPolicy";
import { useSettingsPages } from "@/workbench/contributions";
import { buildPageTree } from "../model/pages";
import { DEFAULT_SETTINGS, validateSettings } from "../model/schema";
import { BEHAVIOR_PAGES } from "../pages/behavior";
import { TOOLS_PAGES } from "../pages/tools";
import { activateSettingsPages } from "@/features/agents/settingsPages";

afterEach(() => {
  useAiPolicy.setState({ projectNoai: false });
});

describe("AI features setting", () => {
  it("defaults on and validates off", () => {
    expect(DEFAULT_SETTINGS.ai.enabled).toBe(true);
    expect(validateSettings({}).ai.enabled).toBe(true);
    expect(validateSettings({ ai: { enabled: false } }).ai.enabled).toBe(false);
  });

  it("is under System Settings with the Enable AI features toggle", () => {
    const general = BEHAVIOR_PAGES.find((p) => p.id === "general")!;
    const ai = general.sections!.find((s) => s.title === "AI")!;
    expect(ai.options).toContainEqual(
      expect.objectContaining({ kind: "toggle", key: "ai.enabled", label: "Enable AI features" }),
    );
  });

  it("hides agent settings pages while AI features are off", () => {
    const dispose = activateSettingsPages();
    const pages = useSettingsPages.getState().pages;
    expect(pages.get("agents.modelServices")?.hidden?.()).toBe(false);
    expect(buildPageTree(pages.values()).some((n) => n.key === "group:Agents")).toBe(true);

    useAiPolicy.setState({ projectNoai: true });
    expect(pages.get("agents.modelServices")?.hidden?.()).toBe(true);
    expect(buildPageTree(pages.values()).some((n) => n.key === "group:Agents")).toBe(false);
    dispose();
  });

  it("hides the Agents general page while AI features are off", () => {
    const page = TOOLS_PAGES.find((p) => p.id === "agents.chat")!;
    expect(page.hidden?.()).toBe(false);
    useAiPolicy.setState({ projectNoai: true });
    expect(page.hidden?.()).toBe(true);
  });

  it("buildPageTree drops hidden pages", () => {
    const tree = buildPageTree([
      { id: "shown", title: "Shown", component: () => null },
      { id: "hidden", title: "Hidden", component: () => null, hidden: () => true },
    ]);
    expect(tree.map((n) => n.title)).toEqual(["Shown"]);
  });
});
