import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import type { View, ViewEvent } from "@/bindings";
import { getContext, setContext } from "@/platform/context";
import { usePlugins } from "../store";
import { executeAction, executeActionFrom, getAction, registerAction } from "@/platform/actions";
import { bindingsFor, effectiveBindings, registerExtensionBindings, useKeymap } from "@/platform/keymap";
import { gitBranchActions } from "@/workbench/gitActions";
import {
  clearTextEditorWrapperOverrides,
  provideProjectViewSelection,
  menuGroupItems,
  registerFileEditorProvider,
  registerTextEditorWrapper,
  textEditorWrapperFor,
  useMenuSlotItems,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "../backend";
import { commandArgs, defineBuiltinUiPoints } from "../points";
import { clearUiContributions, syncUiContributions } from "../projection";
import { pluginMenuItems, pluginViewItemMenuItems, startViewUi, withPluginSetting } from "../uiPoints";
import { matchesPattern } from "../views/customEditor";
import { FRAME_CSP, FRAME_TAG, frameDocument, frameTheme, type FrameTheme } from "../views/frame";
import { focusedViewItem } from "../views/focusedItem";
import { PluginView, treeNodes, wantedViewport } from "../views/PluginView";
import { bumpView } from "../views/viewStore";

let undefinePoints: () => void = () => {};

beforeEach(() => {
  undefinePoints = defineBuiltinUiPoints();
});

afterEach(() => {
  clearUiContributions();
  clearTextEditorWrapperOverrides();
  undefinePoints();
  setPluginsBackend(null);
});

function backendWith(render: (view: string) => View, events: ViewEvent[] = []): PluginsBackend {
  const base = createMemoryPluginsBackend([]);
  return {
    ...base,
    renderView: vi.fn(async (_p: string, view: string) => render(view)),
    viewEvent: vi.fn(async (_p: string, _v: string, e: ViewEvent) => void events.push(e)),
  };
}

describe("view helpers", () => {
  it("scopes a Tools submenu to the plugin's own commands and disposes its children", () => {
    const plugin = { id: "notes", name: "Notes", status: "active", enabled: true } as Parameters<
      typeof syncUiContributions
    >[1][number];
    const slot = "pluginTools/plugin.notes.picker";
    syncUiContributions(
      [
        {
          pluginId: "notes",
          point: "toolsSubmenus",
          key: "picker",
          decl: { command: "picker", commands: ["new", "find"] },
        },
      ],
      [plugin],
    );
    expect(useMenuSlotItems.getState().slots[slot]?.map((i) => i.action)).toEqual([
      "plugin.notes.new",
      "plugin.notes.find",
    ]);
    syncUiContributions([], []);
    expect(useMenuSlotItems.getState().slots[slot] ?? []).toEqual([]);
  });

  it("builds the tree from the flat item list", () => {
    const item = (key: string, parent: string | null = null) => ({
      key,
      parent,
      label: key,
      icon: null,
      detail: null,
      expandable: false,
      expanded: false,
    });
    const roots = treeNodes([item("a"), item("a/1", "a"), item("b"), item("x", "missing")]);
    expect(roots.map((n) => n.item.key)).toEqual(["a", "b", "x"]);
    expect(roots[0]!.children.map((n) => n.item.key)).toEqual(["a/1"]);
  });

  it("asks for the visible table rows plus some around them", () => {
    expect(wantedViewport(0, 20, 10)).toEqual({ firstRow: 0, rows: 10 });
    expect(wantedViewport(1000, 20, 5000)).toEqual({ firstRow: 950, rows: 120 });
  });

  it("confines HTML bodies: CSP without network, a message bridge", () => {
    const doc = frameDocument("<p>hi</p>", { dark: true, vars: {} });
    expect(doc).toContain(`content="${FRAME_CSP}"`);
    expect(FRAME_CSP).toContain("default-src 'none'");
    expect(FRAME_CSP).not.toMatch(/https?:|connect-src|blob:/);
    expect(doc).toContain("window.openidea = Object.freeze");
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<p>hi</p>"));
  });

  it("reads the frame theme from the IDE tokens, resolved and sanitised", () => {
    const root = document.documentElement;
    const before = root.dataset.theme;
    root.style.setProperty("--fg", "#112233");
    root.style.setProperty("--font-ui", "Inter, sans-serif");
    root.style.setProperty("--font-mono", "x}</style><script>alert(1)</script>");
    try {
      root.dataset.theme = "light";
      const light = frameTheme();
      expect(light.dark).toBe(false);
      expect(light.vars["--openidea-fg"]).toBe("rgb(17, 34, 51)");
      expect(light.vars["--openidea-font-ui"]).toBe("Inter, sans-serif");
      expect(light.vars).not.toHaveProperty("--openidea-font-mono");
      root.dataset.theme = "dark";
      root.dataset.contrast = "high";
      expect(frameTheme().dark).toBe(true);
    } finally {
      for (const p of ["--fg", "--font-ui", "--font-mono"]) root.style.removeProperty(p);
      delete root.dataset.contrast;
      if (before === undefined) delete root.dataset.theme;
      else root.dataset.theme = before;
    }
  });

  it("puts the theme into the frame document without letting a value end the script", () => {
    const doc = frameDocument("<p>hi</p>", { dark: true, vars: { "--openidea-fg": "</script><b>" } });
    expect(doc).toContain('<html data-theme="dark">');
    expect(doc).not.toContain("</script><b>");
    expect(doc).toContain("\\u003c/script>");
  });

  it("applies posted themes inside the frame, replacing the previous variables", () => {
    const doc = frameDocument("", {
      dark: false,
      vars: { "--openidea-fg": "rgb(1, 2, 3)", "--openidea-accent": "red" },
    });
    const script = /<script>([\s\S]*)<\/script>/.exec(doc)![1]!;
    const root = document.documentElement;
    const before = root.dataset.theme;
    const seen: unknown[] = [];
    try {
      new Function(script)();
      const api = (
        window as unknown as { openidea: { theme: FrameTheme; onThemeChange(fn: (t: FrameTheme) => void): void } }
      ).openidea;
      expect(root.style.getPropertyValue("--openidea-fg")).toBe("rgb(1, 2, 3)");
      expect(api.theme.dark).toBe(false);
      api.onThemeChange((t) => seen.push(t));
      // jsdom's postMessage has no `source`, so dispatch the event as the parent would.
      const send = (t: unknown) =>
        window.dispatchEvent(new MessageEvent("message", { data: { tag: FRAME_TAG, theme: t }, source: window }));
      send({ dark: true, vars: { "--openidea-fg": "rgb(9, 9, 9)", "--not-ours": "x" } });
      expect(root.dataset.theme).toBe("dark");
      expect(root.style.getPropertyValue("--openidea-fg")).toBe("rgb(9, 9, 9)");
      expect(root.style.getPropertyValue("--openidea-accent")).toBe("");
      expect(root.style.getPropertyValue("--not-ours")).toBe("");
      expect(seen).toHaveLength(1);
    } finally {
      for (const p of ["--openidea-fg", "--openidea-accent"]) root.style.removeProperty(p);
      delete (window as unknown as { openidea?: unknown }).openidea;
      if (before === undefined) delete root.dataset.theme;
      else root.dataset.theme = before;
    }
  });

  it("matches custom editor file name patterns", () => {
    expect(matchesPattern("*.csv", "People.CSV")).toBe(true);
    expect(matchesPattern("*.{csv,tsv}", "a.tsv")).toBe(true);
    expect(matchesPattern("data?.csv", "data1.csv")).toBe(true);
    expect(matchesPattern("*.csv", "a.csv.bak")).toBe(false);
  });

  it("stores plugin settings under the plugin's id, dropping defaults", () => {
    const one = withPluginSetting(undefined, "p.x", "watch", false);
    expect(one).toEqual({ "p.x": { watch: false } });
    expect(withPluginSetting(one, "p.x", "watch", null)).toEqual({});
  });
});

describe("plugin keymaps", () => {
  afterEach(() => useKeymap.setState({ extensions: {}, overrides: {} }));

  it("adds a plugin's shortcut below the IDE's, never taking a used keystroke", () => {
    const taken = effectiveBindings()[0]!;
    const offFree = registerExtensionBindings("plugin.p.free", ["Ctrl+Alt+Shift+F11"]);
    const offTaken = registerExtensionBindings("plugin.p.taken", [taken[0]]);
    expect(bindingsFor("plugin.p.free")).toEqual(["Ctrl+Alt+Shift+F11"]);
    expect(bindingsFor("plugin.p.taken")).toEqual([]);
    useKeymap.setState({ overrides: { "plugin.p.free": [] } });
    expect(bindingsFor("plugin.p.free")).toEqual([]);
    offFree();
    offTaken();
    expect(useKeymap.getState().extensions).toEqual({});
  });
});

describe("plugin menus", () => {
  it("passes focused Project paths to resource shortcuts without overriding explicit arguments", async () => {
    const runCommand = vi.fn().mockResolvedValue(null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    const plugin = { id: "p", name: "P", enabled: true, status: "active" } as Parameters<
      typeof syncUiContributions
    >[1][number];
    const ui = [
      { pluginId: "p", point: "commands", key: "protect", decl: { id: "protect", title: "Protect" } },
      { pluginId: "p", point: "commands", key: "other", decl: { id: "other", title: "Other" } },
      {
        pluginId: "p",
        point: "menus",
        key: "projectView.context/protect",
        decl: { menu: "projectView.context", command: "protect" },
      },
    ];
    const previous = usePlugins.getState().ui;
    const focus = getContext().projectViewFocus;
    let paths = ["/work/docs"];
    const off = provideProjectViewSelection(() => paths);
    try {
      usePlugins.setState({ ui });
      syncUiContributions(ui, [plugin]);
      setContext("projectViewFocus", true);
      await executeActionFrom("keyboard", "plugin.p.protect");
      expect(runCommand).toHaveBeenLastCalledWith("p", "protect", "/work/docs", null, paths);
      paths = ["/work/docs", "/work/notes"];
      await executeActionFrom("keyboard", "plugin.p.protect");
      expect(runCommand).toHaveBeenLastCalledWith("p", "protect", "/work/docs", null, paths);
      await executeAction("plugin.p.protect", "explicit");
      expect(runCommand).toHaveBeenLastCalledWith("p", "protect", "explicit", null, []);
      await executeActionFrom("keyboard", "plugin.p.other");
      expect(runCommand).toHaveBeenLastCalledWith("p", "other", null, null, []);
      setContext("projectViewFocus", false);
      await executeActionFrom("keyboard", "plugin.p.protect");
      expect(runCommand).toHaveBeenLastCalledWith("p", "protect", null, null, []);
    } finally {
      off();
      setContext("projectViewFocus", focus);
      usePlugins.setState({ ui: previous });
    }
  });

  it("projects Git menu declarations and dispatches the captured branch to the plugin command", async () => {
    const runGitCommand = vi.fn().mockResolvedValue(null);
    const runCommand = vi.fn().mockResolvedValue(null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runGitCommand, runCommand });
    const plugin = { id: "p", name: "P", enabled: true, status: "active" } as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        { pluginId: "p", point: "commands", key: "compare", decl: { id: "compare", title: "Compare Revisions" } },
        { pluginId: "p", point: "commands", key: "export", decl: { id: "export", title: "Export Commit" } },
        {
          pluginId: "p",
          point: "menus",
          key: "git.branch.context/compare",
          decl: { menu: "git.branch.context", command: "compare", when: "workspaceOpen" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "git.log.context/export",
          decl: { menu: "git.log.context", command: "export", submenu: "PatchExport", when: "vcsKind == git" },
        },
      ],
      [plugin],
    );
    expect(gitBranchActions("git.branch.context")).toMatchObject([
      { id: "plugin.p.compare", pluginId: "p", title: "Compare Revisions", when: "workspaceOpen" },
    ]);
    expect(gitBranchActions("git.log.context")).toMatchObject([
      {
        id: "plugin.p.export",
        pluginId: "p",
        submenu: "PatchExport",
        when: "vcsKind == git",
      },
    ]);
    // Updating the command's title without changing the menu declaration leaves no stale cached label.
    syncUiContributions(
      [
        { pluginId: "p", point: "commands", key: "compare", decl: { id: "compare", title: "Compare Revisions" } },
        { pluginId: "p", point: "commands", key: "export", decl: { id: "export", title: "Export Selected Commits" } },
        {
          pluginId: "p",
          point: "menus",
          key: "git.branch.context/compare",
          decl: { menu: "git.branch.context", command: "compare", when: "workspaceOpen" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "git.log.context/export",
          decl: { menu: "git.log.context", command: "export", submenu: "PatchExport", when: "vcsKind == git" },
        },
      ],
      [plugin],
    );
    expect(gitBranchActions("git.log.context")[0]?.title).toBeUndefined();
    expect(getAction("plugin.p.export")?.title).toBe("Export Selected Commits");
    const gitAction = {
      repositories: ["/repo/a", "/repo/b"],
      branch: { name: "origin/release", fullRef: "refs/remotes/origin/release", remote: true },
    };
    await executeAction("plugin.p.compare", { gitAction });
    expect(runGitCommand).toHaveBeenCalledWith("p", "compare", gitAction, null);
    const logAction = {
      repositories: ["/repo/a"],
      branch: null,
      commits: [{ repository: "/repo/a", hash: "a".repeat(40), subject: "feat: commit" }],
    };
    await executeAction("plugin.p.export", { gitAction: logAction });
    expect(runGitCommand).toHaveBeenCalledWith("p", "export", logAction, null);
    expect(runCommand).not.toHaveBeenCalled();
    await executeAction("plugin.p.compare");
    expect(runCommand).toHaveBeenCalledWith("p", "compare", null, null, []);
  });

  it("unpacks command arguments", () => {
    expect(commandArgs("x")).toEqual(["x", []]);
    expect(commandArgs({ path: "/a", paths: ["/a", "/b"] })).toEqual(["/a", ["/a", "/b"]]);
    expect(commandArgs(undefined)).toEqual([null, []]);
    expect(commandArgs({ path: 3 })).toEqual([null, []]);
  });

  it("passes project view metadata to commands that opt in and keeps their selected paths", () => {
    const offRich = registerAction({ id: "plugin.p.rich", title: "Rich", run: () => {} });
    const offLegacy = registerAction({ id: "plugin.p.legacy", title: "Legacy", run: () => {} });
    const plugin = { id: "p", name: "P", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        {
          pluginId: "p",
          point: "menus",
          key: "projectView.context/rich",
          decl: {
            menu: "projectView.context",
            command: "rich",
            projectViewContext: true,
            when: "projectViewId == 'plugin:p:groups'",
          },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "projectView.context/legacy",
          decl: { menu: "projectView.context", command: "legacy" },
        },
      ],
      [plugin],
    );
    try {
      const context = {
        viewId: "plugin:p:groups",
        nodes: [{ id: "/p/mod_A_1.go", kind: "file" as const, path: "/p/mod_A_1.go" }],
      };
      const physical = pluginMenuItems("projectView", ["/p/mod_A_1.go"], undefined, [false], context);
      expect(physical).toMatchObject([
        { action: "plugin.p.rich", arg: { projectView: context } },
        { action: "plugin.p.legacy", arg: { path: "/p/mod_A_1.go" } },
      ]);
      expect(commandArgs(physical[0] && "arg" in physical[0] ? physical[0].arg : undefined)).toEqual([
        JSON.stringify(context),
        ["/p/mod_A_1.go"],
      ]);

      const virtual = { viewId: context.viewId, nodes: [{ id: "mod/A", kind: "virtualFolder" as const }] };
      expect(pluginMenuItems("projectView", [], undefined, [], virtual)).toMatchObject([
        { action: "plugin.p.rich", arg: { projectView: virtual, paths: [] } },
      ]);
    } finally {
      offLegacy();
      offRich();
    }
  });

  it("projects context menu entries for their command's action", () => {
    const off = registerAction({ id: "plugin.p.check", title: "Check", run: () => {} });
    const plugin = {
      id: "p",
      name: "P",
      status: "active",
      enabled: true,
    } as unknown as Parameters<typeof syncUiContributions>[1][number];
    syncUiContributions(
      [
        {
          pluginId: "p",
          point: "menus",
          key: "projectView.context/check",
          decl: { menu: "projectView.context", command: "check" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/check",
          decl: { menu: "editor.context", command: "check", when: "false" },
        },
      ],
      [plugin],
    );
    expect(pluginMenuItems("projectView", ["/p/a.java"])).toEqual([
      { kind: "action", action: "plugin.p.check", arg: { path: "/p/a.java", paths: ["/p/a.java"] } },
    ]);
    expect(pluginMenuItems("projectView", ["/p/a.java", "/p/b.java"])[0]).toMatchObject({
      arg: { path: "/p/a.java", paths: ["/p/a.java", "/p/b.java"] },
    });
    expect(pluginMenuItems("editor", ["/p/a.java"])).toEqual([]);
    syncUiContributions(
      [
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/always",
          decl: { menu: "editor.context", command: "check" },
        },
      ],
      [plugin],
    );
    expect(pluginMenuItems("editor", ["/p/a.java"])).toEqual([
      { kind: "action", action: "plugin.p.check", arg: undefined },
    ]);
    off();
  });

  it("projects rendered-doc menu entries with the doc context and its translated key", () => {
    const off = registerAction({ id: "plugin.p.translateDoc", title: "Translate Documentation", run: () => {} });
    const plugin = { id: "p", name: "P", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        {
          pluginId: "p",
          point: "menus",
          key: "renderedDoc.context/translate",
          decl: {
            menu: "renderedDoc.context",
            command: "translateDoc",
            when: "editorRenderedDoc && !editorRenderedDocTranslated",
          },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "renderedDoc.context/show",
          decl: {
            menu: "renderedDoc.context",
            command: "translateDoc",
            when: "editorRenderedDoc && editorRenderedDocTranslated",
          },
        },
      ],
      [plugin],
    );
    const doc = {
      path: "/p/A.java",
      language: "java",
      style: "block",
      start: 3,
      end: 12,
      text: "/** Doc. */",
      html: "<p>Doc.</p>",
      translated: false,
    };
    const items = pluginMenuItems("renderedDoc", ["/p/A.java"], undefined, undefined, undefined, doc);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "action", action: "plugin.p.translateDoc", arg: JSON.stringify(doc) });
    const shown = pluginMenuItems("renderedDoc", ["/p/A.java"], undefined, undefined, undefined, {
      ...doc,
      translated: true,
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ kind: "action", action: "plugin.p.translateDoc" });
    expect(pluginMenuItems("renderedDoc", ["/p/A.java"])).toEqual([]);
    off();
  });

  it("projects Open In entries with the file as argument", () => {
    const off = registerAction({ id: "plugin.b.show", title: "BPMN Files", run: () => {} });
    const plugin = { id: "b", name: "B", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [{ pluginId: "b", point: "menus", key: "openIn/show", decl: { menu: "openIn", command: "show" } }],
      [plugin],
    );
    expect(pluginMenuItems("openIn", ["/p/a.bpmn"], { line: 3, column: 0 })).toEqual([
      { kind: "action", action: "plugin.b.show", arg: { path: "/p/a.bpmn", paths: ["/p/a.bpmn"], line: 3, column: 0 } },
    ]);
    expect(pluginMenuItems("projectView", ["/p/a.bpmn"])).toEqual([]);
    off();
  });

  it("evaluates resource when keys for projectView, editorTab, editor, and openIn", () => {
    const off = registerAction({ id: "plugin.res.gen", title: "Generate XML", run: () => {} });
    const plugin = { id: "res", name: "Res", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        {
          pluginId: "res",
          point: "menus",
          key: "projectView.context/xml",
          decl: {
            menu: "projectView.context",
            command: "gen",
            when: "resourceExtname == .xml && !resourceIsDir && resourceSelectionCount == 1",
          },
        },
        {
          pluginId: "res",
          point: "menus",
          key: "editorTab.context/mapper",
          decl: {
            menu: "editorTab.context",
            command: "gen",
            when: "resourceFilename == UserMapper.xml && resourceDir == /p/mappers",
          },
        },
        {
          pluginId: "res",
          point: "menus",
          key: "editor.context/mapper",
          decl: { menu: "editor.context", command: "gen", when: "resourceExtname == .xml" },
        },
        {
          pluginId: "res",
          point: "menus",
          key: "openIn/mapper",
          decl: {
            menu: "openIn",
            command: "gen",
            when: "resourcePath == /p/mappers/UserMapper.xml",
          },
        },
      ],
      [plugin],
    );
    expect(pluginMenuItems("projectView", ["/p/mappers/UserMapper.xml"], undefined, [false])).toEqual([
      {
        kind: "action",
        action: "plugin.res.gen",
        arg: { path: "/p/mappers/UserMapper.xml", paths: ["/p/mappers/UserMapper.xml"] },
      },
    ]);
    expect(pluginMenuItems("projectView", ["/p/mappers/UserMapper.xml"], undefined, [true])).toEqual([]);
    expect(
      pluginMenuItems("projectView", ["/p/mappers/UserMapper.xml", "/p/mappers/Other.xml"], undefined, [false, false]),
    ).toEqual([]);
    expect(pluginMenuItems("editorTab", ["/p/mappers/UserMapper.xml"], undefined, [false])).toEqual([
      {
        kind: "action",
        action: "plugin.res.gen",
        arg: { path: "/p/mappers/UserMapper.xml", paths: ["/p/mappers/UserMapper.xml"] },
      },
    ]);
    expect(pluginMenuItems("editorTab", ["/p/other/UserMapper.xml"], undefined, [false])).toEqual([]);
    // The editor menu runs on the focused editor, so it carries the file only to the `when`.
    expect(pluginMenuItems("editor", ["/p/mappers/UserMapper.xml"], undefined, [false])).toEqual([
      { kind: "action", action: "plugin.res.gen" },
    ]);
    expect(pluginMenuItems("editor", ["/p/mappers/UserMapper.java"], undefined, [false])).toEqual([]);
    expect(pluginMenuItems("openIn", ["/p/mappers/UserMapper.xml"], { line: 1, column: 0 }, [false])).toEqual([
      {
        kind: "action",
        action: "plugin.res.gen",
        arg: { path: "/p/mappers/UserMapper.xml", paths: ["/p/mappers/UserMapper.xml"], line: 1, column: 0 },
      },
    ]);
    expect(pluginMenuItems("openIn", ["/p/mappers/Other.xml"], { line: 1, column: 0 }, [false])).toEqual([]);
    off();
  });

  it("projects changes and Git Log file menu entries with their paths", () => {
    const off = registerAction({ id: "plugin.exp.export", title: "Export", run: () => {} });
    const plugin = { id: "exp", name: "Export", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        {
          pluginId: "exp",
          point: "menus",
          key: "changes.context/export",
          decl: { menu: "changes.context", command: "export", when: "resourceExtname == .java" },
        },
        {
          pluginId: "exp",
          point: "menus",
          key: "git.log.changes.context/export",
          decl: { menu: "git.log.changes.context", command: "export" },
        },
      ],
      [plugin],
    );
    expect(pluginMenuItems("changes", ["/p/A.java"])).toEqual([
      { kind: "action", action: "plugin.exp.export", arg: { path: "/p/A.java", paths: ["/p/A.java"] } },
    ]);
    expect(pluginMenuItems("changes", ["/p/A.txt"])).toEqual([]);
    expect(pluginMenuItems("changes", [])).toEqual([]);
    expect(pluginMenuItems("gitLogChanges", ["/p/A.java", "/p/B.java"])).toEqual([
      {
        kind: "action",
        action: "plugin.exp.export",
        arg: { path: "/p/A.java", paths: ["/p/A.java", "/p/B.java"] },
      },
    ]);
    expect(pluginMenuItems("gitLogChanges", [])).toEqual([]);
    off();
  });

  it("registers plugin menus in the changes context menu groups", () => {
    const dispose = startViewUi(() => {});
    const off = registerAction({ id: "plugin.exp.export", title: "Export", run: () => {} });
    const plugin = { id: "exp", name: "Export", status: "active", enabled: true } as unknown as Parameters<
      typeof syncUiContributions
    >[1][number];
    syncUiContributions(
      [
        {
          pluginId: "exp",
          point: "menus",
          key: "changes.context/export",
          decl: { menu: "changes.context", command: "export" },
        },
        {
          pluginId: "exp",
          point: "menus",
          key: "git.log.changes.context/export",
          decl: { menu: "git.log.changes.context", command: "export" },
        },
      ],
      [plugin],
    );
    try {
      const entry = {
        kind: "action",
        action: "plugin.exp.export",
        arg: { path: "/p/A.java", paths: ["/p/A.java"] },
      };
      expect(menuGroupItems("changes", { paths: ["/p/A.java"] })).toContainEqual(entry);
      expect(menuGroupItems("gitLogChanges", { paths: ["/p/A.java"] })).toContainEqual(entry);
      expect(menuGroupItems("changes", { paths: [] })).toEqual([]);
      expect(menuGroupItems("gitLogChanges", { paths: [] })).toEqual([]);
    } finally {
      syncUiContributions([], []);
      off();
      dispose();
    }
  });

  it("projects view item menu entries with the item key as argument", () => {
    const off = registerAction({ id: "plugin.k.logs", title: "Logs", run: () => {} });
    syncUiContributions(
      [
        {
          pluginId: "k",
          point: "menus",
          key: "viewItem.context/res/logs",
          decl: {
            menu: "viewItem.context",
            view: "res",
            command: "logs",
            when: "viewItemKind == pod",
          },
        },
      ],
      [
        { id: "k", name: "K", status: "active", enabled: true } as unknown as Parameters<
          typeof syncUiContributions
        >[1][number],
      ],
    );
    expect(pluginViewItemMenuItems("k", "res", "pod:default:nginx")).toEqual([
      { kind: "action", action: "plugin.k.logs", arg: "pod:default:nginx" },
    ]);
    expect(pluginViewItemMenuItems("k", "res", "svc:default/web")).toEqual([]);
    expect(pluginViewItemMenuItems("k", "other", "pod:x")).toEqual([]);
    expect(pluginViewItemMenuItems("other", "res", "pod:x")).toEqual([]);
    expect(pluginMenuItems("projectView", ["/p/a"])).toEqual([]);
    off();
  });

  it("groups one plugin's entries that name the same submenu", () => {
    const off = [
      registerAction({ id: "plugin.p.watch", title: "Watch", category: "P", run: () => {} }),
      registerAction({ id: "plugin.p.trace", title: "Trace", category: "P", run: () => {} }),
      registerAction({ id: "plugin.p.single", title: "Single", category: "P", run: () => {} }),
      registerAction({ id: "plugin.p.plain", title: "Plain", category: "P", run: () => {} }),
    ];
    const plugin = {
      id: "p",
      name: "P",
      status: "active",
      enabled: true,
    } as unknown as Parameters<typeof syncUiContributions>[1][number];
    syncUiContributions(
      [
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/watch",
          decl: { menu: "editor.context", command: "watch", submenu: "Arthas" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/trace",
          decl: { menu: "editor.context", command: "trace", submenu: "Arthas" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/single",
          decl: { menu: "editor.context", command: "single", submenu: "Other" },
        },
        {
          pluginId: "p",
          point: "menus",
          key: "editor.context/plain",
          decl: { menu: "editor.context", command: "plain" },
        },
      ],
      [plugin],
    );
    expect(pluginMenuItems("editor", ["/p/a.java"])).toEqual([
      {
        kind: "item",
        label: "Arthas",
        verbatim: true,
        submenu: [
          { kind: "action", action: "plugin.p.watch", arg: undefined },
          { kind: "action", action: "plugin.p.trace", arg: undefined },
        ],
      },
      { kind: "action", action: "plugin.p.single", arg: undefined },
      { kind: "action", action: "plugin.p.plain", arg: undefined },
    ]);
    for (const dispose of off) dispose();
  });
});

describe("PluginView", () => {
  afterEach(() => hideContextMenu());

  it("renders a tree and sends expand / activate", async () => {
    const events: ViewEvent[] = [];
    const tree: View = {
      toolbar: [{ id: "refresh", label: "Refresh", icon: "refresh", enabled: true }],
      body: {
        kind: "tree",
        value: [
          {
            key: "ns",
            parent: null,
            label: "default",
            icon: null,
            detail: "3 pods",
            expandable: true,
            expanded: false,
          },
        ],
      },
      status: "1 namespace",
    };
    setPluginsBackend(backendWith(() => tree, events));
    const user = userEvent.setup();
    render(<PluginView pluginId="jobs" view="jobs" label="Jobs" />);
    expect(await screen.findByText("default")).toBeInTheDocument();
    expect(screen.getByText("1 namespace")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(events).toContainEqual({ kind: "button", id: "refresh" }));
  });

  it("gives a shortcut-run command the selected item of the plugin's focused view", async () => {
    const item = (key: string, label: string) => ({
      key,
      parent: null,
      label,
      icon: null,
      detail: null,
      expandable: false,
      expanded: false,
    });
    const tree: View = {
      toolbar: [],
      body: { kind: "tree", value: [item("task:build", "build"), item("task:test", "test")] },
      status: null,
    };
    const backend = backendWith(() => tree);
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...backend, runCommand });
    syncUiContributions(
      [
        { pluginId: "jobs", point: "commands", key: "open", decl: { id: "open", title: "Open Source" } },
        { pluginId: "jobs", point: "commands", key: "sync", decl: { id: "sync", title: "Sync" } },
        {
          pluginId: "jobs",
          point: "menus",
          key: "viewItem.context/tasks/open",
          decl: { menu: "viewItem.context", view: "tasks", command: "open", when: "viewItemKind == task" },
        },
      ],
      [
        { id: "jobs", name: "Jobs", status: "active", enabled: true } as unknown as Parameters<
          typeof syncUiContributions
        >[1][number],
      ],
    );
    const user = userEvent.setup();
    render(
      <PluginView
        pluginId="jobs"
        view="tasks"
        label="Tasks"
        itemMenu={(key) => pluginViewItemMenuItems("jobs", "tasks", key)}
      />,
    );
    expect(focusedViewItem("jobs", "plugin.jobs.open")).toBeNull();
    await user.click(await screen.findByText("test"));
    await waitFor(() => expect(focusedViewItem("jobs", "plugin.jobs.open")).toBe("task:test"));
    expect(focusedViewItem("other", "plugin.other.open")).toBeNull();
    // Only a command the item's menu offers gets the item.
    expect(focusedViewItem("jobs", "plugin.jobs.sync")).toBeNull();
    await executeAction("plugin.jobs.sync");
    expect(runCommand).toHaveBeenLastCalledWith("jobs", "sync", null, null, []);
    await executeAction("plugin.jobs.open");
    expect(runCommand).toHaveBeenLastCalledWith("jobs", "open", "task:test", null, []);
    // A menu's own argument wins over the focused view.
    await executeAction("plugin.jobs.open", "task:build");
    expect(runCommand).toHaveBeenLastCalledWith("jobs", "open", "task:build", null, []);
    // Focus elsewhere: nothing selected for the command.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(focusedViewItem("jobs", "plugin.jobs.open")).toBeNull();
    await executeAction("plugin.jobs.open");
    expect(runCommand).toHaveBeenLastCalledWith("jobs", "open", null, null, []);
  });

  it("opens the item menu on right-click", async () => {
    const tree: View = {
      toolbar: [],
      body: {
        kind: "tree",
        value: [
          { key: "ns", parent: null, label: "default", icon: null, detail: null, expandable: false, expanded: false },
        ],
      },
      status: null,
    };
    setPluginsBackend(backendWith(() => tree));
    const itemMenu = vi.fn((key: string) => (key === "ns" ? [{ label: "Describe", run: () => {} }] : []));
    render(
      <>
        <PluginView pluginId="jobs" view="jobs" itemMenu={itemMenu} />
        <ContextMenuHost />
      </>,
    );
    await userEvent.pointer({ keys: "[MouseRight]", target: await screen.findByText("default") });
    expect(itemMenu).toHaveBeenCalledWith("ns");
    expect(await screen.findByText("Describe")).toBeTruthy();
  });

  it("opens the item menu on a list row, and none when it has no entries", async () => {
    const list: View = {
      toolbar: [],
      body: {
        kind: "list",
        value: [
          { key: "a", label: "Alpha", icon: null, detail: null },
          { key: "b", label: "Beta", icon: null, detail: null },
        ],
      },
      status: null,
    };
    setPluginsBackend(backendWith(() => list));
    const itemMenu = vi.fn((key: string) => (key === "a" ? [{ label: "Open Alpha", run: () => {} }] : []));
    render(
      <>
        <PluginView pluginId="jobs" view="jobs" itemMenu={itemMenu} />
        <ContextMenuHost />
      </>,
    );
    await userEvent.pointer({ keys: "[MouseRight]", target: await screen.findByText("Alpha") });
    expect(itemMenu).toHaveBeenCalledWith("a");
    expect(await screen.findByText("Open Alpha")).toBeTruthy();
    hideContextMenu();
    await userEvent.pointer({ keys: "[MouseRight]", target: screen.getByText("Beta") });
    expect(itemMenu).toHaveBeenCalledWith("b");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("edits a table cell and renders again when the plugin refreshes", async () => {
    const events: ViewEvent[] = [];
    let city = "London";
    const table = (): View => ({
      toolbar: [],
      body: {
        kind: "table",
        value: {
          columns: ["name", "city"],
          totalRows: 1,
          firstRow: 0,
          rows: [["Ada", city]],
          editable: true,
          sortable: false,
          sort: null,
        },
      },
      status: null,
    });
    const backend = backendWith(table, events);
    setPluginsBackend(backend);
    const user = userEvent.setup();
    render(<PluginView pluginId="csv" view="table" doc={7} />);
    await user.dblClick(await screen.findByText("London"));
    const input = screen.getByLabelText("Cell value");
    expect(events.some((e) => e.kind === "tableActivate")).toBe(false);
    await user.clear(input);
    await user.type(input, "Paris{Enter}");
    await waitFor(() => expect(events).toContainEqual({ kind: "cell", row: 0, column: 1, value: "Paris" }));
    expect(backend.viewEvent).toHaveBeenCalledWith("csv", "table", expect.anything(), 7);
    city = "Paris";
    bumpView("csv", "table");
    expect(await screen.findByText("Paris")).toBeInTheDocument();
  });

  it("sorts a sortable table from its column headers, inverting on a second click", async () => {
    const events: ViewEvent[] = [];
    let sort: { column: number; descending: boolean } | null = null;
    const table = (): View => ({
      toolbar: [],
      body: {
        kind: "table",
        value: {
          columns: ["ext", "files"],
          totalRows: 1,
          firstRow: 0,
          rows: [["rs", "2"]],
          editable: false,
          sortable: true,
          sort,
        },
      },
      status: null,
    });
    setPluginsBackend(backendWith(table, events));
    const user = userEvent.setup();
    const { container } = render(<PluginView pluginId="ext" view="counts" />);
    const header = await screen.findByRole("columnheader", { name: "files" });

    await user.click(header);
    await waitFor(() => expect(events).toContainEqual({ kind: "sort", column: 1, descending: false }));

    sort = { column: 1, descending: false };
    bumpView("ext", "counts");
    await waitFor(() =>
      expect(screen.getByRole("columnheader", { name: "files" })).toHaveAttribute("aria-sort", "ascending"),
    );
    expect(container.querySelector('[aria-sort="ascending"] svg')).not.toBeNull();

    await user.click(screen.getByRole("columnheader", { name: "files" }));
    await waitFor(() => expect(events).toContainEqual({ kind: "sort", column: 1, descending: true }));

    sort = { column: 1, descending: true };
    bumpView("ext", "counts");
    await waitFor(() =>
      expect(screen.getByRole("columnheader", { name: "files" })).toHaveAttribute("aria-sort", "descending"),
    );

    // Another column starts over at ascending.
    await user.click(screen.getByRole("columnheader", { name: "ext" }));
    await waitFor(() => expect(events).toContainEqual({ kind: "sort", column: 0, descending: false }));
    expect(events.filter((e) => e.kind === "sort")).toHaveLength(3);
  });

  it("applies persisted column widths to headers and data cells", async () => {
    localStorage.setItem("openidea.plugins.tableWidths.review/comments", JSON.stringify({ 0: 320 }));
    const table = (): View => ({
      toolbar: [],
      body: {
        kind: "table",
        value: {
          columns: ["Comment", "Author"],
          totalRows: 1,
          firstRow: 0,
          rows: [["fix this", "alice"]],
          editable: false,
          sortable: false,
          sort: null,
        },
      },
      status: null,
    });
    setPluginsBackend(backendWith(table));
    render(<PluginView pluginId="review" view="comments" />);
    const header = await screen.findByRole("columnheader", { name: "Comment" });
    expect(header).toHaveStyle({ flexBasis: "320px" });
    expect(screen.getByRole("gridcell", { name: "fix this" })).toHaveStyle({ flexBasis: "320px" });
    const divider = header.querySelector('[role="separator"]');
    expect(divider).toHaveAttribute("aria-valuenow", "320");
    localStorage.clear();
  });

  it("keeps plain table headers inert", async () => {
    const events: ViewEvent[] = [];
    const table = (): View => ({
      toolbar: [],
      body: {
        kind: "table",
        value: {
          columns: ["name", "city"],
          totalRows: 1,
          firstRow: 0,
          rows: [["Ada", "London"]],
          editable: false,
          sortable: false,
          sort: null,
        },
      },
      status: null,
    });
    setPluginsBackend(backendWith(table, events));
    const user = userEvent.setup();
    render(<PluginView pluginId="csv" view="table" />);
    await user.click(await screen.findByRole("columnheader", { name: "city" }));
    expect(events).toHaveLength(0);
  });

  it("keeps an HTML body loaded across theme switches and posts the new theme to it", async () => {
    const html: View = { toolbar: [], body: { kind: "html", value: "<p>chart</p>" }, status: null };
    setPluginsBackend(backendWith(() => html, []));
    const root = document.documentElement;
    const before = root.dataset.theme;
    root.dataset.theme = "light";
    try {
      const { container } = render(<PluginView pluginId="charts" view="chart" />);
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      const frame = container.querySelector("iframe")!;
      const srcDoc = frame.getAttribute("srcdoc");
      expect(srcDoc).toContain('<html data-theme="light">');
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      root.dataset.theme = "dark";
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith({ tag: FRAME_TAG, theme: expect.objectContaining({ dark: true }) }, "*"),
      );
      expect(frame.getAttribute("srcdoc")).toBe(srcDoc);
    } finally {
      if (before === undefined) delete root.dataset.theme;
      else root.dataset.theme = before;
    }
  });

  it("shows a message when the plugin fails", async () => {
    const base = createMemoryPluginsBackend([]);
    setPluginsBackend({ ...base, renderView: () => Promise.reject(new Error("boom")) });
    render(<PluginView pluginId="x" view="v" />);
    expect(await screen.findByText("boom")).toBeInTheDocument();
  });
});

describe("API 1.3 read-only values and table rows", () => {
  it("shows selectable labels and readonly text without sending field changes", async () => {
    const events: ViewEvent[] = [];
    setPluginsBackend(
      backendWith(
        () => ({
          toolbar: [],
          status: null,
          body: {
            kind: "form",
            value: [
              { key: "title", label: "Title", value: { kind: "label", value: "Merge request" } },
              {
                key: "author",
                label: "Author",
                value: { kind: "readonlyText", value: { text: "Ada", multiline: false } },
              },
              {
                key: "body",
                label: "Description",
                value: { kind: "readonlyText", value: { text: "one\ntwo", multiline: true } },
              },
            ],
          },
        }),
        events,
      ),
    );
    const user = userEvent.setup();
    render(<PluginView pluginId="jobs" view="form" />);
    expect(await screen.findByLabelText("Title")).toHaveTextContent("Merge request");
    for (const label of ["Author", "Description"]) {
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute("readonly");
      await user.type(input, "changed");
      await user.tab();
    }
    expect(screen.getByLabelText("Author")).toHaveValue("Ada");
    expect(screen.getByLabelText("Description")).toHaveValue("one\ntwo");
    expect(events).toEqual([]);
  });

  it("keeps editable table row actions beside contributed commands", async () => {
    const events: ViewEvent[] = [];
    setPluginsBackend(
      backendWith(
        () => ({
          toolbar: [],
          status: null,
          body: {
            kind: "table",
            value: {
              columns: ["Value"],
              rows: [["Editable"]],
              totalRows: 1,
              firstRow: 0,
              editable: true,
              sortable: false,
              sort: null,
            },
          },
        }),
        events,
      ),
    );
    const user = userEvent.setup();
    render(
      <>
        <ContextMenuHost />
        <PluginView pluginId="jobs" view="table" itemMenu={() => [{ label: "Inspect editable", run: () => {} }]} />
      </>,
    );
    const cell = await screen.findByText("Editable");
    await user.pointer({ target: cell, keys: "[MouseRight]" });
    expect(screen.getByText("Inspect editable")).toBeInTheDocument();
    expect(screen.getByText("Insert Row Above")).toBeInTheDocument();
    await user.click(screen.getByText("Delete Row"));
    expect(events).toContainEqual({ kind: "deleteRows", rows: [0] });
    hideContextMenu();
  });

  it("uses absolute row indices after paging and supports keyboard context menus", async () => {
    const events: ViewEvent[] = [];
    const itemMenu = vi.fn(() => [{ label: "Inspect paged row", run: () => {} }]);
    setPluginsBackend(
      backendWith(
        () => ({
          toolbar: [],
          status: null,
          body: {
            kind: "table",
            value: {
              columns: ["Route"],
              rows: [["/paged"]],
              totalRows: 100,
              firstRow: 50,
              editable: false,
              sortable: true,
              sort: null,
            },
          },
        }),
        events,
      ),
    );
    const user = userEvent.setup();
    render(
      <>
        <ContextMenuHost />
        <PluginView pluginId="jobs" view="routes" itemMenu={itemMenu} />
      </>,
    );
    const grid = await screen.findByRole("grid");
    fireEvent.scroll(grid, { target: { scrollTop: 50 * 24 } });
    const cell = await screen.findByText("/paged");
    await user.click(cell);
    expect(events).toContainEqual({ kind: "tableSelect", row: 50 });
    (cell.closest('[role="row"]') as HTMLElement).focus();
    await user.keyboard("{Enter}{Shift>}{F10}{/Shift}");
    expect(events).toContainEqual({ kind: "tableActivate", row: 50 });
    expect(itemMenu).toHaveBeenCalledWith("50");
    expect(screen.getByText("Inspect paged row")).toBeInTheDocument();
    hideContextMenu();
  });

  it.each([false, true])(
    "sends absolute row events and contributed context commands (sortable=%s)",
    async (sortable) => {
      const events: ViewEvent[] = [];
      const menuRun = vi.fn();
      const itemMenu = vi.fn((key: string) => [{ label: `Inspect ${key}`, run: menuRun }]);
      setPluginsBackend(
        backendWith(
          () => ({
            toolbar: [],
            status: null,
            body: {
              kind: "table",
              value: {
                columns: ["Route"],
                rows: [["/users"], ["/posts"]],
                totalRows: 2,
                firstRow: 0,
                editable: false,
                sortable,
                sort: null,
              },
            },
          }),
          events,
        ),
      );
      const user = userEvent.setup();
      render(
        <>
          <ContextMenuHost />
          <PluginView pluginId="jobs" view="routes" itemMenu={itemMenu} />
        </>,
      );
      const cell = await screen.findByText("/posts");
      await user.click(cell);
      expect(events).toContainEqual({ kind: "tableSelect", row: 1 });
      expect(cell.closest('[role="row"]')).toHaveAttribute("aria-selected", "true");
      await user.dblClick(cell);
      expect(events).toContainEqual({ kind: "tableActivate", row: 1 });
      const row = cell.closest('[role="row"]') as HTMLElement;
      row.focus();
      await user.keyboard("{Enter} ");
      expect(events.filter((e) => e.kind === "tableActivate")).toHaveLength(2);
      await user.pointer({ target: cell, keys: "[MouseRight]" });
      expect(itemMenu).toHaveBeenCalledWith("1");
      await user.click(screen.getByText("Inspect 1"));
      expect(menuRun).toHaveBeenCalledOnce();
      expect(screen.queryByText("Insert Row Above")).not.toBeInTheDocument();
      hideContextMenu();
    },
  );
});

it("carries zero-based problem and search coordinates as JSON and selected paths", () => {
  const off = registerAction({ id: "plugin.p.check", title: "Inspect", run: () => {} });
  const plugin = { id: "p", name: "P", status: "active", enabled: true } as unknown as Parameters<
    typeof syncUiContributions
  >[1][number];
  syncUiContributions(
    ["problems.context", "searchResults.context"].map((menu) => ({
      pluginId: "p",
      point: "menus",
      key: menu,
      decl: { menu, command: "check" },
    })),
    [plugin],
  );
  for (const menu of ["problems", "searchResults"] as const) {
    const item = pluginMenuItems(menu, ["/p/a.sql"], { line: 3, column: 5 })[0]!;
    expect(item).toMatchObject({
      kind: "action",
      action: "plugin.p.check",
      arg: { path: "/p/a.sql", paths: ["/p/a.sql"], line: 3, column: 5 },
    });
    expect(commandArgs("arg" in item ? item.arg : null)).toEqual([
      '{"path":"/p/a.sql","line":3,"column":5}',
      ["/p/a.sql"],
    ]);
  }
  off();
});

describe("custom editor Open With menu", () => {
  const plugin = { id: "p", name: "P", status: "active", enabled: true } as unknown as Parameters<
    typeof syncUiContributions
  >[1][number];

  it("omits Open With when a single default custom editor matches, but keeps it for option or multiple editors", () => {
    const openInput = vi.fn();
    const dispose = startViewUi(openInput);
    try {
      syncUiContributions(
        [
          {
            pluginId: "p",
            point: "customEditors",
            key: "archive",
            decl: { id: "archive", title: "Archive Viewer", patterns: ["*.zip"], priority: "default", layout: "tab" },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "mermaid",
            decl: { id: "mermaid", title: "Mermaid Diagrams", patterns: ["*.md"], priority: "option", layout: "split" },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "db-default",
            decl: {
              id: "db-default",
              title: "SQLite Viewer",
              patterns: ["*.sqlite"],
              priority: "default",
              layout: "tab",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "hex-option",
            decl: {
              id: "hex-option",
              title: "Hex Inspector",
              patterns: ["*.sqlite"],
              priority: "option",
              layout: "tab",
            },
          },
        ],
        [plugin],
      );

      // Single default custom editor: redundant Open With submenu is omitted
      const zipItems = menuGroupItems("projectView", { paths: ["/p/bundle.zip"], dirs: [false] });
      expect(zipItems.some((item) => "label" in item && item.label === "Open With")).toBe(false);
      const zipTabItems = menuGroupItems("editorTab", { paths: ["/p/bundle.zip"], dirs: [false] });
      expect(zipTabItems.some((item) => "label" in item && item.label === "Open With")).toBe(false);

      const release = registerFileEditorProvider({
        id: "builtin",
        order: 5,
        resolve: (path) => ({ kind: "builtin", key: path }),
      });
      try {
        const items = menuGroupItems("projectView", { paths: ["/p/bundle.zip"], dirs: [false] });
        expect(items.some((item) => "label" in item && item.label === "Open With")).toBe(true);
      } finally {
        release();
      }

      // Single option custom editor: Open With is shown so user can choose it
      const mdItems = menuGroupItems("projectView", { paths: ["/p/README.md"], dirs: [false] });
      const mdOpenWith = mdItems.find((item) => "label" in item && item.label === "Open With");
      expect(
        mdOpenWith && "submenu" in mdOpenWith ? mdOpenWith.submenu?.map((s) => ("label" in s ? s.label : null)) : [],
      ).toEqual(["Mermaid Diagrams"]);

      // Multiple matching custom editors (default + option): Open With lists all of them
      const dbItems = menuGroupItems("projectView", { paths: ["/p/app.sqlite"], dirs: [false] });
      const dbOpenWith = dbItems.find((item) => "label" in item && item.label === "Open With");
      const dbSubmenu = dbOpenWith && "submenu" in dbOpenWith ? dbOpenWith.submenu : [];
      expect(dbSubmenu?.map((s) => ("label" in s ? s.label : null))).toEqual(["SQLite Viewer", "Hex Inspector"]);
      const hexEntry = dbSubmenu?.[1];
      if (hexEntry && "run" in hexEntry && hexEntry.run) hexEntry.run();
      expect(openInput).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it("lets default split and tabs customEditors override a fallback built-in wrapper and switch back via Open With", async () => {
    const openInput = vi.fn();
    const openTextFile = vi.fn();
    const onBuiltinSelected = vi.fn();
    const dispose = startViewUi(openInput, openTextFile);
    const offWeb = registerTextEditorWrapper({
      id: "web.html",
      title: "Built-in Preview",
      fallback: true,
      matches: (path) => /\.html?$/i.test(path),
      component: () => null,
      onSelected: onBuiltinSelected,
    });
    try {
      syncUiContributions(
        [
          {
            pluginId: "p",
            point: "customEditors",
            key: "html-split",
            decl: {
              id: "html-split",
              title: "HTML Inspector",
              patterns: ["*.html"],
              priority: "default",
              layout: "split",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "html-option",
            decl: {
              id: "html-option",
              title: "HTML Alternate",
              patterns: ["*.htm"],
              priority: "option",
              layout: "split",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "dot-split",
            decl: {
              id: "dot-split",
              title: "Graphviz",
              patterns: ["*.dot"],
              priority: "default",
              layout: "split",
            },
          },
        ],
        [plugin],
      );

      const wrapperOf = (path: string) => {
        const { wrappers, overrides } = useTextEditorWrappers.getState();
        return textEditorWrapperFor(wrappers, path, false, overrides)?.id;
      };

      // Default-priority split custom editor takes precedence over fallback web.html.
      expect(wrapperOf("/p/index.html")).toBe("plugin.p.html-split");
      // Option-priority split custom editor leaves web.html as default.
      expect(wrapperOf("/p/page.htm")).toBe("web.html");

      // Single default split editor with no competing built-in wrapper omits Open With.
      const dotItems = menuGroupItems("projectView", { paths: ["/p/graph.dot"], dirs: [false] });
      expect(dotItems.some((item) => "label" in item && item.label === "Open With")).toBe(false);

      // HTML file offers both the plugin split editor and Built-in Preview in Open With.
      const openWithFor = (menu: "projectView" | "editorTab", path: string) => {
        const entry = menuGroupItems(menu, { paths: [path], dirs: [false] }).find(
          (item) => "label" in item && item.label === "Open With",
        );
        return entry && "submenu" in entry ? (entry.submenu ?? []) : [];
      };

      const initialSubmenu = openWithFor("editorTab", "/p/index.html");
      expect(initialSubmenu.map((item) => ("label" in item ? item.label : item.kind))).toEqual([
        "HTML Inspector",
        "separator",
        "Built-in Preview",
      ]);
      expect(initialSubmenu[0]).toMatchObject({ label: "HTML Inspector", checked: true });
      expect(initialSubmenu[2]).toMatchObject({ label: "Built-in Preview", checked: false });

      // Switching to Built-in Preview overrides the wrapper, opens as text, and runs onSelected.
      const builtinItem = initialSubmenu[2];
      if (builtinItem && "run" in builtinItem && builtinItem.run) builtinItem.run();
      await Promise.resolve();
      expect(wrapperOf("/p/index.html")).toBe("web.html");
      expect(openTextFile).toHaveBeenCalledWith("/p/index.html");
      expect(onBuiltinSelected).toHaveBeenCalledWith("/p/index.html");
      expect(openInput).not.toHaveBeenCalled();

      const afterBuiltinSubmenu = openWithFor("projectView", "/p/index.html");
      expect(afterBuiltinSubmenu[0]).toMatchObject({ label: "HTML Inspector", checked: false });
      expect(afterBuiltinSubmenu[2]).toMatchObject({ label: "Built-in Preview", checked: true });

      // Switching back to HTML Inspector restores the split wrapper without opening a standalone tab.
      const pluginItem = afterBuiltinSubmenu[0];
      if (pluginItem && "run" in pluginItem && pluginItem.run) pluginItem.run();
      expect(wrapperOf("/p/index.html")).toBe("plugin.p.html-split");
      expect(openInput).not.toHaveBeenCalled();

      // Selecting an option-priority split editor activates it as a split wrapper too.
      const htmSubmenu = openWithFor("projectView", "/p/page.htm");
      expect(htmSubmenu[0]).toMatchObject({ label: "HTML Alternate", checked: false });
      expect(htmSubmenu[2]).toMatchObject({ label: "Built-in Preview", checked: true });
      const optionItem = htmSubmenu[0];
      if (optionItem && "run" in optionItem && optionItem.run) optionItem.run();
      expect(wrapperOf("/p/page.htm")).toBe("plugin.p.html-option");
      expect(openTextFile).toHaveBeenCalledWith("/p/page.htm");
      expect(openInput).not.toHaveBeenCalled();

      // Removing the plugin cleanly falls back to Built-in Preview even with a stale override.
      clearUiContributions();
      expect(wrapperOf("/p/index.html")).toBe("web.html");
      expect(wrapperOf("/p/page.htm")).toBe("web.html");
    } finally {
      offWeb();
      dispose();
    }
  });

  it("handles catch-all probers, explicit file providers, matchesOpenWith, and reverting optionOnly split overrides", () => {
    const openInput = vi.fn();
    const openTextFile = vi.fn();
    const dispose = startViewUi(openInput, openTextFile);
    const offProber = registerFileEditorProvider({
      id: "prober.assembly",
      order: 40,
      resolve: () => null,
    });
    const offNotebook = registerFileEditorProvider({
      id: "builtin.notebook",
      order: 5,
      matches: (path) => path.endsWith(".ipynb"),
      resolve: (path) => ({ kind: "notebook", key: path, path }),
    });
    const offWeb = registerTextEditorWrapper({
      id: "web.html",
      title: "Built-in Preview",
      fallback: true,
      matches: (path) => /\.html?$/i.test(path),
      component: () => null,
    });
    const offAndroid = registerTextEditorWrapper({
      id: "android.preview",
      title: "Android Preview",
      fallback: true,
      matches: (path) => path.endsWith(".kt") || /res\/layout\/.*\.xml$/.test(path),
      matchesOpenWith: (path) => /res\/layout\/.*\.xml$/.test(path),
      component: () => null,
    });
    try {
      syncUiContributions(
        [
          {
            pluginId: "p",
            point: "customEditors",
            key: "html-split",
            decl: {
              id: "html-split",
              title: "HTML Inspector",
              patterns: ["*.html"],
              priority: "default",
              layout: "split",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "json-opt",
            decl: {
              id: "json-opt",
              title: "JSON Graph",
              patterns: ["*.json"],
              priority: "option",
              layout: "split",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "nb-split",
            decl: {
              id: "nb-split",
              title: "Notebook Split",
              patterns: ["*.ipynb"],
              priority: "default",
              layout: "split",
            },
          },
          {
            pluginId: "p",
            point: "customEditors",
            key: "kt-split",
            decl: {
              id: "kt-split",
              title: "Kotlin Inspector",
              patterns: ["*.kt"],
              priority: "default",
              layout: "split",
            },
          },
        ],
        [plugin],
      );

      const openWithFor = (path: string) => {
        const entry = menuGroupItems("projectView", { paths: [path], dirs: [false] }).find(
          (item) => "label" in item && item.label === "Open With",
        );
        return entry && "submenu" in entry ? (entry.submenu ?? []) : [];
      };
      const wrapperOf = (path: string) => {
        const { wrappers, overrides } = useTextEditorWrappers.getState();
        return textEditorWrapperFor(wrappers, path, false, overrides)?.id;
      };

      // Catch-all content probers do not suppress checked marks on unopened Project View HTML files.
      const htmlSub = openWithFor("/p/unopened.html");
      expect(htmlSub[0]).toMatchObject({ label: "HTML Inspector", checked: true });
      expect(htmlSub[2]).toMatchObject({ label: "Built-in Preview", checked: false });

      // A deterministic FileEditorProvider (notebook) prevents opensDirectly from hiding a split custom editor.
      expect(openWithFor("/p/demo.ipynb").map((i) => ("label" in i ? i.label : i.kind))).toEqual(["Notebook Split"]);

      // android.preview's matchesOpenWith keeps plain Kotlin files free of a spurious Android Preview menu item.
      expect(openWithFor("/p/Main.kt")).toEqual([]);

      // Activating an optionOnly split editor on a file with no built-in wrapper exposes Open as Text to revert.
      const jsonBefore = openWithFor("/p/data.json");
      expect(jsonBefore.map((i) => ("label" in i ? i.label : i.kind))).toEqual(["JSON Graph"]);
      if (jsonBefore[0] && "run" in jsonBefore[0] && jsonBefore[0].run) jsonBefore[0].run();
      expect(wrapperOf("/p/data.json")).toBe("plugin.p.json-opt");

      const jsonAfter = openWithFor("/p/data.json");
      expect(jsonAfter.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
        "JSON Graph",
        "separator",
        "Open as Text",
      ]);
      const revert = jsonAfter[2];
      if (revert && "run" in revert && revert.run) revert.run();
      expect(wrapperOf("/p/data.json")).toBeUndefined();
    } finally {
      offAndroid();
      offWeb();
      offNotebook();
      offProber();
      dispose();
    }
  });
});
