import { closeBrackets, deleteBracketPair } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorPrefs } from "@/platform/editorSettings";
import { overwriteField, toggleOverwrite } from "./overwrite";
import { pairingExtension } from "./prefs";

const views: EditorView[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

/** An editor on `text`, with the caret at `|`. */
function editor(text: string, { pairBrackets = true, readOnly = false } = {}): EditorView {
  const prefs = editorPrefs(null);
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(text.indexOf("|")),
      extensions: [
        history(),
        closeBrackets(),
        overwriteField,
        EditorState.readOnly.of(readOnly),
        pairingExtension({
          prefs: { ...prefs, smartKeys: { ...prefs.smartKeys, pairBrackets } },
          language: "cpp",
          readOnly,
        }),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const show = ({ state }: EditorView) => {
  const { head } = state.selection.main;
  return `${state.sliceDoc(0, head)}|${state.sliceDoc(head)}`;
};

/** Text an input method composes: in the document before the composition ends. */
function compose(view: EditorView, text: string, inserted = text) {
  const event = (type: string, data: string) =>
    view.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
  event("compositionstart", "");
  const { head } = view.state.selection.main;
  const insert = () =>
    view.state.update({
      changes: { from: head, insert: inserted },
      selection: { anchor: head + inserted.length },
      userEvent: "input.type.compose",
    });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, head, head, inserted, insert)))
    view.dispatch(insert());
  event("compositionend", text);
  vi.runAllTimers();
}

describe("brackets an input method composes", () => {
  it.each([
    ["(", "f(|)"],
    ["[", "f[|]"],
    ["{", "f{|}"],
  ])("pairs %s, as one edit", (bracket, expected) => {
    const view = editor("f|");
    compose(view, bracket);
    expect(show(view)).toBe(expected);
    undo(view);
    expect(show(view)).toBe("f|");
  });

  it("makes a pair Backspace deletes and its closing bracket steps out of", () => {
    const view = editor("f|");
    compose(view, "(");
    compose(view, ")");
    expect(show(view)).toBe("f()|");

    const other = editor("f|");
    compose(other, "(");
    expect(deleteBracketPair(other)).toBe(true);
    expect(show(other)).toBe("f|");
  });

  it("steps over a closing bracket that was already there", () => {
    const view = editor("f(a|)");
    compose(view, ")");
    expect(show(view)).toBe("f(a)|");
  });

  it("follows the rules of typed brackets", () => {
    const beforeName = editor("|name");
    compose(beforeName, "(");
    expect(show(beforeName)).toBe("(|name");

    const off = editor("f|", { pairBrackets: false });
    compose(off, "(");
    expect(show(off)).toBe("f(|");
  });

  it("leaves other commits alone", () => {
    for (const text of ["（", "你", "()", '"']) {
      const view = editor("f |");
      compose(view, text);
      expect(show(view)).toBe(`f ${text}|`);
    }
    // The input method put the pair in itself.
    const paired = editor("f|");
    compose(paired, "(", "()");
    expect(show(paired)).toBe("f()|");
  });

  it("only replaces characters in overwrite mode", () => {
    const view = editor("|  ");
    toggleOverwrite(view);
    compose(view, "(");
    expect(view.state.doc.toString()).not.toContain(")");
  });
});
