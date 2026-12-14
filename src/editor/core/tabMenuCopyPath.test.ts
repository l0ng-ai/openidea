import { describe, expect, it } from "vitest";
import type { MenuItem } from "@/ui";
import { useProject } from "@/platform/project";
import { buildTabContextMenu, type TabMenuHost } from "./contextMenus";
import type { Tab, TabsState } from "./model/tabs";

const tab = (id: string, path: string): Tab => ({
  id,
  input: { kind: "text", key: path, path },
  preview: false,
  pinned: false,
});

function copyPathActions(active: string, clicked: Tab): string[] {
  const tabs = [tab("a", "/p/A.java"), tab("b", "/p/B.java")];
  const state = {
    layout: { kind: "pane", id: "p1" },
    panes: { p1: { id: "p1", tabs, active, mru: [active] } },
    activePane: "p1",
    closed: [],
  } as unknown as TabsState;
  useProject.setState({ project: { root: "/p" } as never });
  const host = { tabsState: () => state, tabText: () => undefined } as unknown as TabMenuHost;
  const copy = buildTabContextMenu(host, "p1", clicked).find(
    (item): item is MenuItem & { submenu: MenuItem[] } => "label" in item && item.label === "Copy Path/Reference…",
  );
  return (copy?.submenu ?? []).flatMap((item) => ("action" in item && item.action ? [item.action] : []));
}

describe("the tab menu's Copy Path rows with a line number", () => {
  const lineRows = ["editor.copyPathWithLineNumber", "editor.copyAbsolutePathWithLineNumber"];

  it("are offered on the active tab", () => {
    expect(copyPathActions("a", tab("a", "/p/A.java"))).toEqual(expect.arrayContaining(lineRows));
  });

  it("are left out on another tab, whose caret the actions cannot read", () => {
    const actions = copyPathActions("a", tab("b", "/p/B.java"));
    for (const id of lineRows) expect(actions).not.toContain(id);
    expect(actions).toContain("project.copyAbsolutePath");
  });
});
