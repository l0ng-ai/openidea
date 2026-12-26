import { describe, expect, it } from "vitest";
import { ChangeSet, EditorState, Text, type TransactionSpec } from "@codemirror/state";
import { transientChange } from "@/editor/api";
import { TransientDoc } from "./transient";

const base = () => EditorState.create({ doc: "abcdef" });

function compose(
  doc: TransientDoc,
  state: EditorState,
  model: string,
  changes: TransactionSpec["changes"],
  temporary: boolean,
) {
  const tr = state.update({
    changes,
    annotations: temporary ? [transientChange.of(true)] : [],
  });
  const edit = doc.local(tr, Text.of(model.split("\n")));
  return { state: tr.state, edit };
}

function applied(edit: ChangeSet | null, text: string) {
  return edit ? edit.apply(Text.of(text.split("\n"))).toString() : text;
}

describe("TransientDoc", () => {
  it("passes real edits through when there is no preedit", () => {
    const transient = new TransientDoc();
    const { state, edit } = compose(transient, base(), "abcdef", { from: 0, insert: "X" }, false);
    expect(applied(edit, "abcdef")).toBe("Xabcdef");
    expect(transient.active).toBe(false);
    expect(state.doc.toString()).toBe("Xabcdef");
  });

  it("maps an edit elsewhere to model coordinates and carries the preedit over it", () => {
    const transient = new TransientDoc();
    const withPreedit = compose(transient, base(), "abcdef", { from: 3, insert: "ni" }, true);
    expect(withPreedit.state.doc.toString()).toBe("abcnidef");
    expect(transient.active).toBe(true);

    const edited = compose(transient, withPreedit.state, "abcdef", { from: 0, insert: "X" }, false);
    expect(applied(edited.edit, "abcdef")).toBe("Xabcdef");
    expect(edited.state.doc.toString()).toBe("Xabcnidef");
    const restore = transient.restore(Text.of(["Xabcdef"]));
    expect(restore && restore.apply(Text.of(edited.state.doc.toString().split("\n"))).toString()).toBe("Xabcdef");
  });

  it("keeps the preedit before text inserted at its end (cursor position)", () => {
    const transient = new TransientDoc();
    const withPreedit = compose(transient, base(), "abcdef", { from: 3, insert: "ni" }, true);
    const edited = compose(transient, withPreedit.state, "abcdef", { from: 5, insert: "X" }, false);
    expect(applied(edited.edit, "abcdef")).toBe("abcXdef");
    expect(edited.state.doc.toString()).toBe("abcniXdef");
    const restore = transient.restore(Text.of(["abcXdef"]));
    expect(restore && restore.apply(Text.of(edited.state.doc.toString().split("\n"))).toString()).toBe("abcXdef");
  });

  it("cancels the preedit when an edit replaces it", () => {
    const transient = new TransientDoc();
    const withPreedit = compose(transient, base(), "abcdef", { from: 3, insert: "ni" }, true);
    const edited = compose(transient, withPreedit.state, "abcdef", { from: 3, to: 5, insert: "你" }, false);
    expect(applied(edited.edit, "abcdef")).toBe("abc你def");
    expect(edited.state.doc.toString()).toBe("abc你def");
    expect(transient.active).toBe(false);
  });

  it("maps model changes into view coordinates over the preedit", () => {
    const transient = new TransientDoc();
    const withPreedit = compose(transient, base(), "abcdef", { from: 3, insert: "ni" }, true);
    const external = ChangeSet.of([{ from: 0, insert: "Y" }], 6);
    const mapped = transient.external(external);
    const viewAfter = mapped.apply(withPreedit.state.doc);
    expect(viewAfter.toString()).toBe("Yabcnidef");
    const restore = transient.restore(Text.of(["Yabcdef"]));
    expect(restore && restore.apply(viewAfter).toString()).toBe("Yabcdef");
  });
});

describe("a preedit that replaced a selection", () => {
  it("is over once the replaced text is back", () => {
    const transient = new TransientDoc();
    const replaced = compose(transient, base(), "abcdef", { from: 0, to: 3, insert: "n" }, true);
    const restored = compose(transient, replaced.state, "abcdef", { from: 0, to: 1, insert: "abc" }, true);
    expect(restored.state.doc.toString()).toBe("abcdef");
    expect(transient.active).toBe(false);
    const edited = compose(transient, restored.state, "abcdef", { from: 1, insert: "X" }, false);
    expect(applied(edited.edit, "abcdef")).toBe("aXbcdef");
  });
});
