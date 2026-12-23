import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { Channel } from "@tauri-apps/api/core";
import type { PluginEvent, PluginInfo } from "@/bindings";
import { setPluginsBackend, tauriPluginsBackend } from "@/features/plugins/backend";
import { usePlugins } from "@/features/plugins/store";
import { startPluginTabTitles } from "@/features/plugins/tabTitles";
import { useProject } from "@/platform/project";
import { setInvokeRoute } from "@/platform/tauriCore";
import { setFileDecorations } from "@/workbench/contributions";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { EditorAreaView } from "./EditorArea";

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({ publishContext: vi.fn(), tabMenu: () => [] }),
}));
vi.mock("./TextEditorHost", () => ({ TextEditorHost: () => null }));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const file = (name: string): Tab => ({
  id: name,
  input: { kind: "file", key: name, path: `/p/${name}` },
  preview: false,
  pinned: false,
});
const original = useTabs.getState();
const label = (name: string) =>
  screen
    .getAllByRole("tab")
    .find((t) => t.textContent?.includes(name))!
    .querySelector("[class*=tabLabel]")!;

afterEach(() => {
  cleanup();
  useTabs.setState(original, true);
  setFileDecorations("problems", new Map());
  setFileDecorations("plugin-tab-titles", new Map());
});

describe("editor tabs of files with errors", () => {
  it("underline only the files the problems provider marks as errors", () => {
    const tabs = [file("a.ts"), file("b.ts")];
    act(() =>
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs, active: "a.ts", mru: ["a.ts"] } },
        activePane: "p1",
        closed: [],
      }),
    );
    render(<EditorAreaView />);
    expect(label("a.ts").className).not.toMatch(/error/);

    act(() => setFileDecorations("problems", new Map([["/p/a.ts", { error: true, propagate: true }]])));
    expect(label("a.ts").className).toMatch(/error/);
    expect(label("b.ts").className).not.toMatch(/error/);

    act(() => setFileDecorations("problems", new Map()));
    expect(label("a.ts").className).not.toMatch(/error/);
  });
});

describe("contributed editor tab titles", () => {
  it("uses the custom title and keeps the original path and tab identity", () => {
    const tabs = [file("a/module.yaml"), file("b/libs.catalog")];
    act(() =>
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs, active: tabs[0]!.id, mru: [tabs[0]!.id] } },
        activePane: "p1",
        closed: [],
      }),
    );
    render(<EditorAreaView />);
    expect(label("module.yaml")).toBeTruthy();
    act(() =>
      setFileDecorations(
        "plugin-tab-titles",
        new Map(tabs.map((t) => [t.input.path!, { pluginTabTitle: "module: app", pluginTabTooltip: t.input.path }])),
      ),
    );
    const labels = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(labels).toEqual(
      expect.arrayContaining([expect.stringContaining("module: app"), expect.stringContaining("module: app")]),
    );
    expect(new Set(labels).size).toBe(2);
    expect(useTabs.getState().panes.p1!.tabs).toEqual(tabs);
    act(() => setFileDecorations("plugin-tab-titles", new Map()));
    expect(label("module.yaml")).toBeTruthy();
    expect(label("libs.catalog")).toBeTruthy();
  });

  it("shares one IPC lookup across split panes and refreshes only the requested path", async () => {
    const first = file("module.yaml");
    const other = file("other.txt");
    const project = useProject.getState();
    const plugins = usePlugins.getState();
    const answers = vi.fn(async (path: string) =>
      path === first.input.path ? { title: "module: app", tooltip: "App module" } : null,
    );
    let channel: Channel<PluginEvent> | undefined;
    let stop: (() => void) | undefined;
    try {
      useProject.setState({ project: { root: "/p", trusted: true } as never });
      usePlugins.setState({
        plugins: [
          {
            id: "test",
            version: "1",
            enabled: true,
            status: "active",
            capabilities: [{ id: "project.read", granted: true }],
            contributions: [{ point: "editorTabTitles", key: "test", decl: { patterns: ["*.yaml"] } }],
          } as unknown as PluginInfo,
        ],
      });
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
          p1: { id: "p1", tabs: [first, other], active: first.id, mru: [first.id] },
          p2: { id: "p2", tabs: [first], active: first.id, mru: [first.id] },
        },
        activePane: "p1",
        closed: [],
      });
      setPluginsBackend(tauriPluginsBackend);
      setInvokeRoute((command, args) => {
        if (command === "plugin_subscribe") {
          channel = (args as { onEvent: Channel<PluginEvent> }).onEvent;
          return Promise.resolve();
        }
        if (command === "plugin_editor_tab_title") return answers((args as { path: string }).path);
        return null;
      });
      vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
      stop = startPluginTabTitles();
      vi.unstubAllGlobals();
      render(<EditorAreaView />);
      await waitFor(() => expect(screen.getAllByRole("tab", { name: "module: app" })).toHaveLength(2));
      expect(answers.mock.calls).toEqual([[first.input.path], [other.input.path]]);
      expect(channel).toBeDefined();

      answers.mockImplementation(async (path) =>
        path === first.input.path ? { title: "module: renamed", tooltip: "Renamed module" } : null,
      );
      act(() =>
        channel!.onmessage({ type: "tabTitlesChanged", pluginId: "test", root: "/other", path: first.input.path! }),
      );
      expect(answers).toHaveBeenCalledTimes(2);
      act(() =>
        channel!.onmessage({ type: "tabTitlesChanged", pluginId: "test", root: "/p", path: first.input.path! }),
      );
      await waitFor(() => expect(screen.getAllByRole("tab", { name: "module: renamed" })).toHaveLength(2));
      expect(answers.mock.calls).toEqual([[first.input.path], [other.input.path], [first.input.path]]);
      expect(screen.getByRole("tab", { name: "other.txt" })).toBeTruthy();
      expect(useTabs.getState().panes.p1!.tabs).toEqual([first, other]);
      expect(useTabs.getState().panes.p2!.tabs).toEqual([first]);
    } finally {
      act(() => stop?.());
      setInvokeRoute(null);
      setPluginsBackend(null);
      vi.unstubAllGlobals();
      useProject.setState(project, true);
      usePlugins.setState(plugins, true);
    }
  });
});
