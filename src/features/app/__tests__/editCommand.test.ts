import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { history } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editCommand } from "../appActions";
import * as contributions from "@/workbench/contributions";
import { readClipboardPlainText } from "@/platform/clipboard";

vi.mock("@/platform/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/clipboard")>();
  return { ...actual, readClipboardPlainText: vi.fn() };
});

describe("Edit menu Undo / Redo", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.restoreAllMocks();
  });

  it("use the focused editor's history, including programmatic edits", () => {
    view = new EditorView({ state: EditorState.create({ doc: "a", extensions: history() }), parent: document.body });
    view.dispatch({ changes: { from: 1, insert: "b" }, userEvent: "input.complete" });
    view.contentDOM.focus();
    editCommand("undo")();
    expect(view.state.doc.toString()).toBe("a");
    editCommand("redo")();
    expect(view.state.doc.toString()).toBe("ab");
  });

  it("routes custom document history before CodeMirror's independent local history", () => {
    const parent = document.createElement("div");
    parent.dataset.paneId = "custom-pane";
    document.body.appendChild(parent);
    view = new EditorView({ state: EditorState.create({ doc: "local", extensions: history() }), parent });
    view.dispatch({ changes: { from: 5, insert: " edit" }, userEvent: "input" });
    let source = "backend edited";
    vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      openFile: async () => {},
      openInput: async () => {},
      activePath: () => "/p/notebook.ipynb",
      activeCursor: () => null,
      saveAll: async () => {},
      documentHistory: (command) => {
        source = command === "undo" ? "backend original" : "backend edited";
        return true;
      },
    });
    view.contentDOM.focus();
    editCommand("undo")();
    expect(source).toBe("backend original");
    expect(view.state.doc.toString()).toBe("local edit");
    editCommand("redo")();
    expect(source).toBe("backend edited");
    expect(view.state.doc.toString()).toBe("local edit");
    parent.remove();
  });
});

describe("Edit menu Paste", () => {
  let view: EditorView | null = null;

  beforeEach(() => {
    vi.mocked(readClipboardPlainText).mockReset();
    Object.defineProperty(document, "execCommand", { configurable: true, writable: true, value: vi.fn() });
  });

  afterEach(() => {
    view?.destroy();
    view = null;
    Reflect.deleteProperty(document, "execCommand");
    vi.restoreAllMocks();
  });

  it("pastes clipboard text into the focused editor in one transaction", async () => {
    vi.mocked(readClipboardPlainText).mockResolvedValue("one\r\ntwo\r\nthree");
    view = new EditorView({ state: EditorState.create({ doc: "" }), parent: document.body });
    view.contentDOM.focus();

    await editCommand("paste")();

    expect(view.state.doc.toString()).toBe("one\ntwo\nthree");
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it("keeps the DOM paste for fields outside the editor", async () => {
    vi.mocked(readClipboardPlainText).mockResolvedValue("PASTED");
    view = new EditorView({ state: EditorState.create({ doc: "kept" }), parent: document.body });
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    input.focus();

    await editCommand("paste")();

    expect(document.execCommand).toHaveBeenCalledWith("insertText", false, "PASTED");
    expect(view.state.doc.toString()).toBe("kept");
    input.remove();
  });
});
