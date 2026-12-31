import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  _addEditor,
  _emitEditorEvent,
  _removeEditor,
  _setActiveEditor,
  type EditorDocContext,
  type TextEditorHandle,
} from "@/editor/api";
import { DEFAULT_DOCUMENTATION_SETTINGS, useDocumentationSettings } from "@/platform/documentationSettings";
import { commands, IpcError, type Hover } from "@/platform/ipc";
import { provideToolWindowService } from "@/workbench/contributions";
import * as completion from "./completion";
import * as docs from "./docs";
import * as lsp from "./lsp";
import { AUTO_UPDATE_DEBOUNCE_MS, installDocumentationAutoUpdate, quickDocumentation } from "./hover";
import { closePopup, useLspPopup } from "./popupStore";

const toolWindowShow = vi.fn();
const toolWindowVisible = vi.fn(() => false);
provideToolWindowService({
  show: toolWindowShow,
  hide: vi.fn(),
  toggle: vi.fn(),
  isVisible: toolWindowVisible,
});

const CTX: EditorDocContext = { doc: 1, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false };
const views: EditorView[] = [];
const handles: TextEditorHandle[] = [];
const disposers: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const handle of handles.splice(0)) _removeEditor(handle);
  _setActiveEditor(null);
  docs.setDocWindowPinned(false);
  docs.useDocWindow.setState({ entries: [], index: 0, themeClasses: "" });
  useDocumentationSettings.setState(DEFAULT_DOCUMENTATION_SETTINGS, true);
  localStorage.clear();
  closePopup();
  vi.restoreAllMocks();
  toolWindowShow.mockClear();
  toolWindowVisible.mockReset();
  toolWindowVisible.mockReturnValue(false);
  for (const view of views.splice(0)) view.destroy();
});

function editor(doc = "class A { void run() { foo(); } }", anchor = 24) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [lsp.lspDoc.of(CTX)],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** Registers `view` as the active text editor, as editor/core does. */
function register(view: EditorView): TextEditorHandle {
  const handle: TextEditorHandle = { view, ctx: CTX };
  handles.push(handle);
  _addEditor(handle);
  _setActiveEditor(handle);
  return handle;
}

/** A hover the test answers after it has changed the editor. */
function slowHover(value = "**foo** docs") {
  let resolve!: (h: unknown) => void;
  vi.spyOn(lsp, "lspRequest").mockReturnValue(new Promise((r) => (resolve = r)) as never);
  return () => resolve({ contents: { kind: "markdown", value }, range: null });
}

function installAutoUpdate() {
  const dispose = installDocumentationAutoUpdate();
  disposers.push(dispose);
  return dispose;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const afterDebounce = () => new Promise((resolve) => setTimeout(resolve, AUTO_UPDATE_DEBOUNCE_MS + 20));

it("opens the answer in the editor it was asked from", async () => {
  const answer = slowHover();
  const view = editor();
  const pending = quickDocumentation(view);
  answer();
  await pending;
  expect(useLspPopup.getState().popup?.kind).toBe("doc");
});

it("drops an answer that arrives after its editor's tab was left", async () => {
  const answer = slowHover();
  const view = editor();
  const pending = quickDocumentation(view);
  view.dom.remove(); // a tab switch detaches the kept view
  answer();
  await pending;
  expect(useLspPopup.getState().popup).toBeNull();
});

it("drops an answer that arrives after the file was edited", async () => {
  const answer = slowHover();
  const view = editor();
  const report = vi.spyOn(lsp, "reportLspError");
  const pending = quickDocumentation(view);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x" } });
  answer();
  await pending;
  expect(useLspPopup.getState().popup).toBeNull();
  expect(report).not.toHaveBeenCalled();
});

it.each([
  ["inserts a line above", "class A { void run() { foo(); } }", 24, 0, 0, "// x\n"],
  ["trims whitespace right after the word", "  foo   \nbar", 5, 5, 8, ""],
  ["adds a final newline", "class A { void run() { foo(); } }", 24, 33, 33, "\n"],
  ["indents the word at the caret", "  foo();", 2, 2, 2, "  "],
  ["reformats the line around the word at the caret", 'const x=parseInt("1")+1;', 12, 7, 22, ' = parseInt("1") + '],
])("keeps an answer after an edit that %s", async (_, doc, anchor, from, to, insert) => {
  const answer = slowHover();
  const view = editor(doc, anchor);
  const pending = quickDocumentation(view);
  view.dispatch({ changes: { from, to, insert } });
  answer();
  await pending;
  expect(useLspPopup.getState().popup?.kind).toBe("doc");
});

it("fills the Documentation tool window after a save trimmed the lines above", async () => {
  const answer = slowHover();
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  const view = editor(`class A {${" ".repeat(40)}\n  void run() { foo(); }\n}`, 66);
  const pending = quickDocumentation(view);
  view.dispatch({ changes: { from: 9, to: 49 } });
  answer();
  await pending;
  expect(shown).toHaveBeenCalledOnce();
});

it("still fills the Documentation tool window after the tab was left", async () => {
  const answer = slowHover();
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  const view = editor();
  const pending = quickDocumentation(view);
  view.dom.remove();
  answer();
  await pending;
  expect(shown).toHaveBeenCalledOnce();
});

it("shows a completion item's documentation though the prefix was typed on", async () => {
  let resolve!: (d: Awaited<ReturnType<typeof completion.selectedLookupDoc>>) => void;
  vi.spyOn(completion, "showLookupDocs").mockReturnValue("showing");
  vi.spyOn(completion, "selectedLookupDoc").mockReturnValue(new Promise((r) => (resolve = r)));
  const view = editor();
  const pending = quickDocumentation(view);
  view.dispatch({ changes: { from: 27, insert: "o" }, selection: { anchor: 28 } });
  resolve({ markup: { kind: "markdown", value: "**foo** docs" }, language: "Java" });
  await pending;
  expect(useLspPopup.getState().popup?.kind).toBe("doc");
});

it("shows a completion item's documentation after the prefix was deleted", async () => {
  let resolve!: (d: Awaited<ReturnType<typeof completion.selectedLookupDoc>>) => void;
  vi.spyOn(completion, "showLookupDocs").mockReturnValue("showing");
  vi.spyOn(completion, "selectedLookupDoc").mockReturnValue(new Promise((r) => (resolve = r)));
  const view = editor();
  const pending = quickDocumentation(view);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x" } });
  resolve({ markup: { kind: "markdown", value: "**foo** docs" }, language: "Java" });
  await pending;
  expect(useLspPopup.getState().popup?.kind).toBe("doc");
});

it("drops a completion item's documentation once its editor's tab was left", async () => {
  let resolve!: (d: Awaited<ReturnType<typeof completion.selectedLookupDoc>>) => void;
  vi.spyOn(completion, "showLookupDocs").mockReturnValue("showing");
  vi.spyOn(completion, "selectedLookupDoc").mockReturnValue(new Promise((r) => (resolve = r)));
  const view = editor();
  const pending = quickDocumentation(view);
  view.dom.remove();
  resolve({ markup: { kind: "markdown", value: "**foo** docs" }, language: "Java" });
  await pending;
  expect(useLspPopup.getState().popup).toBeNull();
});

it("opens quick documentation in a popup while the Documentation tool window is pinned", async () => {
  const answer = slowHover();
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  const pinnedEntry = { markup: { kind: "plaintext" as const, value: "kept" }, language: null };
  docs.useDocWindow.setState({ entries: [pinnedEntry], index: 0, themeClasses: "cm-theme-keep" });
  const kept = docs.useDocWindow.getState();
  docs.setDocWindowPinned(true);

  const view = editor();
  const pending = quickDocumentation(view);
  answer();
  await pending;

  expect(useLspPopup.getState().popup?.kind).toBe("doc");
  expect(shown).not.toHaveBeenCalled();
  expect(docs.useDocWindow.getState()).toEqual(kept);
});

it("opens quick documentation in a popup when popup-first is on even with the window visible", async () => {
  const answer = slowHover();
  useDocumentationSettings.setState({ ...DEFAULT_DOCUMENTATION_SETTINGS, openInPopup: true }, true);
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  const view = editor();

  const pending = quickDocumentation(view);
  answer();
  await pending;

  expect(useLspPopup.getState().popup?.kind).toBe("doc");
  expect(shown).not.toHaveBeenCalled();
});

it("auto-updates the Documentation tool window on caret and active-editor changes", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  installAutoUpdate();
  const view = editor();
  register(view);

  const first = slowHover("**first** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  first();
  await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
  expect(shown.mock.calls[0]?.[0]?.markup).toEqual({ kind: "markdown", value: "**first** docs" });

  const second = slowHover("**second** docs");
  _emitEditorEvent({ type: "activeEditorChanged", path: "/p/A.java", doc: 1 });
  second();
  await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(2));
  expect(shown.mock.calls[1]?.[0]?.markup).toEqual({ kind: "markdown", value: "**second** docs" });
});

it("refreshes a visible Documentation window without showing it again and keeps its history", async () => {
  toolWindowVisible.mockReturnValue(true);
  installAutoUpdate();
  const view = editor();
  register(view);
  const first = { markup: { kind: "plaintext" as const, value: "first" }, language: null };
  docs.useDocWindow.setState({ entries: [first], index: 0, themeClasses: "cm-theme-old" });

  const answer = slowHover("**next** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  answer();
  await vi.waitFor(() => expect(docs.useDocWindow.getState().entries).toHaveLength(2));

  expect(toolWindowShow).not.toHaveBeenCalled();
  expect(docs.useDocWindow.getState()).toMatchObject({ index: 1, themeClasses: view.themeClasses });
  expect(docs.useDocWindow.getState().entries[1]?.markup).toEqual({ kind: "markdown", value: "**next** docs" });

  docs.docStep("window", -1);
  expect(docs.useDocWindow.getState().index).toBe(0);
  docs.docStep("window", 1);
  expect(docs.useDocWindow.getState().index).toBe(1);
});

it("does not auto-update while pinned, disabled or the tool window is hidden", () => {
  const request = vi.spyOn(lsp, "lspRequest");
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  const visible = vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  installAutoUpdate();
  const view = editor();
  register(view);
  const move = () => _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });

  docs.setDocWindowPinned(true);
  move();
  docs.setDocWindowPinned(false);
  useDocumentationSettings.setState({ ...DEFAULT_DOCUMENTATION_SETTINGS, autoUpdate: false }, true);
  move();
  useDocumentationSettings.setState({ ...DEFAULT_DOCUMENTATION_SETTINGS, autoUpdate: true }, true);
  visible.mockReturnValue(false);
  move();

  expect(request).not.toHaveBeenCalled();
  expect(shown).not.toHaveBeenCalled();
});

it("keeps only the latest auto-update answer when the caret moves again", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  installAutoUpdate();
  const view = editor();
  register(view);

  const old = slowHover("**old** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  expect(lsp.lspRequest).toHaveBeenCalledTimes(1);
  const latest = slowHover("**new** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 1, col: 4, offset: 28 });
  await afterDebounce();
  expect(lsp.lspRequest).toHaveBeenCalledTimes(2);
  old();
  await settle();
  expect(shown).not.toHaveBeenCalled();
  latest();

  await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
  expect(shown.mock.calls[0]?.[0]?.markup).toEqual({ kind: "markdown", value: "**new** docs" });
});

it("drops an auto-update answer after the user navigated the Documentation window", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const first = { markup: { kind: "plaintext" as const, value: "first" }, language: null };
  const second = { markup: { kind: "plaintext" as const, value: "second" }, language: null };
  docs.useDocWindow.setState({ entries: [first, second], index: 1, themeClasses: "" });
  installAutoUpdate();
  const view = editor();
  register(view);

  const late = slowHover("**late** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  docs.docStep("window", -1);
  late();
  await settle();

  expect(shown).not.toHaveBeenCalled();
  expect(docs.useDocWindow.getState().index).toBe(0);
});

it("drops an auto-update answer after explicit documentation replaced the window content", async () => {
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const first = { markup: { kind: "plaintext" as const, value: "first" }, language: null };
  const second = { markup: { kind: "plaintext" as const, value: "second" }, language: null };
  docs.useDocWindow.setState({ entries: [first], index: 0, themeClasses: "" });
  installAutoUpdate();
  const view = editor();
  register(view);

  const late = slowHover("**late** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  docs.showInDocWindow(second, "");
  late();
  await settle();

  expect(docs.useDocWindow.getState()).toEqual({
    entries: [first, second],
    index: 1,
    themeClasses: "",
  });
});

it("keeps auto-update failures silent instead of showing a caret hint", async () => {
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const report = vi.spyOn(lsp, "reportLspError");
  vi.spyOn(lsp, "lspRequest").mockRejectedValue(
    new IpcError({ kind: "unavailable", message: "no running language server supports hover" }),
  );
  installAutoUpdate();
  const view = editor();
  register(view);

  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  await vi.waitFor(() => expect(report).toHaveBeenCalled());

  expect(report).toHaveBeenCalledWith(view, expect.any(IpcError), false);
  expect(document.querySelector(".cm-lsp-hint")).toBeNull();
});

it("drops an auto-update answer after the window was pinned or the editor went away", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  installAutoUpdate();
  const view = editor();
  register(view);

  const pinned = slowHover("**pinned** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  docs.setDocWindowPinned(true);
  pinned();
  await settle();
  expect(shown).not.toHaveBeenCalled();

  docs.setDocWindowPinned(false);
  const closed = slowHover("**closed** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  view.dom.remove();
  closed();
  await settle();
  expect(shown).not.toHaveBeenCalled();
});

it("stops auto-updating when its subscription is disposed", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const dispose = installAutoUpdate();
  const view = editor();
  register(view);
  const request = vi.spyOn(lsp, "lspRequest");

  // Disposed before the debounce fires: the pending caret move is dropped without a request.
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  dispose();
  await afterDebounce();
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 1, col: 4, offset: 28 });
  await afterDebounce();
  expect(request).toHaveBeenCalledTimes(0);
  expect(shown).not.toHaveBeenCalled();

  // Disposed while a request is in flight: its late answer is dropped too.
  const disposeLate = installAutoUpdate();
  const answer = slowHover("**late** docs");
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: 24, offset: 24 });
  await afterDebounce();
  disposeLate();
  answer();
  await settle();
  _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 1, col: 4, offset: 28 });
  await afterDebounce();

  expect(request).toHaveBeenCalledTimes(1);
  expect(shown).not.toHaveBeenCalled();
});

it("debounces a burst of auto-update caret moves into one request for the last position", async () => {
  const shown = vi.spyOn(docs, "showInDocWindow").mockImplementation(() => {});
  vi.spyOn(docs, "docWindowVisible").mockReturnValue(true);
  const hover: Hover = { contents: { kind: "markdown", value: "**last** docs" }, range: null };
  const hoverRequest = vi.spyOn(commands, "lspHover").mockResolvedValue({ status: "ok", data: hover });
  const request = vi.spyOn(lsp, "lspRequest").mockImplementation(async (run) => {
    await run();
    return hover;
  });
  installAutoUpdate();
  const view = editor();
  register(view);

  for (const offset of [18, 20, 22, 24]) {
    _emitEditorEvent({ type: "caretMoved", doc: 1, path: "/p/A.java", line: 0, col: offset, offset });
  }
  await settle();
  expect(request).not.toHaveBeenCalled();

  await afterDebounce();
  expect(request).toHaveBeenCalledTimes(1);
  expect(hoverRequest).toHaveBeenCalledTimes(1);
  expect(hoverRequest.mock.calls[0]?.[2]).toEqual({ line: 0, col: 24 });
  await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
  expect(shown.mock.calls[0]?.[0]?.markup).toEqual({ kind: "markdown", value: "**last** docs" });
});
