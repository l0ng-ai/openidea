import { afterEach, describe, expect, it } from "vitest";
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import type { RootFolder } from "@/platform/languageSettings";
import { initialTabsState, openTab, type TabsState } from "./model/tabs";
import { keepTabsGrouped, OTHER_TABS, tabGroupColor } from "./tabGroups";

const originalProject = useProject.getState();
const originalRoots = useProjectRoots.getState();
const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  useProject.setState(originalProject, true);
  useProjectRoots.setState(originalRoots, true);
});

const MODULES: RootFolder[] = [
  { path: "app/src", kind: "source", detectedFrom: "app/build.gradle.kts" },
  { path: "lib/src", kind: "source", detectedFrom: "lib/build.gradle.kts" },
];

function setup(tabs: Record<string, unknown>, detected: RootFolder[] = MODULES) {
  useProject.setState({
    project: { name: "demo", root: "/p", trusted: true } as never,
    settings: { editor: { tabs } } as never,
  });
  useProjectRoots.setState({ root: "/p", detected, attached: [] });
  const store = create<TabsState>(() => initialTabsState());
  disposers.push(keepTabsGrouped(store));
  const open = (...paths: string[]) => {
    for (const path of paths)
      store.setState((s) => openTab(s, s.activePane, { kind: "file", key: `file:${path}`, path }, { index: 99 }).state);
  };
  const order = () => {
    const s = store.getState();
    return s.panes[s.activePane]!.tabs.map((t) => t.input.path);
  };
  return { open, order };
}

describe("group tabs by module", () => {
  it("keeps each module's tabs together, tabs of no module last", () => {
    const { open, order } = setup({ placement: "left", groupByModule: true });
    open("/p/app/src/A.kt", "/elsewhere/x.txt", "/p/lib/src/B.kt", "/p/app/src/C.kt", "/p/build.gradle.kts");
    expect(order()).toEqual([
      "/p/app/src/A.kt",
      "/p/app/src/C.kt",
      "/p/lib/src/B.kt",
      "/p/build.gradle.kts",
      "/elsewhere/x.txt",
    ]);
  });

  it("leaves the order alone with tabs placed at the top", () => {
    const { open, order } = setup({ placement: "top", groupByModule: true });
    open("/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt");
    expect(order()).toEqual(["/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt"]);
  });

  it("groups open tabs once the setting is turned on", () => {
    const { open, order } = setup({ placement: "right", groupByModule: false });
    open("/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt");
    expect(order()).toEqual(["/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt"]);
    useProject.setState({ settings: { editor: { tabs: { placement: "right", groupByModule: true } } } as never });
    expect(order()).toEqual(["/p/app/src/A.kt", "/p/app/src/C.kt", "/p/lib/src/B.kt"]);
  });

  it("regroups the tabs when the project's modules are found", () => {
    const { open, order } = setup({ placement: "left", groupByModule: true }, []);
    open("/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt");
    expect(order()).toEqual(["/p/app/src/A.kt", "/p/lib/src/B.kt", "/p/app/src/C.kt"]);
    useProjectRoots.setState({ detected: MODULES });
    expect(order()).toEqual(["/p/app/src/A.kt", "/p/app/src/C.kt", "/p/lib/src/B.kt"]);
  });

  it("marks a module's tabs with the colour of its name, and the other tabs with none", () => {
    expect(tabGroupColor({ key: "module:app", name: "app" })).toBe(tabGroupColor({ key: "module:x/app", name: "app" }));
    expect(tabGroupColor({ key: "module:app", name: "app" })).toMatch(/^var\(--project-color-\d/);
    expect(tabGroupColor(OTHER_TABS)).toBeUndefined();
  });
});
