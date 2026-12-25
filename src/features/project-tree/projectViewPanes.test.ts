import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as panes from "@/workbench/projectViewPanes";
import { MemoryFs, setProjectFsForTests } from "./fs";
import * as store from "./store";

const root = "/p";
const folder = "/p/src";
const file = "/p/src/mod_A_1.go";
const second = "/p/src/mod_A_2.go";

describe("plugin project view panes", () => {
  const dispose: Array<() => void> = [];

  beforeEach(async () => {
    localStorage.clear();
    setProjectFsForTests(new MemoryFs({ [file]: "first", [second]: "second" }, root), root);
    store.initProjectTree(root, "Project");
    await store.loadDir(root);
    await store.loadDir(folder);
  });

  afterEach(() => {
    dispose
      .splice(0)
      .reverse()
      .forEach((f) => f());
    store.setViewMode("project");
    store.initProjectTree(null);
    setProjectFsForTests(null);
  });

  function show(modifyChildren: panes.ProjectViewPane["modifyChildren"]) {
    const id = panes.projectViewPaneId("test.better-go-folder", "groups");
    dispose.push(store.startProjectViewPanes());
    dispose.push(panes.registerProjectViewPane({ id, title: "Better Go Folder", weight: 10, modifyChildren }));
    store.setViewMode(id);
    store.setExpanded(new Set([root, folder]));
    return id;
  }

  const group = (label = "A"): panes.ProjectViewProjectionNode[] => [
    { kind: "virtualFolder", id: "mod", label: "mod" },
    { kind: "virtualFolder", id: "A", label, parent: "mod" },
    { kind: "existingNode", id: file, parent: "A" },
    { kind: "existingNode", id: second, parent: "A" },
  ];

  it("reparents native files under nested virtual folders and keeps the original view intact", async () => {
    const id = show(async (parent) => (parent.path === folder ? group() : null));
    const native = store.currentModel().byKey.get(file)!;
    await vi.waitFor(() => expect(store.currentModel().children.get(folder)?.[0]?.label).toBe("mod"));
    const model = store.currentModel();
    const mod = model.children.get(folder)![0]!;
    const a = model.children.get(mod.key)![0]!;
    expect(a.virtualFolder).toBe(true);
    expect(a.key).not.toContain("/p/src/A/");
    expect(model.children.get(a.key)?.[0]).toBe(native);
    expect(model.keyOfPath.get(file)).toBe(native.key);
    expect(store.useProjectTree.getState().mode).toBe(id);

    store.setViewMode("project");
    expect(
      store
        .currentModel()
        .children.get(folder)
        ?.map((entry) => entry.path),
    ).toEqual([file, second]);
  });

  it("refreshes one directory and retains the virtual folder's expansion and selected original file", async () => {
    let label = "A";
    const modify = vi.fn<panes.ProjectViewPane["modifyChildren"]>(async (parent) =>
      parent.path === folder ? group(label) : null,
    );
    const id = show(modify);
    await vi.waitFor(() => expect(store.currentModel().children.get(folder)?.[0]?.label).toBe("mod"));
    const mod = store.currentModel().children.get(folder)![0]!;
    const a = store.currentModel().children.get(mod.key)![0]!;
    store.setExpanded(new Set([root, folder, mod.key, a.key]));
    store.setSelection(new Set([file]), file);
    modify.mockClear();
    label = "Package A";

    expect(panes.refreshProjectView(id, folder)).toBe(true);
    await vi.waitFor(() => expect(store.currentModel().byKey.get(a.key)?.label).toBe(label));
    expect(modify.mock.calls.map(([parent]) => parent.path)).toEqual([folder]);
    expect(store.useProjectTree.getState().expanded.has(a.key)).toBe(true);
    expect(store.useProjectTree.getState().selected).toEqual(new Set([file]));
  });

  it("opens virtual ancestors to reveal an original path in an explicitly selected custom pane", async () => {
    const id = show(async (parent) => (parent.path === folder ? group() : null));
    store.setViewMode("project");
    expect(panes.selectInProjectView(id, file, false)).toBe(true);
    await vi.waitFor(() => {
      const mod = store.currentModel().children.get(folder)?.[0];
      const a = mod && store.currentModel().children.get(mod.key)?.[0];
      expect(a?.virtualFolder).toBe(true);
      expect(store.useProjectTree.getState().expanded.has(a!.key)).toBe(true);
      expect(store.useProjectTree.getState().expanded.has(mod!.key)).toBe(true);
    });
    expect(panes.selectInProjectView("project", file, false)).toBe(true);
    expect(store.useProjectTree.getState().mode).toBe("project");
  });

  it("leaves the native list intact when the plugin returns a cycle or an unknown reference", async () => {
    let answer: panes.ProjectViewProjectionNode[] = [
      { kind: "virtualFolder", id: "cycle", parent: "cycle", label: "cycle" },
      { kind: "existingNode", id: file, parent: "cycle" },
    ];
    const modify = vi.fn<panes.ProjectViewPane["modifyChildren"]>(async (parent) =>
      parent.path === folder ? answer : null,
    );
    const id = show(modify);
    await vi.waitFor(() => expect(modify.mock.calls.some(([p]) => p.path === folder)).toBe(true));
    expect(
      store
        .currentModel()
        .children.get(folder)
        ?.map((entry) => entry.path),
    ).toEqual([file, second]);
    answer = [{ kind: "existingNode", id: "/p/foreign.go" }];
    panes.refreshProjectView(id, folder);
    await vi.waitFor(() => expect(modify.mock.calls.filter(([p]) => p.path === folder)).toHaveLength(2));
    expect(
      store
        .currentModel()
        .children.get(folder)
        ?.map((entry) => entry.path),
    ).toEqual([file, second]);
  });

  it("discards a superseded answer when refreshing a directory during a provider request", async () => {
    let finishOld!: (answer: panes.ProjectViewProjectionNode[]) => void;
    const old = new Promise<panes.ProjectViewProjectionNode[]>((resolve) => {
      finishOld = resolve;
    });
    let originalSignal: AbortSignal | undefined;
    const id = show(async (parent, _children, _settings, signal) => {
      if (parent.path !== folder) return null;
      if (originalSignal) return group("Updated");
      originalSignal = signal;
      return old;
    });
    await vi.waitFor(() => expect(originalSignal).toBeDefined());
    expect(panes.refreshProjectView(id, folder)).toBe(true);
    expect(originalSignal?.aborted).toBe(true);
    const folderLabel = () =>
      [...store.currentModel().byKey.values()].find((node) => node.virtualFolderId === "A")?.label;
    await vi.waitFor(() => expect(folderLabel()).toBe("Updated"));
    finishOld(group("Outdated"));
    await old;
    await Promise.resolve();
    expect(folderLabel()).toBe("Updated");
  });

  it("expands projected virtual descendants of a native directory within the action's limit", async () => {
    show(async (parent) => (parent.path === folder ? group() : null));
    store.setExpanded(new Set([root]));
    await store.expandAll(folder, 2);
    const model = store.currentModel();
    const mod = model.children.get(folder)![0]!;
    const a = model.children.get(mod.key)?.[0];
    expect(mod.virtualFolder).toBe(true);
    expect(a?.virtualFolder).toBe(true);
    expect(store.useProjectTree.getState().expanded.has(mod.key)).toBe(true);
    expect(store.useProjectTree.getState().expanded.has(a!.key)).toBe(false);

    store.setSelection(new Set([folder]), folder);
    await store.expandSelected();
    expect(store.useProjectTree.getState().expanded.has(a!.key)).toBe(true);
  });

  it("keeps a plugin pane selected across restarts and plugin reloads", async () => {
    const id = panes.projectViewPaneId("test.persist", "view");
    dispose.push(store.startProjectViewPanes());
    dispose.push(panes.registerProjectViewPane({ id, title: "Persist", weight: 10, modifyChildren: async () => null }));
    store.setViewMode(id);
    expect(localStorage.getItem("openidea.projectTree.mode")).toBe(JSON.stringify(id));

    // The plugin unloads (reload, update, restart before it loads): Project shows,
    // but the stored pane id survives.
    const unregister = dispose.pop()!;
    unregister();
    await vi.waitFor(() => expect(store.useProjectTree.getState().mode).toBe("project"));
    expect(localStorage.getItem("openidea.projectTree.mode")).toBe(JSON.stringify(id));

    // The plugin loads again (or after a restart): the stored pane is selected.
    dispose.push(panes.registerProjectViewPane({ id, title: "Persist", weight: 10, modifyChildren: async () => null }));
    await vi.waitFor(() => expect(store.useProjectTree.getState().mode).toBe(id));
  });

  it("drops the stored plugin pane once another view is chosen", async () => {
    const id = panes.projectViewPaneId("test.drop", "view");
    dispose.push(store.startProjectViewPanes());
    dispose.push(panes.registerProjectViewPane({ id, title: "Drop", weight: 10, modifyChildren: async () => null }));
    store.setViewMode(id);
    const unregister = dispose.pop()!;
    unregister();
    await vi.waitFor(() => expect(store.useProjectTree.getState().mode).toBe("project"));

    store.setViewMode("project");
    expect(localStorage.getItem("openidea.projectTree.mode")).toBe(JSON.stringify("project"));
    store.setViewMode("projectFiles");
    expect(localStorage.getItem("openidea.projectTree.mode")).toBe(JSON.stringify("projectFiles"));
    dispose.push(panes.registerProjectViewPane({ id, title: "Drop", weight: 10, modifyChildren: async () => null }));
    await Promise.resolve();
    expect(store.useProjectTree.getState().mode).toBe("projectFiles");
  });
});
