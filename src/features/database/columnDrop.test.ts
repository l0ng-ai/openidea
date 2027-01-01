import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { useTabs } from "@/editor/core/controller";
import { useDocMeta, type DocMeta } from "@/editor/core/model/document";
import { DB_COLUMNS_DRAG, dropColumnNames, hideDropCursor, insertColumnNames, showDropCursor } from "./columnDrop";

const views: EditorView[] = [];

function makeView(doc: string, selection: EditorSelection): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, selection, extensions: [EditorState.allowMultipleSelections.of(true)] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useEditorRegistry.setState({ editors: new Set(), active: null });
  hideDropCursor();
});

describe("column drag", () => {
  it("drags the selected column names as a JSON list", () => {
    expect(DB_COLUMNS_DRAG).toBe("application/x-openidea-db-columns");
  });

  it("puts every name at the single caret, joined with the file's line break", () => {
    const view = makeView("abc", EditorSelection.single(1));
    insertColumnNames(view, ["u", "i"], 1, "\n");
    expect(view.state.doc.toString()).toBe("au\nibc");
    expect(view.state.selection.main.head).toBe(4);
  });

  it("joins with CRLF and CR when the file uses them", () => {
    // The document splits the inserted text on its line breaks, whichever the file uses.
    const crLf = makeView("abc", EditorSelection.single(1));
    insertColumnNames(crLf, ["u", "i"], 1, "\r\n");
    expect(crLf.state.doc.lines).toBe(2);
    expect(crLf.state.doc.toString()).toBe("au\nibc");
    const cr = makeView("abc", EditorSelection.single(1));
    insertColumnNames(cr, ["u", "i"], 1, "\r");
    expect(cr.state.doc.lines).toBe(2);
    expect(cr.state.doc.toString()).toBe("au\nibc");
  });

  it("replaces a selection containing the drop position", () => {
    const view = makeView("abcdef", EditorSelection.single(1, 3));
    insertColumnNames(view, ["u", "i"], 2, "\n");
    expect(view.state.doc.toString()).toBe("au\nidef");
    expect(view.state.selection.main.head).toBe(4);
  });

  it("gives one name per caret and puts the excess at the drop position", () => {
    const view = makeView("ab\ncd", EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(4)]));
    insertColumnNames(view, ["X", "Y", "Z"], 5, "\n");
    expect(view.state.doc.toString()).toBe("aXb\ncYdZ");
  });

  it("leaves the extra carets alone when there are fewer names than carets", () => {
    const view = makeView(
      "abcd",
      EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(2), EditorSelection.cursor(3)]),
    );
    insertColumnNames(view, ["X", "Y"], null, "\n");
    expect(view.state.doc.toString()).toBe("aXbYcd");
  });

  it("falls back to the main caret when the drop position is unknown", () => {
    const view = makeView("abc", EditorSelection.single(2));
    insertColumnNames(view, ["X"], null, "\n");
    expect(view.state.doc.toString()).toBe("abXc");
  });

  const handle = (view: EditorView, tabId: string): TextEditorHandle => ({
    view,
    ctx: { doc: 1, path: "/t.ts", language: "text", uiMode: null, readOnly: false },
    tabId,
  });

  function seed(editors: TextEditorHandle[], pane: { id: string; active: string | null }, active?: TextEditorHandle) {
    useEditorRegistry.setState({ editors: new Set(editors), active: active ?? null });
    useTabs.setState({ panes: { [pane.id]: { id: pane.id, tabs: [], active: pane.active, mru: [] } } });
  }

  it("drops into the editor of the pane under the pointer", () => {
    const view = makeView("abc", EditorSelection.single(1));
    seed([handle(view, "t1")], { id: "p1", active: "t1" });
    dropColumnNames(JSON.stringify(["u"]), { paneId: "p1", zone: "center" });
    expect(view.state.doc.toString()).toBe("aubc");
  });

  it("falls back to the active editor when the pane shows no text editor", () => {
    const view = makeView("abc", EditorSelection.single(1));
    seed([handle(view, "t1")], { id: "p1", active: null }, handle(view, "t1"));
    dropColumnNames(JSON.stringify(["u"]), { paneId: "p1", zone: "center" });
    expect(view.state.doc.toString()).toBe("aubc");
  });

  it("joins the names with the file's line break when dropping", () => {
    const view = makeView("abc", EditorSelection.single(1));
    seed([handle(view, "t1")], { id: "p1", active: "t1" });
    useDocMeta.setState({
      "/t.ts": {
        doc: 1,
        path: "/t.ts",
        language: "text",
        uiMode: null,
        encoding: "utf-8",
        hasBom: false,
        lineEnding: "crLf",
        readOnly: false,
        dirty: false,
        canReloadEncoding: false,
        banner: null,
        indent: { tabSize: 4, insertSpaces: true },
      } satisfies DocMeta,
    });
    dropColumnNames(JSON.stringify(["u", "i"]), { paneId: "p1", zone: "center" });
    expect(view.state.doc.lines).toBe(2);
    expect(view.state.doc.toString()).toBe("au\nibc");
  });

  it("ignores a malformed or empty payload", () => {
    const view = makeView("abc", EditorSelection.single(1));
    seed([handle(view, "t1")], { id: "p1", active: "t1" });
    dropColumnNames("not json", { paneId: "p1", zone: "center" });
    dropColumnNames("[]", { paneId: "p1", zone: "center" });
    dropColumnNames('{"a":1}', { paneId: "p1", zone: "center" });
    expect(view.state.doc.toString()).toBe("abc");
  });

  it("shows the insertion caret where the drop lands while hovering", () => {
    const view = makeView("abcdef", EditorSelection.single(1));
    const h = handle(view, "t1");
    seed([h], { id: "p1", active: "t1" });
    vi.spyOn(view, "posAtCoords").mockReturnValue(3);
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 10, right: 11, top: 5, bottom: 18 });
    showDropCursor({ paneId: "p1", zone: "center", x: 40, y: 40 });
    const cursor = document.querySelector<HTMLElement>("[data-drop-cursor]");
    expect(cursor?.style.left).toBe("10px");
    expect(cursor?.style.top).toBe("5px");
    expect(cursor?.style.height).toBe("13px");
    hideDropCursor();
    expect(document.querySelector("[data-drop-cursor]")).toBeNull();
  });

  it("does nothing when no editor takes the drop", () => {
    const view = makeView("abc", EditorSelection.single(1));
    seed([], { id: "p1", active: null });
    dropColumnNames(JSON.stringify(["u"]), { paneId: "p1", zone: "center" });
    expect(view.state.doc.toString()).toBe("abc");
  });
});
