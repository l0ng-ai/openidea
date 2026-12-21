import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PluginInfo, UiContribution } from "@/bindings";
import { fileInput, useTabs } from "@/editor/core/controller";
import { setContext } from "@/platform/context";
import { setLocale } from "@/platform/i18n";
import {
  clearTextEditorWrapperOverrides,
  registerTextEditorWrapper,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import { usePlugins } from "../store";
import { revealCustomEditorTab, selectTextBottomTabForPath } from "../views/editorLayout";

vi.mock("../views/customEditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../views/customEditor")>();
  return {
    ...actual,
    CustomEditorPreview: ({ decl, path }: { decl: { title: string }; path: string }) => (
      <div data-testid={`custom-preview-${decl.title}`}>{`${decl.title}: ${path}`}</div>
    ),
  };
});

let undefinePoints: () => void = () => {};
const initialTabsState = useTabs.getState();

const makePlugin = (id: string, name: string): PluginInfo =>
  ({
    id,
    name,
    version: "1.0.0",
    status: "active",
    enabled: true,
    icon: null,
    capabilities: [],
    warnings: [],
  }) as unknown as PluginInfo;

function SourceHiddenProbe({
  useSourceHidden,
  tabId,
}: {
  useSourceHidden?: (tabId: string) => boolean;
  tabId: string;
}) {
  const hidden = useSourceHidden?.(tabId) ?? false;
  return <span data-testid={`source-hidden-${tabId}`}>{String(hidden)}</span>;
}

beforeEach(() => {
  undefinePoints = defineBuiltinUiPoints();
  setPluginsBackend(createMemoryPluginsBackend([]));
});

afterEach(async () => {
  cleanup();
  clearUiContributions();
  clearTextEditorWrapperOverrides();
  undefinePoints();
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [], ui: [] });
  useTabs.setState(initialTabsState, true);
  setContext("editorLang", undefined);
  await setLocale("en");
});

describe("customEditors layout = tabs", () => {
  it("defaults to Text, switches bottom tabs per editor tab, supports multi-plugin tabs, toolbar, reveal, openLocation, and clean disposal", () => {
    const contributions: UiContribution[] = [
      {
        pluginId: "maven-helper",
        point: "commands",
        key: "quick-run",
        decl: { id: "quick-run", title: "Run Maven Goal", icon: "play" },
      },
      {
        pluginId: "maven-helper",
        point: "customEditors",
        key: "dependency-analyzer",
        decl: {
          id: "dependency-analyzer",
          title: "Dependency Analyzer",
          patterns: ["pom.xml", "pom-*.xml"],
          priority: "default",
          layout: "tabs",
          web: "web/analyzer.html",
        },
      },
      {
        pluginId: "maven-helper",
        point: "menus",
        key: "customEditor.toolbar/dependency-analyzer/quick-run",
        decl: { menu: "customEditor.toolbar", view: "dependency-analyzer", command: "quick-run" },
      },
      {
        pluginId: "other-plugin",
        point: "customEditors",
        key: "pom-graph",
        decl: {
          id: "pom-graph",
          title: "POM Graph",
          patterns: ["pom.xml"],
          priority: "default",
          layout: "tabs",
          web: "web/graph.html",
        },
      },
    ];
    const plugins = [makePlugin("maven-helper", "Maven Helper"), makePlugin("other-plugin", "Other Plugin")];
    usePlugins.setState({ plugins, ui: contributions });
    syncUiContributions(contributions, plugins);

    const wrapper = textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, "/repo/pom.xml");
    expect(wrapper).toBeDefined();
    expect(wrapper?.tabActions).toBeUndefined();
    const Wrapper = wrapper!.component;

    render(
      <>
        <SourceHiddenProbe useSourceHidden={wrapper?.useSourceHidden} tabId="tab-1" />
        <SourceHiddenProbe useSourceHidden={wrapper?.useSourceHidden} tabId="tab-2" />
        <Wrapper path="/repo/pom.xml" tabId="tab-1">
          <textarea data-testid="text-editor-1" aria-label="Text editor 1" />
        </Wrapper>
        <Wrapper path="/repo/sub/pom.xml" tabId="tab-2">
          <textarea data-testid="text-editor-2" aria-label="Text editor 2" />
        </Wrapper>
      </>,
    );

    // Defaults to Text tab with customEditor.toolbar rendered above the text editor.
    expect(screen.getAllByRole("button", { name: "Run Maven Goal" }).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("custom-preview-Dependency Analyzer")).toBeNull();
    expect(screen.queryByTestId("custom-preview-POM Graph")).toBeNull();
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("false");
    expect(screen.getByTestId("source-hidden-tab-2").textContent).toBe("false");

    const textTabs = screen.getAllByRole("tab", { name: "Text" });
    const analyzerTabs = screen.getAllByRole("tab", { name: "Dependency Analyzer" });
    const graphTabs = screen.getAllByRole("tab", { name: "POM Graph" });
    expect(textTabs).toHaveLength(2);
    expect(analyzerTabs).toHaveLength(2);
    expect(graphTabs).toHaveLength(2);
    expect(textTabs[0]!.getAttribute("aria-selected")).toBe("true");

    // Switching tab-1 to Dependency Analyzer mounts the preview without switching tab-2.
    fireEvent.click(analyzerTabs[0]!);
    expect(screen.getByTestId("custom-preview-Dependency Analyzer").textContent).toBe(
      "Dependency Analyzer: /repo/pom.xml",
    );
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("true");
    expect(screen.getByTestId("source-hidden-tab-2").textContent).toBe("false");
    expect(analyzerTabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(textTabs[1]!.getAttribute("aria-selected")).toBe("true");

    // Multiple matching layout="tabs" editors can be switched between cleanly.
    fireEvent.click(graphTabs[0]!);
    expect(screen.queryByTestId("custom-preview-Dependency Analyzer")).toBeNull();
    expect(screen.getByTestId("custom-preview-POM Graph").textContent).toBe("POM Graph: /repo/pom.xml");

    // Clicking Text switches back cleanly.
    fireEvent.click(textTabs[0]!);
    expect(screen.queryByTestId("custom-preview-POM Graph")).toBeNull();
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("false");

    // revealCustomEditorTab switches an open matching tab to the plugin view, and
    // selectTextBottomTabForPath returns it back to Text (used by openLocation).
    useTabs.setState({
      activePane: "pane-1",
      panes: {
        "pane-1": {
          id: "pane-1",
          active: "tab-1",
          mru: ["tab-1"],
          tabs: [{ id: "tab-1", input: fileInput("/repo/pom.xml"), preview: false, pinned: false }],
        },
      },
    });
    act(() => {
      expect(revealCustomEditorTab("maven-helper", "dependency-analyzer")).toBe(true);
    });
    expect(screen.getByTestId("custom-preview-Dependency Analyzer").textContent).toBe(
      "Dependency Analyzer: /repo/pom.xml",
    );
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("true");

    act(() => {
      selectTextBottomTabForPath("/repo/pom.xml");
    });
    expect(screen.queryByTestId("custom-preview-Dependency Analyzer")).toBeNull();
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("false");

    // Closing tab-1 in useTabs prunes its stale activeByTab entry.
    act(() => {
      expect(revealCustomEditorTab("maven-helper", "dependency-analyzer")).toBe(true);
    });
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("true");
    act(() => {
      useTabs.setState({
        activePane: "pane-1",
        panes: {
          "pane-1": {
            id: "pane-1",
            active: null,
            mru: [],
            tabs: [],
          },
        },
      });
    });
    expect(screen.queryByTestId("custom-preview-Dependency Analyzer")).toBeNull();
    expect(screen.getByTestId("source-hidden-tab-1").textContent).toBe("false");

    // Disposing all layout="tabs" contributions removes the shared wrapper cleanly.
    act(() => {
      clearUiContributions();
    });
    expect(textEditorWrapperFor(useTextEditorWrappers.getState().wrappers, "/repo/pom.xml")).toBeUndefined();
  });

  it("overrides a fallback built-in wrapper and restores tabs wrapper on revealCustomEditorTab", () => {
    const offWeb = registerTextEditorWrapper({
      id: "web.html",
      title: "Built-in Preview",
      fallback: true,
      matches: (path) => path.endsWith(".html"),
      component: () => null,
    });
    try {
      useTabs.setState({
        activePane: "pane-1",
        panes: {
          "pane-1": {
            id: "pane-1",
            active: "tab-html",
            mru: ["tab-html"],
            tabs: [{ id: "tab-html", input: fileInput("/repo/index.html"), pinned: false, preview: false }],
          },
        },
      });
      const contributions: UiContribution[] = [
        {
          pluginId: "html-tools",
          point: "customEditors",
          key: "dom-tree",
          decl: {
            id: "dom-tree",
            title: "DOM Tree",
            patterns: ["*.html"],
            priority: "default",
            layout: "tabs",
            web: "web/dom.html",
          },
        },
      ];
      const plugins = [makePlugin("html-tools", "HTML Tools")];
      usePlugins.setState({ plugins, ui: contributions });
      syncUiContributions(contributions, plugins);

      const wrapperOf = (path: string) => {
        const { wrappers, overrides } = useTextEditorWrappers.getState();
        return textEditorWrapperFor(wrappers, path, false, overrides)?.id;
      };
      expect(wrapperOf("/repo/index.html")).toBe("plugin.customEditorTabs");

      setTextEditorWrapperOverride("/repo/index.html", "web.html");
      expect(wrapperOf("/repo/index.html")).toBe("web.html");

      act(() => {
        expect(revealCustomEditorTab("html-tools", "dom-tree", "/repo/index.html")).toBe(true);
      });
      expect(wrapperOf("/repo/index.html")).toBe("plugin.customEditorTabs");
    } finally {
      offWeb();
    }
  });
});
