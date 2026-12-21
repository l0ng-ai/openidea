import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginInfo } from "@/bindings";
import {
  projectViewPaneId,
  provideProjectViewPaneService,
  useProjectViewPanes,
  type ProjectViewNativeNode,
} from "@/workbench/projectViewPanes";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handlePluginEvent } from "../bridge";
import { clearUiContributions, syncUiContributions } from "../projection";
import { defineBuiltinUiPoints } from "../points";

let disposePoints: () => void;

beforeEach(() => {
  disposePoints = defineBuiltinUiPoints();
});

afterEach(() => {
  clearUiContributions();
  disposePoints();
  setPluginsBackend(null);
});

it("projects a plugin manifest pane to the workbench using its own provider and local id", async () => {
  const projectViewModify = vi.fn().mockResolvedValue(null);
  setPluginsBackend({ ...createMemoryPluginsBackend([]), projectViewModify });
  syncUiContributions(
    [{ pluginId: "p", point: "projectViewPanes", key: "go", decl: { id: "go", title: "Go Folders", weight: 2 } }],
    [{ id: "p", name: "Plugin", enabled: true, status: "active" } as PluginInfo],
  );
  const id = projectViewPaneId("p", "go");
  const pane = useProjectViewPanes.getState().panes.get(id)!;
  expect(pane).toMatchObject({ id: "plugin:p:go", title: "Go Folders", weight: 2 });

  const parent: ProjectViewNativeNode = { id: "/p", path: "/p", label: "p", kind: "directory" };
  const child: ProjectViewNativeNode = { id: "/p/a.go", path: "/p/a.go", label: "a.go", kind: "file" };
  const { signal } = new AbortController();
  await pane.modifyChildren(parent, [child], { compact: true }, signal);
  expect(projectViewModify).toHaveBeenCalledWith("p", "go", parent, [child], '{"compact":true}', signal);

  clearUiContributions();
  expect(useProjectViewPanes.getState().panes.has(id)).toBe(false);
});

it("routes host refresh and select requests to the owned or default pane", () => {
  const refresh = vi.fn(() => true);
  const select = vi.fn(() => true);
  const off = provideProjectViewPaneService({ refresh, select });
  try {
    handlePluginEvent({ type: "projectViewRefresh", pluginId: "p", viewId: "go", directory: "/p/src" });
    handlePluginEvent({ type: "projectViewSelect", pluginId: "p", viewId: "go", path: "/p/src/a.go", focus: false });
    handlePluginEvent({
      type: "projectViewSelect",
      pluginId: "p",
      viewId: "project",
      path: "/p/src/a.go",
      focus: true,
    });
    expect(refresh).toHaveBeenCalledWith("plugin:p:go", "/p/src");
    expect(select.mock.calls).toEqual([
      ["plugin:p:go", "/p/src/a.go", false],
      ["project", "/p/src/a.go", true],
    ]);
  } finally {
    off();
  }
});
