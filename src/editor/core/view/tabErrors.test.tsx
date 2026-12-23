import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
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
});
