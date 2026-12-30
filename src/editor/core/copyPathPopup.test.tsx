import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _setFocusedCellEditor } from "@/editor/api";
import { executeAction, getAction, isActionKeyEnabled, registerAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { installKeyboardDispatcher, shortcutLabel, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { closePopup, openPopup, useLspPopup } from "@/editor/lsp/popupStore";
import { LspPopups } from "@/editor/lsp/Popups";
import { registerProjectActions } from "@/features/project-tree/actions";
import { useProjectTree } from "@/features/project-tree/store";
import { useContextMenuStore } from "@/ui";
import { provideNotificationService, registerMenuGroup, type MenuGroupContext } from "@/workbench/contributions";
import * as controller from "./controller";
import { createMemoryBackend } from "./backend";
import { registerEditorActions } from "./actions";
import { useOutline } from "./model/document";
import { initialTabsState } from "./model/tabs";

const path = "/p/src/A.java";
const documentText = "package com.acme;\nclass A {}\n";
const writeText = vi.fn(async (_text: string) => undefined);
const hint = vi.fn();
const notify = vi.fn();
const disposers: Array<() => void> = [];
let ctrl: controller.EditorController;
let host: HTMLDivElement;

const popup = () => {
  const value = useLspPopup.getState().popup;
  if (value?.kind !== "list") throw new Error("Expected copy chooser");
  return value;
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
  vi.stubGlobal("ClipboardItem", undefined);
  provideNotificationService({ notify });
  useProject.setState({ project: { name: "p", root: "/p", settings: {} } as never, settings: {} as never });
  useProjectRoots.setState({ root: "/p", detected: [{ path: "src", kind: "source", detectedFrom: null }] });
  useProjectTree.setState({ root: "/p" });
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  ctrl = new controller.EditorController(createMemoryBackend({ [path]: documentText }));
  vi.spyOn(controller, "editorController").mockReturnValue(ctrl);
  await ctrl.openFile(path, { focus: false });
  host = document.createElement("div");
  document.body.appendChild(host);
  const view = ctrl.activeSlot!.mount(host);
  ctrl.onMounted(ctrl.activeSlot!);
  view.dispatch({ selection: { anchor: documentText.indexOf("A {}") } });
  view.focus();
  useOutline.setState({
    [path]: [
      {
        name: "A",
        kind: "class",
        detail: null,
        children: [],
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 10 } },
        selection_range: { start: { line: 1, col: 6 }, end: { line: 1, col: 7 } },
      },
    ],
  });
  useContextKeys.setState(
    { textEditorActive: true, editorFocus: true, editorTextFocus: true, projectOpen: true },
    true,
  );
  disposers.push(
    registerEditorActions(),
    registerProjectActions(),
    registerAction({ id: "editor.showHint", title: "Hint", run: ({ arg }) => hint(arg) }),
  );
});

afterEach(() => {
  act(() => closePopup());
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  ctrl.stop();
  host.remove();
  controller.useTabs.setState(initialTabsState(), true);
  useProject.setState({ project: null, settings: null });
  useProjectRoots.setState({ root: null, detected: [] });
  useProjectTree.setState({ root: null });
  useContextMenuStore.setState({ menu: null });
  useContextKeys.setState({}, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("editor Copy Path/Reference chooser", () => {
  it("keeps the old action available as Absolute Path with a copied hint", async () => {
    expect(getAction("editor.copyPath")!.title).toBe("Absolute Path");
    await executeAction("editor.copyPath");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
    expect(useLspPopup.getState().popup).toBeNull();
    expect(hint).toHaveBeenCalledWith({ text: `Copied ${path}` });
  });

  it("registers Copy Absolute Path with Line Number in Find Action", () => {
    expect(getAction("editor.copyAbsolutePathWithLineNumber")).toMatchObject({
      title: "Copy Absolute Path with Line Number",
      category: "Edit",
    });
  });

  it("opens at the caret without copying, with every preview and assigned shortcut", async () => {
    vi.spyOn(ctrl.activeSlot!.view!, "coordsAtPos").mockReturnValue({ left: 120, right: 121, top: 80, bottom: 100 });
    useKeymap.setState({ overrides: { "project.copyFileName": ["Meta+Alt+N"] } });
    await executeAction("editor.copyPathReference");
    await vi.waitFor(() => expect(popup().items.at(-1)?.disabled).toBeNull());
    expect(writeText).not.toHaveBeenCalled();
    expect(popup().anchor).toEqual({ x: 120, y: 100 });
    expect(popup().items.map(({ label, preview }) => [label, preview])).toEqual([
      ["Absolute Path", path],
      ["Absolute Path with line number", `${path}:2`],
      ["File Name", "A.java"],
      ["Path From Content Root", "src/A.java"],
      ["Path From Source Root", "A.java"],
      ["Path with line number", "src/A.java:2"],
      ["Reference", "com.acme.A"],
    ]);
    for (const item of popup().items) expect(item.shortcut).toBe(shortcutLabel(item.id));
    expect(popup().items.find((item) => item.id === "project.copyFileName")!.shortcut).toBeTruthy();
  });

  it("opens at a fixed place from the tab menu, wherever the caret is", async () => {
    await executeAction("editor.copyPathReference", "center");
    expect(popup().anchor).toBe("center");
    expect(popup().items.map((item) => item.id)).toContain("editor.copyPathWithLineNumber");
  });

  it.each([
    "project.copyAbsolutePath",
    "editor.copyAbsolutePathWithLineNumber",
    "project.copyFileName",
    "project.copyRelativePath",
    "project.copySourceRootPath",
    "editor.copyPathWithLineNumber",
    "editor.copyReference",
  ])("copies the preview through %s and confirms it", async (id) => {
    await executeAction("editor.copyPathReference");
    await vi.waitFor(() => expect(popup().items.at(-1)?.disabled).toBeNull());
    const item = popup().items.find((item) => item.id === id)!;
    await item.run();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(item.preview));
    await vi.waitFor(() =>
      expect(hint).toHaveBeenCalledWith({
        text: id === "editor.copyReference" ? `Copied reference: ${item.preview}` : `Copied ${item.preview}`,
      }),
    );
  });

  it("omits source paths outside known roots and supports loose files", async () => {
    useProjectRoots.setState({ detected: [{ path: "other", kind: "source", detectedFrom: null }] });
    await executeAction("editor.copyPathReference");
    expect(popup().items.some((item) => item.id === "project.copySourceRootPath")).toBe(false);
    useProject.setState({ project: null, settings: null });
    useProjectTree.setState({ root: null });
    useContextKeys.setState({ projectOpen: false });
    await executeAction("editor.copyPathReference");
    for (const id of ["editor.copyPathWithLineNumber", "editor.copyAbsolutePathWithLineNumber"])
      expect(popup().items.find((item) => item.id === id)?.preview).toBe(`${path}:2`);
    await popup()
      .items.find((item) => item.id === "project.copyRelativePath")!
      .run();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(path);
  });

  it("copies relative and absolute selections over several lines as path:first-last", async () => {
    const view = ctrl.activeSlot!.view!;
    view.dispatch({ selection: { anchor: 0, head: documentText.indexOf("A {}") } });
    await executeAction("editor.copyPathReference");
    const item = popup().items.find((item) => item.id === "editor.copyPathWithLineNumber")!;
    expect(item.preview).toBe("src/A.java:1-2");
    const absolute = popup().items.find((item) => item.id === "editor.copyAbsolutePathWithLineNumber")!;
    expect(absolute.preview).toBe(`${path}:1-2`);
    // A selection that ends at the start of a line leaves that line out.
    view.dispatch({ selection: { anchor: 0, head: documentText.indexOf("class") } });
    await executeAction("editor.copyPathWithLineNumber");
    await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith("src/A.java:1"));
    await executeAction("editor.copyAbsolutePathWithLineNumber");
    await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${path}:1`));
  });

  it("uses path:line off a symbol and ignores stale reference resolution", async () => {
    ctrl.activeSlot!.view!.dispatch({ selection: { anchor: documentText.length - 1 } });
    await executeAction("editor.copyPathReference");
    await vi.waitFor(() => expect(popup().items.at(-1)?.preview).toBe("src/A.java:2"));
    void executeAction("editor.copyPathReference");
    closePopup();
    openPopup({ kind: "list", title: "Other", anchor: { x: 1, y: 1 }, items: [] });
    await Promise.resolve();
    expect(popup().title).toBe("Other");
    expect(popup().items).toEqual([]);
  });

  it.each([
    ["editor.copyPathWithLineNumber", "src/A.java:2"],
    ["editor.copyAbsolutePathWithLineNumber", `${path}:2`],
  ])("copies the %s preview even if the caret moves afterwards", async (id, expected) => {
    await executeAction("editor.copyPathReference");
    const item = popup().items.find((item) => item.id === id)!;
    expect(item.preview).toBe(expected);
    ctrl.activeSlot!.view!.dispatch({ selection: { anchor: 0 } });
    await item.run();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(expected));
  });

  it("copies the reference preview even if the caret moves afterwards", async () => {
    await executeAction("editor.copyPathReference");
    await vi.waitFor(() => expect(popup().items.at(-1)?.disabled).toBeNull());
    const reference = popup().items.at(-1)!;
    ctrl.activeSlot!.view!.dispatch({ selection: { anchor: 0 } });
    await reference.run();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("com.acme.A"));
  });

  it("supports keyboard selection and Escape through the existing list popup", async () => {
    await executeAction("editor.copyPathReference");
    render(<LspPopups />);
    expect(screen.getAllByRole("option")).toHaveLength(7);
    expect(screen.getByTitle(path)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(`${path}:2`));
    expect(useLspPopup.getState().popup).toBeNull();
    await act(() => executeAction("editor.copyPathReference"));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("lists contributed links before Reference, for the selected lines", async () => {
    const contexts: MenuGroupContext[] = [];
    const run = vi.fn();
    disposers.push(
      registerMenuGroup({
        id: "test.link",
        menus: ["copyPath"],
        items: (_menu, ctx) => {
          contexts.push(ctx);
          return [{ id: "test.copyLink", label: "Host Link", verbatim: true, preview: "https://host/a#L1", run }];
        },
      }),
    );
    const view = ctrl.activeSlot!.view!;
    await executeAction("editor.copyPathReference");
    expect(
      popup()
        .items.map((item) => item.label)
        .slice(-2),
    ).toEqual(["Host Link", "Reference"]);
    expect(popup().items.at(-2)).toMatchObject({
      preview: "https://host/a#L1",
      shortcut: shortcutLabel("test.copyLink"),
    });
    await popup().items.at(-2)!.run();
    expect(run).toHaveBeenCalledOnce();
    // From the first line into the second; then ending at the start of the second line.
    view.dispatch({ selection: { anchor: 0, head: documentText.indexOf("A {}") } });
    await executeAction("editor.copyPathReference");
    view.dispatch({ selection: { anchor: 0, head: documentText.indexOf("class") } });
    await executeAction("editor.copyPathReference");
    expect(contexts.map(({ paths, line, endLine }) => [paths, line, endLine])).toEqual([
      [[path], 1, undefined],
      [[path], 0, 1],
      [[path], 0, undefined],
    ]);
  });

  it("gives Open In contributions the selected lines", () => {
    const contexts: MenuGroupContext[] = [];
    disposers.push(
      registerMenuGroup({
        id: "test.openIn",
        menus: ["openIn"],
        items: (_menu, ctx) => {
          contexts.push(ctx);
          return [];
        },
      }),
    );
    const view = ctrl.activeSlot!.view!;
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    // The caret; a selection from the second line back into the first; one ending at the start of the second.
    for (const selection of [
      { anchor: documentText.indexOf("A {}") },
      { anchor: documentText.indexOf("A {}"), head: 0 },
      { anchor: 0, head: documentText.indexOf("class") },
    ]) {
      view.dispatch({ selection });
      ctrl.onContextMenu(ctrl.activeSlot!, new MouseEvent("contextmenu"));
    }
    expect(contexts.map(({ paths, line, endLine }) => [paths, line, endLine])).toEqual([
      [[path], 1, undefined],
      [[path], 0, 1],
      [[path], 0, undefined],
    ]);
  });

  it("adds the chooser to Copy / Paste Special", () => {
    vi.spyOn(ctrl.activeSlot!.view!, "posAtCoords").mockReturnValue(null);
    ctrl.onContextMenu(ctrl.activeSlot!, new MouseEvent("contextmenu"));
    const special = useContextMenuStore
      .getState()
      .menu!.items.find((item) => "label" in item && item.label === "Copy / Paste Special");
    expect(special && "submenu" in special && special.submenu).toContainEqual({
      kind: "action",
      action: "editor.copyPathReference",
    });
    for (const action of ["editor.copyPathWithLineNumber", "editor.copyAbsolutePathWithLineNumber"])
      expect(special && "submenu" in special && special.submenu).toContainEqual({ kind: "action", action });
  });

  describe("in a JSON file", () => {
    const jsonPath = "/p/src/config.json";
    const json = '{\n  "servers": [{ "port": 8080 }]\n}\n';
    const special = () => {
      vi.spyOn(ctrl.activeSlot!.view!, "posAtCoords").mockReturnValue(null);
      ctrl.onContextMenu(ctrl.activeSlot!, new MouseEvent("contextmenu"));
      const menu = useContextMenuStore.getState().menu!.items;
      const item = menu.find((item) => "label" in item && item.label === "Copy / Paste Special");
      return item && "submenu" in item ? item.submenu : [];
    };
    const pointerItem = { kind: "action", action: "editor.copyJsonPointer" };

    beforeEach(async () => {
      ctrl.stop();
      ctrl = new controller.EditorController(createMemoryBackend({ [jsonPath]: json, [path]: documentText }));
      vi.mocked(controller.editorController).mockReturnValue(ctrl);
      await ctrl.openFile(jsonPath, { focus: false });
      const view = ctrl.activeSlot!.mount(host);
      ctrl.onMounted(ctrl.activeSlot!);
      view.dispatch({ selection: { anchor: json.indexOf("port") } });
      view.focus();
      useContextKeys.setState({ editorLangId: "json" });
    });

    it("offers the path of the property at the caret and its JSON Pointer", async () => {
      await executeAction("editor.copyPathReference");
      await vi.waitFor(() => expect(popup().items.at(-1)?.disabled).toBeNull());
      expect(popup().items.map(({ label, preview }) => [label, preview])).toEqual(
        expect.arrayContaining([
          ["JSON Pointer", "/servers/0/port"],
          ["Reference", "servers[0].port"],
        ]),
      );
      const pointer = popup().items.find((item) => item.id === "editor.copyJsonPointer")!;
      ctrl.activeSlot!.view!.dispatch({ selection: { anchor: 0 } });
      await pointer.run();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("/servers/0/port"));
    });

    it("copies both from their own actions and the context menu", async () => {
      await executeAction("editor.copyReference");
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith("servers[0].port"));
      await executeAction("editor.copyJsonPointer");
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith("/servers/0/port"));
      expect(special()).toContainEqual(pointerItem);
    });

    it("falls back to path:line and has no pointer at the root", async () => {
      ctrl.activeSlot!.view!.dispatch({ selection: { anchor: 0 } });
      await executeAction("editor.copyPathReference");
      await vi.waitFor(() => expect(popup().items.at(-1)?.preview).toBe("src/config.json:1"));
      expect(popup().items.some((item) => item.id === "editor.copyJsonPointer")).toBe(false);
      await executeAction("editor.copyJsonPointer");
      expect(writeText).not.toHaveBeenCalled();
      expect(hint).toHaveBeenCalledWith({ text: "Cannot copy reference" });
    });

    it("leaves other languages without a pointer", async () => {
      await ctrl.openFile(path, { focus: false });
      ctrl.activeSlot!.mount(host);
      ctrl.onMounted(ctrl.activeSlot!);
      useContextKeys.setState({ editorLangId: "java" });
      expect(isActionKeyEnabled(getAction("editor.copyJsonPointer")!)).toBe(false);
      expect(special()).not.toContainEqual(pointerItem);
    });
  });

  it.each(["intellij-macos", "intellij-windows"])("routes %s shortcuts by focus", (preset) => {
    useKeymap.setState({ preset });
    disposers.push(installKeyboardDispatcher(window));
    const key = () =>
      new KeyboardEvent("keydown", {
        key: "C",
        code: "KeyC",
        shiftKey: true,
        metaKey: preset.endsWith("macos"),
        ctrlKey: preset.endsWith("windows"),
        bubbles: true,
        cancelable: true,
      });
    window.dispatchEvent(key());
    expect(useLspPopup.getState().popup?.kind).toBe("list");
    expect(writeText).not.toHaveBeenCalled();
    closePopup();
    useContextKeys.setState({
      editorFocus: false,
      editorTextFocus: false,
      toolWindowFocus: true,
      projectViewFocus: true,
    });
    expect(isActionKeyEnabled(getAction("editor.copyPathReference")!)).toBe(false);
    expect(isActionKeyEnabled(getAction("project.copyAbsolutePath")!)).toBe(true);
    useContextKeys.setState({ projectViewFocus: false, terminalFocus: true });
    const terminalKey = key();
    window.dispatchEvent(terminalKey);
    expect(terminalKey.defaultPrevented).toBe(false);
    expect(useLspPopup.getState().popup).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("reports clipboard failures without a copied hint", async () => {
    writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
    await executeAction("editor.copyPathReference");
    await popup().items[0]!.run();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" })));
    expect(hint).not.toHaveBeenCalled();
  });

  it("opens file path flavours for a focused notebook cell without line numbers or Reference", async () => {
    const nbPath = "/p/src/analysis.ipynb";
    const paneId = controller.useTabs.getState().activePane;
    controller.useTabs.setState((s) => ({
      ...s,
      panes: {
        ...s.panes,
        [paneId]: {
          ...s.panes[paneId]!,
          tabs: [
            ...s.panes[paneId]!.tabs,
            {
              id: "nb-1",
              input: { kind: "notebook", key: `notebook:${nbPath}`, path: nbPath },
              preview: false,
              pinned: false,
            },
          ],
          active: "nb-1",
          mru: ["nb-1", ...s.panes[paneId]!.mru],
        },
      },
    }));
    const contexts: MenuGroupContext[] = [];
    disposers.push(
      registerMenuGroup({
        id: "test.nb.link",
        menus: ["copyPath"],
        items: (_menu, ctx) => {
          contexts.push(ctx);
          return [{ id: "test.nbLink", label: "Host Link", verbatim: true, preview: "https://host/nb", run: vi.fn() }];
        },
      }),
    );
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    cell.focus();
    _setFocusedCellEditor(cell);
    try {
      await executeAction("editor.copyPathReference");
      expect(popup().items.map((item) => [item.id, item.preview])).toEqual([
        ["project.copyAbsolutePath", nbPath],
        ["project.copyFileName", "analysis.ipynb"],
        ["project.copyRelativePath", "src/analysis.ipynb"],
        ["project.copySourceRootPath", "analysis.ipynb"],
        ["test.nbLink", "https://host/nb"],
      ]);
      expect(contexts).toEqual([{ paths: [nbPath] }]);
      await popup().items[0]!.run();
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(nbPath));
      // Line-numbered actions stay off in a notebook cell rather than copying the background text tab.
      writeText.mockClear();
      await executeAction("editor.copyPathWithLineNumber");
      await executeAction("editor.copyAbsolutePathWithLineNumber");
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      _setFocusedCellEditor(null);
      cell.destroy();
    }
  });

  it("does not open the chooser when a focused notebook cell has no active file path", async () => {
    controller.useTabs.setState(initialTabsState(), true);
    const cell = new EditorView({ doc: "x = 1\n", parent: host });
    cell.focus();
    _setFocusedCellEditor(cell);
    try {
      await executeAction("editor.copyPathReference");
      expect(useLspPopup.getState().popup).toBeNull();
    } finally {
      _setFocusedCellEditor(null);
      cell.destroy();
    }
  });
});
