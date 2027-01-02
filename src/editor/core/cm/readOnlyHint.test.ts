import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { readOnlyExtension } from "./setup";

const hint = () => document.querySelector(".cm-lsp-hint")?.textContent ?? null;
let views: EditorView[] = [];

function make(readOnly: boolean): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc: "class Lib {}", extensions: readOnlyExtension(readOnly) }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function attemptEdit(view: EditorView, type = "beforeinput"): void {
  view.contentDOM.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const view of views) view.destroy();
  views = [];
  document.querySelectorAll(".cm-tooltip").forEach((el) => el.remove());
  vi.useRealTimers();
});

describe("read-only edit hint", () => {
  it("keeps the caret visible while refusing edits", () => {
    const view = make(true);
    expect(view.state.facet(EditorView.editable)).toBe(true);
    expect(view.state.readOnly).toBe(true);
    attemptEdit(view, "beforeinput");
    expect(view.state.doc.toString()).toBe("class Lib {}");
  });

  it("raises File is read-only above the caret on an edit attempt", () => {
    const view = make(true);
    attemptEdit(view, "beforeinput");
    expect(hint()).toBe("File is read-only");
  });

  it.each(["paste", "cut", "drop"])("also reports a %s attempt", (type) => {
    const view = make(true);
    attemptEdit(view, type);
    expect(hint()).toBe("File is read-only");
  });

  it("does nothing on editable documents", () => {
    const view = make(false);
    attemptEdit(view, "beforeinput");
    expect(hint()).toBeNull();
  });

  it("dismisses the balloon after a timeout", () => {
    const view = make(true);
    attemptEdit(view, "beforeinput");
    expect(hint()).toBe("File is read-only");
    vi.advanceTimersByTime(2500);
    expect(hint()).toBeNull();
  });
});
