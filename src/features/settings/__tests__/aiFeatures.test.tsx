import { afterEach, describe, expect, it } from "vitest";
import { useAiPolicy } from "@/platform/aiPolicy";
import { useSettingsPages } from "@/workbench/contributions";
import { buildPageTree } from "../model/pages";
import { TOOLS_PAGES } from "../pages/tools";
import { activateSettingsPages } from "@/features/agents/settingsPages";

afterEach(() => {
  useAiPolicy.setState({ projectNoai: false });
});

describe(".noai project AI gating", () => {
  it("hides agent settings pages for a project with .noai", () => {
    const dispose = activateSettingsPages();
    const pages = useSettingsPages.getState().pages;
    expect(pages.get("agents.modelServices")?.hidden?.()).toBe(false);
    expect(buildPageTree(pages.values()).some((n) => n.key === "group:Agents")).toBe(true);

    useAiPolicy.setState({ projectNoai: true });
    expect(pages.get("agents.modelServices")?.hidden?.()).toBe(true);
    expect(buildPageTree(pages.values()).some((n) => n.key === "group:Agents")).toBe(false);
    dispose();
  });

  it("hides the Agents general page for a project with .noai", () => {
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
