import { javascript } from "@codemirror/lang-javascript";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { focusedDiffPane, revealDiffPosition } from "@/editor/api";
import { executeAction, getAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { registerEditorActions } from "@/editor/core/actions";
import { viewerBase } from "../cm";

let dispose: () => void;
const views: EditorView[] = [];
const lists: HTMLElement[] = [];

beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose());
afterEach(() => {
  setContext("diffEditorFocus", false);
  for (const view of views.splice(0)) view.destroy();
  for (const list of lists.splice(0)) list.remove();
});

/** A focused diff pane, as the diff editor's viewer builds it. */
function pane(doc: string, readOnly: boolean, anchor = 0, head = anchor): EditorView {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: EditorSelection.single(anchor, head),
      extensions: [javascript(), viewerBase({ readOnly, findBar: true })],
    }),
  });
  views.push(view);
  view.contentDOM.focus();
  setContext("diffEditorFocus", true);
  return view;
}

/** Two editable files in a scroller that has the focus itself, as in an all-in-one diff. */
function focusedList(): EditorView[] {
  const list = document.createElement("div");
  list.tabIndex = -1;
  document.body.append(list);
  lists.push(list);
  const files = ["let a = 1;\nlet b = 2;", "let c = 3;"].map((doc) => {
    const view = pane(doc, false);
    list.append(view.dom);
    return view;
  });
  list.focus();
  return files;
}

describe("text actions in a diff of several files", () => {
  it.each(["code.splitLine", "code.duplicateLine", "code.deleteLine", "code.commentLine", "code.toggleCase"])(
    "%s edits no file while none of them has the focus",
    async (id) => {
      const files = focusedList();
      expect(getAction(id)).toBeDefined();
      await executeAction(id);
      expect(files.map((view) => view.state.doc.toString())).toEqual(["let a = 1;\nlet b = 2;", "let c = 3;"]);
    },
  );

  it("run in the file that has the focus", async () => {
    const files = focusedList();
    files[1]!.contentDOM.focus();
    await executeAction("code.splitLine");
    expect(files.map((view) => view.state.doc.lines)).toEqual([2, 2]);
    // A click beside the text focuses the editor's own scroller.
    files[0]!.scrollDOM.focus();
    await executeAction("code.splitLine");
    expect(files.map((view) => view.state.doc.lines)).toEqual([3, 2]);
  });

  it("keep Go to Line off while no file has the focus", () => {
    const files = focusedList();
    files[0]!.dispatch({ effects: StateEffect.appendConfig.of(revealDiffPosition.of(() => {})) });
    const enabled = () => getAction("navigate.gotoLine")!.enabled!({ ctx: getContext() } as never);
    expect(enabled()).toBe(false);
    files[0]!.contentDOM.focus();
    expect(enabled()).toBe(true);
  });

  it("find the pane that has the focus around an editor shown inside it", () => {
    const outer = pane("let a = 1;", false);
    const comment = pane("a comment", false);
    const widget = document.createElement("div");
    widget.contentEditable = "false";
    widget.append(comment.dom);
    outer.contentDOM.append(widget);
    outer.contentDOM.focus();
    expect(focusedDiffPane(false)).toBe(outer);
    comment.contentDOM.focus();
    expect(document.activeElement).toBe(comment.contentDOM);
    expect(focusedDiffPane(false)).toBe(comment);
  });
});

describe("text actions in a diff", () => {
  it("copies the focused read-only selection in the requested format", async () => {
    const view = pane("let a = 1;", true, 4, 9);
    const clipboard = new Map<string, string>();
    const copy = vi.fn(() => {
      const event = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          setData: (type: string, value: string) => clipboard.set(type, value),
          clearData: () => clipboard.clear(),
        },
      });
      document.activeElement?.dispatchEvent(event);
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: copy });
    try {
      await executeAction("code.copyAsRichText");
      expect(clipboard.get("text/plain")).toBe("a = 1");
      expect(clipboard.get("text/html")).toContain("<pre");
      clipboard.clear();
      await executeAction("code.copyAsPlainText");
      expect(clipboard.get("text/plain")).toBe("a = 1");
      expect(clipboard.has("text/html")).toBe(false);
      expect(copy).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(view.contentDOM);
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("edit the focused editable side", async () => {
    const view = pane("let a = 1;\nlet b = 2;", false);
    expect(await executeAction("code.commentLine")).toBe(true);
    expect(view.state.doc.line(1).text).toBe("//let a = 1;");
    await executeAction("code.duplicateLine");
    expect(view.state.doc.lines).toBe(3);
  });

  it("add a selection for the next occurrence on either side", async () => {
    const view = pane("foo bar foo baz foo", true, 0, 3);
    await executeAction("code.addCaretNextOccurrence");
    await executeAction("code.addCaretNextOccurrence");
    expect(view.state.selection.ranges.map((r) => [r.from, r.to])).toEqual([
      [0, 3],
      [8, 11],
      [16, 19],
    ]);
  });

  it("search again from the top once no next occurrence is left", async () => {
    const view = pane("foo bar foo", false, 8, 11);
    await executeAction("code.addCaretNextOccurrence");
    expect(view.state.selection.ranges).toHaveLength(1);
    await executeAction("code.addCaretNextOccurrence");
    expect(view.state.selection.ranges.map((r) => [r.from, r.to])).toEqual([
      [0, 3],
      [8, 11],
    ]);
  });

  it("leave a side that can't be edited as it is", async () => {
    const view = pane("let a = 1;", true);
    await executeAction("code.commentLine");
    await executeAction("code.duplicateLine");
    expect(view.state.doc.toString()).toBe("let a = 1;");
  });

  it("copies a pane's selection as rich text by default, following the Rich-Text Copy setting (#10392)", () => {
    const previous = useProject.getState().settings;
    const copy = (view: EditorView) => {
      const clipboard = new Map<string, string>();
      const event = new Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          setData: (type: string, value: string) => clipboard.set(type, value),
          clearData: () => clipboard.clear(),
        },
      });
      view.contentDOM.dispatchEvent(event);
      return clipboard;
    };
    try {
      const rich = copy(pane("let a = 1;", true, 4, 9));
      expect(rich.get("text/plain")).toBe("a = 1");
      expect(rich.get("text/html")).toContain("<pre");

      useProject.setState({ settings: { editor: { general: { richTextCopy: false } } } as never });
      const plain = copy(pane("let a = 1;", true, 4, 9));
      expect(plain.has("text/html")).toBe(false);
    } finally {
      useProject.setState({ settings: previous });
    }
  });
});
