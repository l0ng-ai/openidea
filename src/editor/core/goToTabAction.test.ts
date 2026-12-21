import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { executeAction, getAction } from "@/platform/actions";
import englishText from "@/platform/locales/text/en.json";
import chineseText from "@/platform/locales/text/zh.json";
import { registerEditorActions } from "./actions";
import { editorController, useTabs } from "./controller";
import { initialTabsState } from "./model/tabs";

const ctrl = editorController();
let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  dispose();
});
afterEach(async () => {
  await ctrl.closeEverything();
  useTabs.setState(initialTabsState(), true);
});

/** Opens `count` files in the active group; the last one stays active. */
async function openTabs(count: number): Promise<string[]> {
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const path = `/Tab${i + 1}.ts`;
    // oxlint-disable-next-line no-await-in-loop -- the tabs must open in this order, so each covers the next one
    await ctrl.openFile(path, { focus: false });
    paths.push(path);
  }
  return paths;
}

const activePath = () => {
  const s = useTabs.getState();
  const pane = s.panes[s.activePane]!;
  const tab = pane.tabs.find((t) => t.id === pane.active);
  return tab?.input.path;
};

describe("Window › Select Tab N", () => {
  it("lists all ten action titles in the source-text catalogs", () => {
    const actions = [...Array.from({ length: 9 }, (_, index) => `editor.goToTab${index + 1}`), "editor.goToLastTab"];
    for (const id of actions) {
      const title = getAction(id)!.title;
      expect(englishText).toHaveProperty([title], title);
      expect(chineseText).toHaveProperty([title], expect.any(String));
    }
  });

  it("registers Alt+1…9's actions and the last-tab one, only in the editor tabs", () => {
    expect(getAction("editor.goToTab1")).toMatchObject({
      title: "Select Tab 1",
      category: "Window",
      when: "editorTabsOpen && !toolWindowFocus",
    });
    expect(getAction("editor.goToTab9")).toMatchObject({
      title: "Select Tab 9",
      category: "Window",
    });
    expect(getAction("editor.goToLastTab")).toMatchObject({
      title: "Select Last Tab",
      category: "Window",
      when: "editorTabsOpen && !toolWindowFocus",
    });
  });

  it("selects the tab at that position in the active group", async () => {
    const paths = await openTabs(3);
    expect(activePath()).toBe(paths[2]);

    expect(await executeAction("editor.goToTab1")).toBe(true);
    expect(activePath()).toBe(paths[0]);

    expect(await executeAction("editor.goToTab2")).toBe(true);
    expect(activePath()).toBe(paths[1]);
  });

  it("selects the rightmost tab, or the active group's last tab after closing one", async () => {
    const paths = await openTabs(3);
    expect(await executeAction("editor.goToTab1")).toBe(true);

    expect(await executeAction("editor.goToLastTab")).toBe(true);
    expect(activePath()).toBe(paths[2]);

    const s = useTabs.getState();
    const pane = s.panes[s.activePane]!;
    await ctrl.closeTab(pane.id, pane.tabs[2]!.id);
    expect(await executeAction("editor.goToLastTab")).toBe(true);
    expect(activePath()).toBe(paths[1]);
  });

  it("leaves the tabs alone when the group has no tab at that position", async () => {
    const paths = await openTabs(2);
    expect(activePath()).toBe(paths[1]);

    expect(await executeAction("editor.goToTab5")).toBe(false);
    expect(activePath()).toBe(paths[1]);
  });
});
