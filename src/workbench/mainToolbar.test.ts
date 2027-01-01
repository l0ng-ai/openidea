import { describe, expect, it } from "vitest";
import { registerActions } from "@/platform/actions";
import { setLocale } from "@/platform/i18n";
import type { TitleItemContribution } from "./contributions";
import {
  ACTION_PREFIX,
  defaultToolbar,
  editableToolbar,
  newSeparator,
  PROJECT_WIDGET,
  resolveToolbar,
  SEARCH_ENTRY,
  toggleWidget,
  VCS_WIDGET,
  widgetIcon,
  widgetLabel,
  withoutLooseSeparators,
} from "./mainToolbar";

const item = (id: string, align: "left" | "right", priority: number): TitleItemContribution => ({
  id,
  align,
  priority,
  component: () => null,
});
const items = [item("run.widget", "right", 10), item("build.project", "right", 0), item(VCS_WIDGET, "left", 0)];

describe("widgets added by hand", () => {
  const listen = { ...item("debug.phpListening", "right", -2), defaultVisible: false };
  const all = [...items, listen];

  it("are not in the default toolbar, and are listed to add", () => {
    expect(defaultToolbar(all)).toEqual({
      left: ["project", VCS_WIDGET],
      center: [],
      right: ["build.project", "run.widget", SEARCH_ENTRY],
      hidden: ["debug.phpListening"],
    });
    expect(resolveToolbar(null, all).right).toEqual(["build.project", "run.widget", SEARCH_ENTRY]);
    expect(editableToolbar(null, all).hidden).toEqual(["debug.phpListening"]);
  });

  it("stay out of a saved toolbar until added, and stay where they were put", () => {
    const saved = { left: ["project", VCS_WIDGET], right: ["build.project", "run.widget", SEARCH_ENTRY], hidden: [] };
    expect(resolveToolbar(saved, all).right).toEqual(["build.project", "run.widget", SEARCH_ENTRY]);
    expect(editableToolbar(saved, all).hidden).toEqual(["debug.phpListening"]);
    const added = toggleWidget(editableToolbar(saved, all), "debug.phpListening", "right");
    expect(added.right).toEqual(["build.project", "run.widget", SEARCH_ENTRY, "debug.phpListening"]);
    expect(added.hidden).toEqual([]);
    expect(resolveToolbar(added, all).right).toContain("debug.phpListening");
    const removed = toggleWidget(added, "debug.phpListening", "right");
    expect(removed.hidden).toEqual(["debug.phpListening"]);
  });
});

describe("main toolbar layout", () => {
  it("defaults to the project and VCS widgets, contributed widgets by priority, then Search Everywhere", () => {
    expect(defaultToolbar(items)).toEqual({
      left: ["project", VCS_WIDGET],
      center: [],
      right: ["build.project", "run.widget", SEARCH_ENTRY],
      hidden: [],
    });
    // Without a VCS widget the left side keeps its "Version Control" fallback.
    expect(defaultToolbar([]).left).toEqual(["project", VCS_WIDGET]);
  });

  it("keeps the saved order and places widgets registered since next to their default neighbours", () => {
    const saved = { left: ["project"], right: [SEARCH_ENTRY, "run.widget"], hidden: [VCS_WIDGET] };
    expect(resolveToolbar(saved, items)).toEqual({
      left: ["project"],
      center: [],
      right: [SEARCH_ENTRY, "build.project", "run.widget"],
    });
    // A widget added after Run lands before Search Everywhere, not after it.
    const withAgents = [...items, item("agents.newTask", "right", 20)];
    const before = { left: ["project", VCS_WIDGET], right: ["build.project", "run.widget", SEARCH_ENTRY], hidden: [] };
    expect(resolveToolbar(before, withAgents).right).toEqual([
      "build.project",
      "run.widget",
      "agents.newTask",
      SEARCH_ENTRY,
    ]);
  });

  it("places a left-aligned agents menu before the project selector, saved layouts untouched", () => {
    const leftAgents = [...items, item("agents.newTask", "left", 10)];
    expect(defaultToolbar(leftAgents).left).toEqual(["agents.newTask", "project", VCS_WIDGET]);
    // A layout saved before the setting existed gains the widget at its default slot.
    const saved = { left: ["project", VCS_WIDGET], right: [SEARCH_ENTRY], hidden: [] };
    expect(resolveToolbar(saved, leftAgents).left).toEqual(["agents.newTask", "project", VCS_WIDGET]);
    // Saved with the agents widget hidden keeps it hidden.
    const hidden = { left: ["project"], right: [SEARCH_ENTRY], hidden: ["agents.newTask", VCS_WIDGET] };
    expect(resolveToolbar(hidden, leftAgents).left).toEqual(["project"]);
    // A user who dragged the widget after the project selector keeps that order.
    const dragged = { left: ["project", "agents.newTask", VCS_WIDGET], right: [SEARCH_ENTRY], hidden: [] };
    expect(resolveToolbar(dragged, leftAgents).left).toEqual(["project", "agents.newTask", VCS_WIDGET]);
  });

  it("keeps widgets moved to the Center group there, and hides them from it", () => {
    const saved = { left: [], center: ["project", VCS_WIDGET], right: [SEARCH_ENTRY], hidden: [] };
    const shown = resolveToolbar(saved, items);
    // Settings saved before the Center group existed have none.
    expect(resolveToolbar({ left: ["project"], right: [] }, items).center).toEqual([]);
    expect(shown.center).toEqual(["project", VCS_WIDGET]);
    expect(shown.left).toEqual([]);
    expect(shown.right).toEqual(["build.project", "run.widget", SEARCH_ENTRY]);
    const hidden = toggleWidget(editableToolbar(saved, items), "project", "left");
    expect(hidden.center).toEqual([VCS_WIDGET]);
    expect(hidden.hidden).toEqual(["project"]);
    expect(toggleWidget(hidden, "project", "left").left).toEqual(["project"]);
  });

  it("hides and re-adds widgets; removed actions are dropped, not hidden", () => {
    const layout = editableToolbar(null, items);
    const hidden = toggleWidget(layout, "run.widget", "right");
    expect(hidden.right).toEqual(["build.project", SEARCH_ENTRY]);
    expect(hidden.hidden).toEqual(["run.widget"]);
    const shown = toggleWidget(hidden, "run.widget", "right");
    expect(shown.right).toEqual(["build.project", SEARCH_ENTRY, "run.widget"]);
    expect(shown.hidden).toEqual([]);
    expect(toggleWidget(layout, SEARCH_ENTRY, "right").hidden).toEqual([]);
    // A hidden widget stays hidden after reload.
    expect(resolveToolbar(hidden, items).right).not.toContain("run.widget");
  });

  it("lists each widget with its own icon in Customize Main Toolbar", () => {
    const byId = new Map(items.map((i) => [i.id, i]));
    byId.set("build.project", { ...byId.get("build.project")!, icon: "build-project" });
    expect(widgetIcon(PROJECT_WIDGET, byId)).toBe("toolwindow-project");
    expect(widgetIcon("build.project", byId)).toBe("build-project");
    // The "Version Control" fallback shown before a repository is detected.
    expect(widgetIcon(VCS_WIDGET, new Map())).toBe("branch");
    expect(widgetIcon("run.widget", byId)).toBe("main-menu");
  });
});

describe("separators", () => {
  const layout = { left: ["project", "separator:1", "action:a"], center: [], right: ["separator:3"], hidden: [] };

  it("gives each new separator an id of its own", () => {
    expect(newSeparator(layout)).toBe("separator:2");
    expect(newSeparator({ ...layout, center: ["separator:2"] })).toBe("separator:4");
  });

  it("keeps saved separators and drops the ones that separate nothing", () => {
    expect(resolveToolbar(layout, []).left).toContain("separator:1");
    const entries = ["separator:1", "a", "separator:2", "gone", "separator:3", "b", "separator:4"];
    expect(withoutLooseSeparators(entries, (id) => id !== "gone")).toEqual(["a", "separator:2", "b"]);
  });
});

describe("widgetLabel", () => {
  it("translates built-in and contributed widget titles while leaving action titles untouched", async () => {
    const byId = new Map<string, TitleItemContribution>([
      [
        "build.project",
        { id: "build.project", align: "right", priority: -1, title: "Build Project", component: () => null },
      ],
      ["run.widget", { id: "run.widget", align: "right", priority: 0, title: "Run Widget", component: () => null }],
    ]);
    const dispose = registerActions([
      { id: "navigate.searchEverywhere", title: "Search Everywhere", run: () => {} },
      { id: "plugin.verbatim", title: "Widget", verbatim: true, run: () => {} },
    ]);
    await setLocale("zh");
    try {
      expect(widgetLabel(PROJECT_WIDGET, byId)).toBe("项目微件");
      expect(widgetLabel(VCS_WIDGET, byId)).toBe("VCS 微件");
      expect(widgetLabel("build.project", byId)).toBe("构建项目");
      expect(widgetLabel("run.widget", byId)).toBe("运行微件");
      expect(widgetLabel("separator:1", byId)).toBe("分隔符");
      expect(widgetLabel(SEARCH_ENTRY, byId)).toBe("随处搜索");
      expect(widgetLabel(`${ACTION_PREFIX}plugin.verbatim`, byId)).toBe("Widget");
    } finally {
      dispose();
      await setLocale("en");
    }
  });
});
