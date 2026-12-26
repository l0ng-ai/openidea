import { afterEach, expect, it, vi } from "vitest";
import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";

// Read when the editor view module loads.
vi.stubGlobal("navigator", { ...navigator, userAgent: "Mozilla/5.0 Chrome/146.0.0.0 Safari/537.36", vendor: "" });
const { Decoration, EditorView } = await import("@codemirror/view");

/** A mark of class `name` over the range last set. */
function layer(name: string) {
  const set = StateEffect.define<{ from: number; to: number }>();
  const field = StateField.define({
    create: () => Decoration.none,
    update(value, tr) {
      for (const e of tr.effects)
        if (e.is(set)) return Decoration.set(Decoration.mark({ class: name }).range(e.value.from, e.value.to));
      return value.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return { set, field };
}

let view: InstanceType<typeof EditorView>;
afterEach(() => view.destroy());

it("puts the browser's caret back when a mark around it moves into another one", () => {
  const word = layer("word");
  const error = layer("error");
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: "getSingl",
      selection: { anchor: 8 },
      extensions: [word.field, Prec.high(error.field)],
    }),
  });
  view.focus();
  view.dispatch({ effects: [word.set.of({ from: 0, to: 7 }), error.set.of({ from: 7, to: 8 })] });
  const typed = getSelection()!.focusNode!;
  expect(typed.nodeValue).toBe("l");

  const collapse = vi.spyOn(Selection.prototype, "collapse");
  view.dispatch({ effects: word.set.of({ from: 0, to: 8 }) });
  expect(view.contentDOM.querySelector(".word > .error")!.firstChild).toBe(typed);
  expect(collapse).toHaveBeenCalledWith(typed, 1);

  // Nothing moved around the caret: the selection is left alone.
  collapse.mockClear();
  view.dispatch({ effects: word.set.of({ from: 0, to: 8 }) });
  expect(collapse).not.toHaveBeenCalled();
  collapse.mockRestore();
});
