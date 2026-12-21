import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import {
  clearTextEditorWrapperOverrides,
  registerTextEditorWrapper,
  setTextEditorWrapperOverride,
} from "@/workbench/contributions";
import { useDistractionFree } from "@/workbench/distractionFree";
import { MarkdownEditor } from "@/features/viewers/markdown/MarkdownEditor";
import { MarkdownLayoutActions } from "@/features/viewers/markdown/MarkdownLayoutActions";
import { setMarkdownMode, useMarkdownModes, useMarkdownSourceHidden } from "@/features/viewers/markdown/modes";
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
vi.mock("./StatusItems", () => ({
  CodeBreadcrumbs: ({ position }: { position: string }) => <nav aria-label={`Code breadcrumbs ${position}`} />,
}));

const md = (id: string, path: string): Tab => ({
  id,
  input: { kind: "file", key: path, path },
  preview: false,
  pinned: false,
});
const first = md("t1", "/p/first.md");
const second = md("t2", "/p/second.md");
let disposers: Array<() => void> = [];
const originalTabs = useTabs.getState();
const originalProject = useProject.getState();

beforeEach(() => {
  useMarkdownModes.setState({ byTab: {}, fallback: "editor" });
  useTabs.setState({
    layout: { kind: "pane", paneId: "p1" },
    panes: { p1: { id: "p1", tabs: [first], active: first.id, mru: [first.id] } },
    activePane: "p1",
    closed: [],
  });
  disposers = [
    registerTextEditorWrapper({
      id: "test.markdown",
      keepAlive: true,
      matches: (path) => path.endsWith(".md"),
      component: MarkdownEditor,
      tabActions: MarkdownLayoutActions,
      useSourceHidden: useMarkdownSourceHidden,
    }),
    registerActions([
      { id: "markdown.editorOnly", title: "Editor Only", run: ({ arg }) => setMarkdownMode(String(arg), "editor") },
      {
        id: "markdown.editorAndPreview",
        title: "Editor and Preview",
        run: ({ arg }) => setMarkdownMode(String(arg), "split"),
      },
      { id: "markdown.previewOnly", title: "Preview Only", run: ({ arg }) => setMarkdownMode(String(arg), "preview") },
    ]),
  ];
});
afterEach(() => {
  cleanup();
  disposers.reverse().forEach((dispose) => dispose());
  clearTextEditorWrapperOverrides();
  useTabs.setState(originalTabs, true);
  useProject.setState(originalProject, true);
  useDistractionFree.setState({ active: false });
});

describe("Markdown layout controls", () => {
  it.each(["top", "bottom", "left", "right"])("uses the tab strip with %s tabs", (placement) => {
    useProject.setState({ settings: { editor: { tabs: { placement } } } as never });
    render(<EditorAreaView />);
    const toolbar = screen.getByRole("toolbar", { name: "Markdown editor layout" });
    expect(toolbar.closest('[role="tabpanel"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Preview Only" }));
    expect(screen.getByRole("document", { name: "Markdown preview" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview Only" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "Source" })).toBeInTheDocument();
  });

  it.each(["hidden", "distraction-free"])("uses one floating fallback when tabs are %s", (reason) => {
    useProject.setState({
      settings: { editor: { tabs: { placement: reason === "hidden" ? "none" : "top" } } } as never,
    });
    useDistractionFree.setState({ active: reason === "distraction-free" });
    render(<EditorAreaView />);
    expect(screen.getByRole("toolbar", { name: "Markdown editor layout" }).closest('[role="tabpanel"]')).not.toBeNull();
  });

  it("keeps a separate layout in each split pane of the same file", () => {
    useProject.setState({ settings: null });
    const copy = md("t3", first.input.path!);
    useTabs.setState({
      layout: {
        kind: "split",
        id: "split",
        dir: "row",
        children: [
          { kind: "pane", paneId: "p1" },
          { kind: "pane", paneId: "p2" },
        ],
      },
      panes: {
        p1: { id: "p1", tabs: [first], active: first.id, mru: [first.id] },
        p2: { id: "p2", tabs: [copy], active: copy.id, mru: [copy.id] },
      },
    });
    render(<EditorAreaView />);
    fireEvent.click(screen.getAllByRole("button", { name: "Preview Only" })[1]!);
    const [left, right] = screen.getAllByRole("button", { name: "Preview Only" });
    expect(left).toHaveAttribute("aria-pressed", "false");
    expect(right).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("document", { name: "Markdown preview" })).toHaveLength(1);
  });

  it("routes each pane's layout buttons to that pane's tab", () => {
    useProject.setState({ settings: null });
    useTabs.setState({
      layout: {
        kind: "split",
        id: "split",
        dir: "row",
        children: [
          { kind: "pane", paneId: "p1" },
          { kind: "pane", paneId: "p2" },
        ],
      },
      panes: {
        p1: { id: "p1", tabs: [first], active: first.id, mru: [first.id] },
        p2: { id: "p2", tabs: [second], active: second.id, mru: [second.id] },
      },
    });
    render(<EditorAreaView />);
    fireEvent.click(screen.getAllByRole("button", { name: "Preview Only" })[1]!);
    expect(useMarkdownModes.getState().byTab[first.id]).toBe("editor");
    expect(useMarkdownModes.getState().byTab[second.id]).toBe("preview");
    act(() => useDistractionFree.setState({ active: true }));
    expect(screen.getAllByRole("toolbar", { name: "Markdown editor layout" })).toHaveLength(2);
  });

  it("drops the code breadcrumbs only while the source is hidden", () => {
    useProject.setState({ settings: null });
    render(<EditorAreaView />);
    expect(screen.getByRole("navigation", { name: "Code breadcrumbs top" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Editor and Preview" }));
    expect(screen.getByRole("navigation", { name: "Code breadcrumbs bottom" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview Only" }));
    expect(screen.queryByRole("navigation", { name: /^Code breadcrumbs/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Editor Only" }));
    expect(screen.getByRole("navigation", { name: "Code breadcrumbs top" })).toBeInTheDocument();
  });

  it("renders a default plugin wrapper without double-wrapping a fallback wrapper, and switches cleanly on override", () => {
    useProject.setState({ settings: null });
    const htmlTab = md("t-html", "/p/index.html");
    useTabs.setState({
      layout: { kind: "pane", paneId: "p1" },
      panes: { p1: { id: "p1", tabs: [htmlTab], active: htmlTab.id, mru: [htmlTab.id] } },
      activePane: "p1",
      closed: [],
    });
    const offFallback = registerTextEditorWrapper({
      id: "web.html",
      title: "Built-in Preview",
      fallback: true,
      matches: (path) => path.endsWith(".html"),
      component: ({ children }) => <div data-testid="builtin-html-wrapper">{children}</div>,
    });
    const offPlugin = registerTextEditorWrapper({
      id: "plugin.acme.inspector",
      title: "HTML Inspector",
      matches: (path) => path.endsWith(".html"),
      component: ({ children }) => <div data-testid="plugin-html-wrapper">{children}</div>,
      tabActions: () => <div data-testid="plugin-tab-actions" />,
    });
    try {
      render(<EditorAreaView />);
      // Plugin split wrapper mounts once; built-in fallback wrapper is neither mounted nor double-wrapped.
      expect(screen.getByTestId("plugin-html-wrapper")).toBeInTheDocument();
      expect(screen.queryByTestId("builtin-html-wrapper")).toBeNull();
      expect(screen.getByTestId("plugin-tab-actions")).toBeInTheDocument();
      expect(screen.getAllByRole("textbox", { name: "Source" })).toHaveLength(1);

      // Switching back to the built-in wrapper unmounts the plugin wrapper and its tab actions cleanly.
      act(() => setTextEditorWrapperOverride("/p/index.html", "web.html"));
      expect(screen.getByTestId("builtin-html-wrapper")).toBeInTheDocument();
      expect(screen.queryByTestId("plugin-html-wrapper")).toBeNull();
      expect(screen.queryByTestId("plugin-tab-actions")).toBeNull();
      expect(screen.getAllByRole("textbox", { name: "Source" })).toHaveLength(1);

      // Switching back to the plugin wrapper restores it and its tab actions cleanly.
      act(() => setTextEditorWrapperOverride("/p/index.html", "plugin.acme.inspector"));
      expect(screen.getByTestId("plugin-html-wrapper")).toBeInTheDocument();
      expect(screen.queryByTestId("builtin-html-wrapper")).toBeNull();
      expect(screen.getByTestId("plugin-tab-actions")).toBeInTheDocument();
    } finally {
      offPlugin();
      offFallback();
    }
  });
});
