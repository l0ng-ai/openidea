import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import tabStyles from "@/ui/Tabs.module.css";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({ publishContext: vi.fn(), tabMenu: () => [] }),
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => <input aria-label="Source" /> }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const tab = (path: string, pinned = false): Tab => ({
  id: path,
  input: { kind: "file", key: path, path },
  preview: false,
  pinned,
});
const originalTabs = useTabs.getState();
const originalProject = useProject.getState();
const originalRoots = useProjectRoots.getState();

function seed(tabs: Record<string, unknown>) {
  const list = [
    tab("/p/README.md", true),
    tab("/p/app/src/A.kt"),
    tab("/p/app/src/C.kt"),
    tab("/p/lib/src/B.kt"),
    tab("/elsewhere/x.txt"),
  ];
  useTabs.setState({
    layout: { kind: "pane", paneId: "p1" },
    panes: { p1: { id: "p1", tabs: list, active: list[1]!.id, mru: list.map((t) => t.id) } },
    activePane: "p1",
    closed: [],
  });
  useProject.setState({
    project: { name: "demo", root: "/p", trusted: true } as never,
    settings: { editor: { tabs } } as never,
  });
  useProjectRoots.setState({
    root: "/p",
    detected: [
      { path: "app/src", kind: "source", detectedFrom: "app/build.gradle.kts" },
      { path: "lib/src", kind: "source", detectedFrom: "lib/build.gradle.kts" },
    ],
    attached: [],
  });
}

const headers = (container: HTMLElement) =>
  [...container.querySelectorAll(`.${tabStyles.groupHeader}`)].map((h) => h.textContent);

beforeEach(cleanup);
afterEach(() => {
  cleanup();
  useTabs.setState(originalTabs, true);
  useProject.setState(originalProject, true);
  useProjectRoots.setState(originalRoots, true);
});

describe("editor tabs grouped by module", () => {
  it("lists vertical tabs under their module, pinned tabs above the groups", () => {
    seed({ placement: "left", groupByModule: true });
    const { container } = render(<EditorAreaView />);
    expect(headers(container)).toEqual(["app", "lib", "Other"]);
    const described = (name: RegExp) =>
      document.getElementById(screen.getByRole("tab", { name }).getAttribute("aria-describedby") ?? "")?.textContent;
    expect(described(/C\.kt/)).toBe("app");
    expect(described(/x\.txt/)).toBe("Other");
    expect(screen.getByRole("tab", { name: /README/ }).hasAttribute("aria-describedby")).toBe(false);
    // Every tab of a module is marked with its colour, the pinned one too.
    expect(container.querySelectorAll(`.${tabStyles.stripe}`)).toHaveLength(4);
  });

  it.each([
    { placement: "left", groupByModule: false },
    { placement: "top", groupByModule: true },
  ])("shows no groups with %o", (tabs) => {
    seed(tabs);
    const { container } = render(<EditorAreaView />);
    expect(headers(container)).toEqual([]);
    expect(container.querySelectorAll(`.${tabStyles.stripe}`)).toHaveLength(0);
  });
});
