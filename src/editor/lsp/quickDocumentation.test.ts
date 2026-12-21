import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import * as completion from "./completion";
import * as docs from "./docs";
import * as lsp from "./lsp";
import { quickDocumentation } from "./hover";
import { closePopup, useLspPopup } from "./popupStore";

const views: EditorView[] = [];
afterEach(() => {
  closePopup();
  vi.restoreAllMocks();
  for (const view of views.splice(0)) view.destroy();
});

function editor(doc = "class A { void run() { foo(); } }", anchor = 24) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [lsp.lspDoc.of({ doc: 1, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** A hover the test answers after it has changed the editor. */
function slowHover() {
  let resolve!: (h: unknown) => void;
  vi.spyOn(lsp, "lspRequest").mockReturnValue(new Promise((r) => (resolve = r)) as never);
  return () => resolve({ contents: { kind: "markdown", value: "**foo** docs" }, range: null });
}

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
