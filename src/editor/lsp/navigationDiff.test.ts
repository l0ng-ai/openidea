import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { resetNavigationModifier } from "@/platform/navigationModifier";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useEditorRegistry } from "@/editor/api";

const lspGoto = vi.hoisted(() => vi.fn<typeof commands.lspGoto>());
const docOutline = vi.hoisted(() => vi.fn<typeof commands.docOutline>());
const lspReferences = vi.hoisted(() => vi.fn<typeof commands.lspReferences>());
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const lspGotoImplementation: typeof commands.lspGotoImplementation = (_request, doc, pos) =>
    lspGoto(doc, pos, "implementation", true);
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      lspGoto,
      lspGotoDefinition: async (
        doc: Parameters<typeof lspGoto>[0],
        pos: Parameters<typeof lspGoto>[1],
        exact: Parameters<typeof lspGoto>[3],
      ) => {
        const answer = await lspGoto(doc, pos, "definition", exact);
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
      lspGotoImplementation,
      docOutline,
      lspReferences,
      lspHighlights: vi.fn(async () => ({ status: "ok", data: [] })),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { navigationExtension } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { registerLspActions } = await import("./actions");
const { registerNavigationActions } = await import("@/editor/navigation");
const { activate: activateCodeInsight } = await import("@/features/code-insight");
const { dismissUsagesPopup, useUsagesPopup } = await import("@/features/code-insight/usages");
const { provideEditorService, provideToolWindowService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile, activeCursor: () => null } as never);
provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as never);

const DOC = { doc: 7, path: "/p/Main.java", language: "java", uiMode: "Java", readOnly: false };
let uninstall: () => void;
let unregister: () => void;
let unregisterNav: () => void;
let deactivateInsight: () => void;
let wrapper: HTMLElement;

beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  resetNavigationModifier();
  vi.clearAllMocks();
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  unregister = registerLspActions();
  unregisterNav = registerNavigationActions();
  deactivateInsight = activateCodeInsight();
  lspReferences.mockResolvedValue({ status: "ok", data: { locations: [], incomplete: null } });
  uninstall = installKeyboardDispatcher(window);
  lspGoto.mockResolvedValue({
    status: "ok",
    data: [{ path: "/p/Target.java", range: { start: { line: 4, col: 2 }, end: { line: 4, col: 5 } }, uri: null }],
  });
  docOutline.mockResolvedValue({ status: "ok", data: [] });
  wrapper = document.createElement("div");
  wrapper.addEventListener("focusin", () => setContext("diffEditorFocus", true));
  wrapper.addEventListener("focusout", (e) => {
    if (!wrapper.contains(e.relatedTarget as Node | null)) setContext("diffEditorFocus", false);
  });
  document.body.append(wrapper);
});
afterEach(() => {
  uninstall();
  unregister();
  unregisterNav();
  deactivateInsight();
  setContext("diffEditorFocus", false);
  setContext("textEditorActive", false);
  useEditorRegistry.setState({ active: null });
  wrapper.remove();
  resetNavigationModifier();
  vi.restoreAllMocks();
});

function pane(withDoc: boolean, head = 9): EditorView {
  const view = new EditorView({
    parent: wrapper,
    state: EditorState.create({
      doc: "service.run()",
      selection: { anchor: head },
      extensions: withDoc ? [lspDoc.of(DOC), navigationExtension()] : [],
    }),
  });
  return view;
}

function activeTextEditor(): EditorView {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: "other", extensions: [lspDoc.of({ ...DOC, doc: 8, path: "/p/Other.java" })] }),
  });
  useEditorRegistry.setState({ active: { view, ctx: { ...DOC, doc: 8, path: "/p/Other.java" } } });
  return view;
}

const usage = (line: number) => ({
  path: "/p/Main.java",
  range: { start: { line, col: 0 }, end: { line, col: 3 } },
  uri: null,
});

const keyBinding = () =>
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      code: "KeyB",
      key: "b",
      metaKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );

describe("navigation in a focused diff pane", () => {
  it.each([
    ["navigate.declaration", "definition"],
    ["navigate.typeDeclaration", "typeDefinition"],
  ])("%s goes from the caret of the pane's document", async (id, kind) => {
    const view = pane(true);
    view.contentDOM.focus();
    await executeAction(id);
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(7, { line: 0, col: 9 }, kind, true);
  });

  it("opens the implementation with the real Option+Command+B key", async () => {
    pane(true).contentDOM.focus();
    keyBinding();
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(7, { line: 0, col: 9 }, "implementation", true);
  });

  it("asks for the structure of the pane's document for Super Method", async () => {
    pane(true).contentDOM.focus();
    await executeAction("navigate.superMethod");
    await vi.waitFor(() => expect(docOutline).toHaveBeenCalledExactlyOnceWith(7));
  });

  it.each(["navigate.declaration", "navigate.implementation", "navigate.typeDeclaration", "navigate.superMethod"])(
    "%s does nothing in a revision pane, even with a text editor active",
    async (id) => {
      setContext("textEditorActive", true);
      pane(false).contentDOM.focus();
      expect(await executeAction(id)).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(lspGoto).not.toHaveBeenCalled();
      expect(docOutline).not.toHaveBeenCalled();
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it("navigates from the clicked position with Option+Command-click on an unfocused pane", async () => {
    const view = pane(true, 0);
    vi.spyOn(view, "posAtCoords").mockReturnValue(9);
    expect(view.hasFocus).toBe(false);
    view.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, metaKey: true, altKey: true }),
    );
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledOnce());
    expect(lspGoto).toHaveBeenCalledExactlyOnceWith(7, { line: 0, col: 9 }, "implementation", true);
    expect(view.state.selection.main.head).toBe(9);
    expect(view.hasFocus).toBe(true);
  });
});

describe("usages in a focused diff pane", () => {
  it.each(["find.usages", "find.showUsages"])("%s searches from the caret of the pane's document", async (id) => {
    pane(true).contentDOM.focus();
    await executeAction(id);
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    expect(lspReferences.mock.calls[0]![1]).toBe(7);
    expect(lspReferences.mock.calls[0]![2]).toEqual({ line: 0, col: 9 });
  });

  it("shows the usages of a declaration clicked with Command", async () => {
    lspGoto.mockResolvedValue({
      status: "ok",
      data: [{ path: DOC.path, range: { start: { line: 0, col: 8 }, end: { line: 0, col: 11 } }, uri: null }],
    });
    activeTextEditor();
    const view = pane(true, 0);
    vi.spyOn(view, "posAtCoords").mockReturnValue(9);
    view.contentDOM.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, metaKey: true }),
    );
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    expect(lspReferences.mock.calls[0]![1]).toBe(7);
    expect(lspReferences.mock.calls[0]![2]).toEqual({ line: 0, col: 9 });
  });

  it("shows the usages of a declaration's own name on Command+B", async () => {
    lspGoto.mockResolvedValue({
      status: "ok",
      data: [{ path: DOC.path, range: { start: { line: 0, col: 8 }, end: { line: 0, col: 11 } }, uri: null }],
    });
    pane(true).contentDOM.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { code: "KeyB", key: "b", metaKey: true, bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    expect(lspReferences.mock.calls[0]![1]).toBe(7);
    expect(lspReferences.mock.calls[0]![2]).toEqual({ line: 0, col: 9 });
  });

  it.each(["find.usages", "find.showUsages"])(
    "%s does nothing in a revision pane, even with a text editor active",
    async (id) => {
      setContext("textEditorActive", true);
      pane(false).contentDOM.focus();
      expect(await executeAction(id)).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(lspReferences).not.toHaveBeenCalled();
    },
  );

  it("searches the pane's document, not the active text editor's", async () => {
    activeTextEditor();
    pane(true).contentDOM.focus();
    await executeAction("find.usages");
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    expect(lspReferences.mock.calls[0]![1]).toBe(7);
  });

  it("widens to Project and Libraries on a second Show Usages while the popup holds the focus", async () => {
    lspReferences.mockResolvedValue({
      status: "ok",
      data: { locations: [usage(0), usage(1)], incomplete: null, librariesSkipped: true },
    });
    pane(true).contentDOM.focus();
    await executeAction("find.showUsages");
    await vi.waitFor(() => expect(useUsagesPopup.getState().scope).toBe("project"));
    setContext("diffEditorFocus", false);
    expect(await executeAction("find.showUsages")).toBe(true);
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(2));
    expect(lspReferences.mock.calls[1]![1]).toBe(7);
    expect(lspReferences.mock.calls[1]![5]).toBe(true);
    dismissUsagesPopup();
  });

  it("is not enabled once the popup closed and nothing is focused, even in the hint's window", async () => {
    lspReferences.mockResolvedValue({
      status: "ok",
      data: { locations: [usage(0)], incomplete: null, librariesSkipped: true },
    });
    pane(true).contentDOM.focus();
    await executeAction("find.showUsages");
    await vi.waitFor(() => expect(openFile).toHaveBeenCalled());
    setContext("diffEditorFocus", false);
    dismissUsagesPopup();
    expect(await executeAction("find.showUsages")).toBe(false);
    expect(lspReferences).toHaveBeenCalledOnce();
  });

  it("puts the hint of a single usage in the active editor, not in the pane it searched from", async () => {
    lspReferences.mockResolvedValue({ status: "ok", data: { locations: [usage(0)], incomplete: null } });
    const other = activeTextEditor();
    const view = pane(true);
    view.contentDOM.focus();
    await executeAction("find.showUsages");
    await vi.waitFor(() => expect(openFile).toHaveBeenCalled());
    await vi.waitFor(() => expect(other.dom.querySelector(".cm-lsp-hint")).not.toBeNull());
    expect(view.dom.querySelector(".cm-lsp-hint")).toBeNull();
    other.destroy();
  });

  it("answers an empty search with a hint in the pane, not in the active text editor", async () => {
    const other = activeTextEditor();
    const view = pane(true);
    view.contentDOM.focus();
    await executeAction("find.showUsages");
    const shown = () => document.querySelector<HTMLElement>(".cm-lsp-hint[data-usages]");
    await vi.waitFor(() => expect(shown()).not.toBeNull());
    expect(view.dom.contains(shown())).toBe(true);
    expect(other.dom.querySelector(".cm-lsp-hint")).toBeNull();
  });
});
