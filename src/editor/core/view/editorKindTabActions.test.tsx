import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { registerEditorKind } from "@/workbench/contributions";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({
    publishContext: vi.fn(),
    tabMenu: () => [],
    slotFor: () => null,
    ensureSlot: async () => null,
  }),
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => <input aria-label="Source" /> }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const tab = (id: string, kind: string): Tab => ({ id, input: { kind, key: id }, preview: false, pinned: false });
let disposers: Array<() => void> = [];
const originalTabs = useTabs.getState();
const originalProject = useProject.getState();

beforeEach(() => {
  useProject.setState({ project: { root: "/repo" } as never, settings: null });
  disposers = [
    registerEditorKind({
      kind: "withActions",
      component: () => <div aria-label="with body" />,
      title: () => "With",
      tabActions: () => <button aria-label="Kind Action">kind action</button>,
    }),
    registerEditorKind({
      kind: "noActions",
      component: () => <div aria-label="no body" />,
      title: () => "No",
    }),
  ];
});
afterEach(() => {
  cleanup();
  disposers.reverse().forEach((dispose) => dispose());
  useTabs.setState(originalTabs, true);
  useProject.setState(originalProject, true);
});

const show = (t: Tab) => {
  useTabs.setState({
    layout: { kind: "pane", paneId: "p1" },
    panes: { p1: { id: "p1", tabs: [t], active: t.id, mru: [t.id] } },
    activePane: "p1",
    closed: [],
  });
  render(<EditorAreaView />);
};

describe("editor kind tab actions", () => {
  it("renders a kind's tabActions at the right end of the tab row", () => {
    show(tab("t1", "withActions"));
    expect(screen.getByRole("button", { name: "Kind Action" })).toBeInTheDocument();
  });

  it("renders no tabActions for a kind that has none", () => {
    show(tab("t2", "noActions"));
    expect(screen.queryByRole("button", { name: "Kind Action" })).toBeNull();
  });
});
