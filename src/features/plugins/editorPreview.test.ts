import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { editorPreviewExtension, previewField, showEditorPreview } from "./editorPreview";

const views: EditorView[] = [];

function make(doc: string) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [history(), editorPreviewExtension] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, keyCode?: number) {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true }), "editor");
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("editor preview", () => {
  it("accepts with Enter and keeps the preview text", async () => {
    const view = make("hello world");
    const result = showEditorPreview(view, 6, 11, "there");
    expect(view.state.doc.toString()).toBe("hello there");
    expect(view.state.field(previewField)).toEqual({ from: 6, to: 11, original: "world" });
    press(view, "Enter", 13);
    await expect(result).resolves.toBe(true);
    expect(view.state.doc.toString()).toBe("hello there");
    expect(view.state.field(previewField)).toBeNull();
  });

  it("rejects with Escape and restores the original text", async () => {
    const view = make("hello world");
    const result = showEditorPreview(view, 6, 11, "there");
    press(view, "Escape", 27);
    await expect(result).resolves.toBe(false);
    expect(view.state.doc.toString()).toBe("hello world");
    expect(view.state.field(previewField)).toBeNull();
  });

  it("keeps text typed at the preview's end outside the range, so reject keeps it", async () => {
    const view = make("hello world");
    const result = showEditorPreview(view, 6, 11, "there");
    view.dispatch({ changes: { from: 11, to: 11, insert: "!" } });
    expect(view.state.doc.toString()).toBe("hello there!");
    expect(view.state.field(previewField)).toEqual({ from: 6, to: 11, original: "world" });
    press(view, "Escape", 27);
    await expect(result).resolves.toBe(false);
    expect(view.state.doc.toString()).toBe("hello world!");
  });

  it("accepts when the user types inside the preview", async () => {
    const view = make("hello world");
    const result = showEditorPreview(view, 6, 11, "there");
    view.dispatch({ changes: { from: 8, to: 8, insert: "X" } });
    await expect(result).resolves.toBe(true);
    expect(view.state.doc.toString()).toBe("hello thXere");
    expect(view.state.field(previewField)).toBeNull();
  });

  it("accepts and rejects through the toolbar buttons", async () => {
    const view = make("hello world");
    const accepted = showEditorPreview(view, 6, 11, "there");
    const accept = view.dom.querySelector<HTMLButtonElement>('button[data-preview-action="accept"]');
    expect(accept?.textContent).toBe("Accept");
    accept?.click();
    await expect(accepted).resolves.toBe(true);
    expect(view.state.doc.toString()).toBe("hello there");

    const rejected = showEditorPreview(view, 6, 11, "again");
    const reject = view.dom.querySelector<HTMLButtonElement>('button[data-preview-action="reject"]');
    expect(reject?.textContent).toBe("Reject");
    reject?.click();
    await expect(rejected).resolves.toBe(false);
    expect(view.state.doc.toString()).toBe("hello there");
  });

  it("inserts the preview as one undoable transaction", async () => {
    const view = make("hello world");
    const result = showEditorPreview(view, 6, 11, "there");
    undo(view);
    expect(view.state.doc.toString()).toBe("hello world");
    press(view, "Escape", 27);
    await expect(result).resolves.toBe(false);
  });
});
