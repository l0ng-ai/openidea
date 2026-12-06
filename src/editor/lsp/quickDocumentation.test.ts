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

function editor() {
  const view = new EditorView({
    state: EditorState.create({
      doc: "class A { void run() { foo(); } }",
      selection: { anchor: 24 },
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
