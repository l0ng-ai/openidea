import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DocumentAttachment } from "@/editor/api";
import { Fragment, type FragmentRange } from "../fragmentSide";

/** An open document other views edit too. */
function openDocument(text: string) {
  let contents = Text.of(text.split("\n"));
  const listeners = new Set<(changes: ChangeSet) => void>();
  const edit = (spec: ChangeSpec) => {
    const changes = ChangeSet.of(spec, contents.length);
    contents = changes.apply(contents);
    for (const listener of listeners) listener(changes);
  };
  const attachment = {
    readOnly: false,
    contents: () => contents,
    edit,
    subscribeReadOnly: () => () => {},
    subscribeExternalChanges: (listener: (changes: ChangeSet) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as unknown as DocumentAttachment;
  return { attachment, edit, text: () => contents.toString() };
}

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function compare(text: string, part: string) {
  const from = text.indexOf(part);
  const range: FragmentRange = { from, to: from + part.length, document: text };
  const doc = openDocument(text);
  const lost = vi.fn();
  const open = () => {
    const fragment = new Fragment(range, lost);
    const detach = fragment.attach(doc.attachment);
    const view = new EditorView({ doc: fragment.text, extensions: fragment.extension });
    views.push(view);
    return { fragment, detach, view };
  };
  return { doc, lost, open, ...open() };
}

describe("a part of a document as a diff side", () => {
  it("writes only the part", () => {
    const { doc, view, fragment } = compare("one\ntwo\nthree\n", "two");
    view.dispatch({ changes: { from: 0, to: 3, insert: "2\n2" } });
    view.dispatch({ changes: { from: 3, insert: "!" } });
    expect(doc.text()).toBe("one\n2\n2!\nthree\n");
    expect(fragment.text.toString()).toBe("2\n2!");
  });

  it("follows edits before, inside and after it", () => {
    const { doc, view } = compare("one\ntwo\nthree\n", "two");
    doc.edit([
      { from: 0, to: 3, insert: "first line" },
      { from: 5, to: 6, insert: "WW" },
      { from: 8, insert: "more\n" },
    ]);
    expect(view.state.doc.toString()).toBe("tWWo");
    view.dispatch({ changes: { from: 0, to: 4, insert: "2" } });
    expect(doc.text()).toBe("first line\n2\nmore\nthree\n");
  });

  it("gets back text undone at its edge", () => {
    const { doc, view } = compare("one\ntwo\nthree\n", "two");
    view.dispatch({ changes: { from: 0, to: 2 } });
    doc.edit({ from: 4, insert: "tw" });
    expect(view.state.doc.toString()).toBe("two");
  });

  it("is read-only once an edit crosses its edge", () => {
    const { doc, lost, view, fragment } = compare("one\ntwo\nthree\n", "two");
    doc.edit({ from: 0, to: 6, insert: "x" });
    expect(lost).toHaveBeenCalledOnce();
    expect(fragment.readOnly).toBe(true);
    view.dispatch({ changes: { from: 0, to: 3, insert: "2" } });
    expect(view.state.doc.toString()).toBe("two");
    expect(doc.text()).toBe("xo\nthree\n");
  });

  it("finds the part again after edits made while the tab was hidden", () => {
    const { doc, view, detach, open } = compare("one\ntwo\nthree\n", "two");
    view.dispatch({ changes: { from: 3, insert: "!" } });
    detach();
    doc.edit({ from: 0, insert: "zero\n" });
    const again = open();
    expect(again.view.state.doc.toString()).toBe("two!");
    again.view.dispatch({ changes: { from: 0, to: 4, insert: "2" } });
    expect(doc.text()).toBe("zero\none\n2\nthree\n");
  });
});
