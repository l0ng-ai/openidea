import { afterEach, describe, expect, it } from "vitest";
import { notifyFilesMoved } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { EditorController, LIGHT_EDIT_SESSION, openFilePaths, useTabs } from "./controller";
import { createMemoryBackend } from "./backend";
import { closeTab, initialTabsState } from "./model/tabs";
import { loadSession, storeSession } from "./model/session";
import { compartments } from "./cm/setup";

let ctrl: EditorController | null = null;
const initialSettings = useProject.getState().settings;
const PROJECT = "/proj";
const LEVELS = `openidea.highlightingLevels.v1:${PROJECT}`;

afterEach(() => {
  ctrl?.stop();
  ctrl = null;
  useTabs.setState(initialTabsState(), true);
  useProject.setState({ project: null, lightEdit: false, settings: initialSettings } as never);
  localStorage.removeItem(LEVELS);
  for (const key of [LIGHT_EDIT_SESSION, PROJECT, "/proj/docs"]) {
    try {
      localStorage.removeItem(`openidea.editorSession.v1:${key}`);
    } catch {
      /* ignore */
    }
  }
});

function paths() {
  return openFilePaths(useTabs.getState());
}

const flush = () => new Promise((r) => setTimeout(r, 50));

function seed(root: string, path: string) {
  storeSession(root, {
    version: 1,
    layout: { kind: "pane", tabs: [{ path }], active: 0 },
    activePane: 0,
    files: {},
  });
}

describe("file highlighting levels", () => {
  const path = "/proj/docs/a.md";
  const other = "/proj/docs/b.md";
  const moved = "/proj/pages/a.md";

  function start() {
    useProject.setState({ project: { root: PROJECT, name: "proj" } as never, lightEdit: false });
    const editor = new EditorController(createMemoryBackend({ [path]: "a", [other]: "b", [moved]: "a" }));
    ctrl = editor;
    editor.start();
    return editor;
  }

  it("restores None with the highlighter off after closing and reopening the tab", async () => {
    const editor = start();
    await editor.openFile(path);
    const first = editor.activeSlot!;
    first.setHighlightingLevel("none");
    await editor.closeActiveTab();
    await editor.openFile(path);
    expect(editor.activeSlot).not.toBe(first);
    expect(editor.activeSlot!.highlightingLevel()).toBe("none");
    expect(compartments.highlighting.get(editor.activeSlot!.state)).toEqual([]);
  });

  it("reloads Syntax after a restart with no tabs and forgets All Problems", async () => {
    const editor = start();
    await editor.openFile(path);
    editor.activeSlot!.setHighlightingLevel("syntax");
    await editor.closeActiveTab();
    editor.stop();
    expect(JSON.parse(localStorage.getItem(LEVELS)!)).toEqual({ [path]: "syntax" });
    const restarted = start();
    await restarted.openFile(other);
    expect(restarted.activeSlot!.highlightingLevel()).toBe("inspections");
    await restarted.openFile(path);
    expect(restarted.activeSlot!.highlightingLevel()).toBe("syntax");
    restarted.activeSlot!.setHighlightingLevel("inspections");
    expect(localStorage.getItem(LEVELS)).toBeNull();
  });

  it("isolates the same file opened under different project roots", async () => {
    const editor = start();
    await editor.openFile(path);
    editor.activeSlot!.setHighlightingLevel("syntax");
    useProject.setState({ project: { root: "/proj/docs", name: "docs" } as never });
    await editor.openFile(path);
    expect(editor.activeSlot!.highlightingLevel()).toBe("inspections");
    useProject.setState({ project: { root: PROJECT, name: "proj" } as never });
    await editor.openFile(path);
    expect(editor.activeSlot!.highlightingLevel()).toBe("syntax");
  });

  it("shares the current level with new and existing splits in both directions", async () => {
    const editor = start();
    await editor.openFile(path);
    const first = editor.activeSlot!;
    first.setHighlightingLevel("syntax");
    editor.split(useTabs.getState().activePane, "row");
    const second = editor.activeSlot!;
    expect(second).not.toBe(first);
    expect(second.highlightingLevel()).toBe("syntax");
    second.setHighlightingLevel("none");
    expect(first.highlightingLevel()).toBe("none");
    expect(compartments.highlighting.get(first.state)).toEqual([]);
    first.setHighlightingLevel("inspections");
    expect(second.highlightingLevel()).toBe("inspections");
    expect(compartments.highlighting.get(second.state)).not.toEqual([]);
  });

  it("keeps and follows the levels another window of the project saves", async () => {
    const editor = start();
    await editor.openFile(path);
    const slot = editor.activeSlot!;
    localStorage.setItem(LEVELS, JSON.stringify({ [other]: "none" }));
    slot.setHighlightingLevel("syntax");
    expect(JSON.parse(localStorage.getItem(LEVELS)!)).toEqual({ [other]: "none", [path]: "syntax" });

    localStorage.setItem(LEVELS, JSON.stringify({ [path]: "none" }));
    window.dispatchEvent(new StorageEvent("storage", { key: LEVELS }));
    expect(slot.highlightingLevel()).toBe("none");
    expect(compartments.highlighting.get(slot.state)).toEqual([]);
    expect(JSON.parse(localStorage.getItem(LEVELS)!)).toEqual({ [path]: "none" });
    await editor.openFile(other);
    expect(editor.activeSlot!.highlightingLevel()).toBe("inspections");
  });

  it("moves a closed file's override with its directory and releases the old path", async () => {
    const editor = start();
    await editor.openFile(path);
    editor.activeSlot!.setHighlightingLevel("syntax");
    await editor.closeActiveTab();
    await notifyFilesMoved([{ from: "/proj/docs", to: "/proj/pages" }]);
    expect(JSON.parse(localStorage.getItem(LEVELS)!)).toEqual({ [moved]: "syntax" });
    await editor.openFile(moved);
    expect(editor.activeSlot!.highlightingLevel()).toBe("syntax");
    await editor.openFile(path);
    expect(editor.activeSlot!.highlightingLevel()).toBe("inspections");
  });
});

describe("editor tabs after the window closes", () => {
  it("does not restore tabs a close dropped, and a later save does not put them back", async () => {
    seed(LIGHT_EDIT_SESSION, "/p/a.ts");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b", "/p/c.ts": "c" }));
    ctrl.start();
    useProject.setState({ project: null, lightEdit: true });
    await ctrl.openFile("/p/b.ts", { focus: true });
    await flush();
    expect(paths().sort()).toEqual(["/p/a.ts", "/p/b.ts"]);

    ctrl.forgetSavedTabs();
    expect(loadSession(LIGHT_EDIT_SESSION)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    ctrl.saveSession();
    expect(loadSession(LIGHT_EDIT_SESSION)).toBeNull();

    useProject.setState({ project: null, lightEdit: false });
    await flush();
    useProject.setState({ project: null, lightEdit: true });
    await ctrl.openFile("/p/c.ts", { focus: true });
    await flush();
    expect(paths()).toEqual(["/p/c.ts"]);
    ctrl.saveSession();
    const saved = JSON.stringify(loadSession(LIGHT_EDIT_SESSION));
    expect(saved).toContain("/p/c.ts");
    expect(saved).not.toContain("/p/a.ts");
  });

  it("writes the open tabs again when the close is cancelled", async () => {
    seed(LIGHT_EDIT_SESSION, "/p/a.ts");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": "b" }));
    ctrl.start();
    useProject.setState({ project: null, lightEdit: true });
    await ctrl.openFile("/p/b.ts", { focus: true });
    await flush();
    ctrl.forgetSavedTabs();
    expect(loadSession(LIGHT_EDIT_SESSION)).toBeNull();
    ctrl.keepSavedTabs();
    expect(JSON.stringify(loadSession(LIGHT_EDIT_SESSION))).toContain("/p/b.ts");
  });

  it("drops only the closed window's session", async () => {
    seed(LIGHT_EDIT_SESSION, "/p/a.ts");
    seed(PROJECT, "/proj/main.ts");
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/proj/main.ts": "main" }));
    ctrl.start();
    useProject.setState({ project: null, lightEdit: true });
    await flush();
    ctrl.forgetSavedTabs();
    useProject.setState({ project: null, lightEdit: false });
    await flush();
    expect(loadSession(LIGHT_EDIT_SESSION)).toBeNull();
    expect(loadSession(PROJECT)?.layout).toMatchObject({ kind: "pane", tabs: [{ path: "/proj/main.ts" }] });

    useProject.setState({ project: { root: PROJECT, name: "proj" }, lightEdit: false } as never);
    await flush();
    expect(paths()).toEqual(["/proj/main.ts"]);
  });
});

describe("a closed file's caret is kept across reopenings", () => {
  it("restores the caret when a closed file reopens, in-memory only", async () => {
    storeSession(LIGHT_EDIT_SESSION, {
      version: 1,
      layout: { kind: "pane", tabs: [{ path: "/p/a.ts" }], active: 0 },
      activePane: 0,
      files: {},
      closed: { "/p/b.ts": { anchor: 5, head: 5, topLine: 1 } },
    });
    const doc = "0123456789\nabcdefghij\nABCDEFGHIJ\nJKLMNOPQRS";
    ctrl = new EditorController(createMemoryBackend({ "/p/a.ts": "a", "/p/b.ts": doc }));
    ctrl.start();
    useProject.setState({ project: null, lightEdit: true });
    await flush();
    useProject.setState({ project: null, lightEdit: false });
    await flush();
    useProject.setState({ project: null, lightEdit: true });
    await flush();
    await ctrl.openFile("/p/b.ts", { focus: true });
    await flush();
    expect(ctrl.activeSlot?.viewState()).toEqual({ anchor: 5, head: 5, topLine: 1 });
    // The record is kept, not spent: a later close refreshes it instead of losing it.
    expect((ctrl as unknown as { closedViews: Map<string, unknown> }).closedViews.has("/p/b.ts")).toBe(true);
    // Close the tab again and reopen: the remembered position survives the tab lifecycle.
    const s = useTabs.getState();
    const paneId = Object.keys(s.panes)[0]!;
    const tab = s.panes[paneId]!.tabs.find((t) => t.input.kind === "file" && t.input.path === "/p/b.ts")!;
    useTabs.setState(closeTab(useTabs.getState(), paneId, tab.id), true);
    await flush();
    await ctrl.openFile("/p/b.ts", { focus: true });
    await flush();
    expect(ctrl.activeSlot?.viewState()).toEqual({ anchor: 5, head: 5, topLine: 1 });
  });
});
