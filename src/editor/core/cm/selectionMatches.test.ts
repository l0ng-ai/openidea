import { afterEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorSettings } from "@/platform/ipc";
import { scrollbarMarks } from "@/editor/api";
import { history } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { commentLine } from "./comments";
import { selectionMatches } from "./selectionMatches";
import { heavyExtension } from "./setup";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
});

function mount(doc: string, selection: EditorSelection, extensions: Extension = selectionMatches()) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const v = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [EditorState.allowMultipleSelections.of(true), extensions],
    }),
    parent,
  });
  views.push(v);
  return v;
}

const matches = (v: EditorView) => [...v.contentDOM.querySelectorAll(".cm-selectionMatch")].map((el) => el.textContent);

describe("selectionMatches", () => {
  it("highlights other occurrences of a non-whitespace selection without marking the selection itself", () => {
    const doc = "  foo\n    foo\n  foobar";
    const v = mount(doc, EditorSelection.single(2, 5));
    expect(matches(v)).toEqual(["foo", "foo"]);
  });

  it.each([
    ["spaces", "  a\n  b\n    c", 0, 2],
    ["four spaces", "    a\n    b\n    c", 0, 4],
    ["tabs", "\t\ta\n\t\tb\n\t\tc", 0, 2],
    ["mixed spaces, tabs, and newlines", " \t\n \ta\n \t\n \tb", 0, 5],
  ])("skips whitespace-only selections (%s)", (_label, doc, from, to) => {
    const v = mount(doc, EditorSelection.single(from, to));
    expect(matches(v)).toEqual([]);
  });

  it("still highlights selections containing both whitespace and non-whitespace", () => {
    const doc = "  a: 1\n  a: 2\n  a: 3";
    const v = mount(doc, EditorSelection.single(0, 4)); // "  a:"
    expect(matches(v)).toEqual(["  a:", "  a:"]);
  });

  it("respects minSelectionLength, max length, multiple selections, and maxMatches", () => {
    const doc = "ab ab ab ab";
    // Below minSelectionLength (default 2)
    expect(matches(mount(doc, EditorSelection.single(0, 1)))).toEqual([]);
    // Multiple selections
    expect(
      matches(mount(doc, EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(3, 5)]))),
    ).toEqual([]);
    // Exceeds maxMatches
    expect(matches(mount(doc, EditorSelection.single(0, 2), selectionMatches({ maxMatches: 2 })))).toEqual([]);
    // Exceeds 200-char limit
    const long = "x".repeat(201);
    expect(matches(mount(`${long}\n${long}`, EditorSelection.single(0, 201)))).toEqual([]);
  });

  it("updates when selection changes or document is edited", () => {
    vi.useFakeTimers();
    const v = mount("  foo\n  foo\n  bar", EditorSelection.single(2, 5));
    expect(matches(v)).toEqual(["foo"]);
    // Moving selection to leading spaces clears highlights.
    v.dispatch({ selection: EditorSelection.single(0, 2) });
    expect(matches(v)).toEqual([]);
    // Moving back restores, and editing updates matches.
    vi.advanceTimersByTime(1000);
    v.dispatch({ selection: EditorSelection.single(2, 5) });
    expect(matches(v)).toEqual(["foo"]);
    v.dispatch({ changes: { from: 14, to: 17, insert: "foo" } });
    expect(matches(v)).toEqual(["foo", "foo"]);
  });

  it("shows matches at once for a selection made after a pause and for a double-click", () => {
    vi.useFakeTimers();
    const v = mount("  foo\n  foo\n  foo", EditorSelection.single(2, 3));
    vi.advanceTimersByTime(1000);
    v.dispatch({ selection: EditorSelection.single(2, 4) }); // a single Shift+Right
    expect(matches(v)).toEqual(["fo", "fo"]);
    v.dispatch({ selection: EditorSelection.single(8) }); // double-click: caret first,
    vi.advanceTimersByTime(20);
    v.dispatch({ selection: EditorSelection.single(8, 11) }); // then the word, right after
    expect(matches(v)).toEqual(["foo", "foo"]);
  });

  it("clears matches while a selection keeps changing and finds them once it settles", () => {
    vi.useFakeTimers();
    const v = mount("  foo\n  foo\n  foo", EditorSelection.single(2, 3));
    vi.advanceTimersByTime(1000);
    v.dispatch({ selection: EditorSelection.single(2, 4) });
    vi.advanceTimersByTime(30); // key repeat
    v.dispatch({ selection: EditorSelection.single(2, 5) });
    expect(matches(v)).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(matches(v)).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(matches(v)).toEqual(["foo", "foo"]);
  });

  it("keeps waiting when the editor scrolls while the selection is still changing", async () => {
    vi.useFakeTimers();
    const doc = Array.from({ length: 400 }, () => "  foo").join("\n");
    const v = mount(doc, EditorSelection.single(2, 3));
    vi.advanceTimersByTime(1000);
    v.dispatch({ selection: EditorSelection.single(2, 4) });
    vi.advanceTimersByTime(30);
    v.dispatch({ selection: EditorSelection.single(2, 5) });
    const from = v.viewport.from;
    v.dispatch({ effects: EditorView.scrollIntoView(doc.length) });
    await vi.advanceTimersToNextFrame();
    expect(v.viewport.from).not.toBe(from);
    expect(matches(v)).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(matches(v).length).toBeGreaterThan(0);
  });

  it("does not wait when the selection is set again unchanged or becomes a multi-cursor selection", () => {
    vi.useFakeTimers();
    const v = mount("  foo\n  foo\n  foo", EditorSelection.single(2, 3));
    vi.advanceTimersByTime(1000);
    v.dispatch({ selection: EditorSelection.single(2, 5) });
    vi.advanceTimersByTime(30);
    v.dispatch({ selection: EditorSelection.single(2, 5) });
    expect(matches(v)).toEqual(["foo", "foo"]);
    vi.advanceTimersByTime(30);
    v.dispatch({
      selection: EditorSelection.create([EditorSelection.range(2, 5), EditorSelection.cursor(10)]),
    });
    const dispatch = vi.spyOn(v, "dispatch");
    vi.advanceTimersByTime(1000);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not interfere with repeated line comments", () => {
    vi.useFakeTimers();
    // A text selection plus a caret on a blank line: the second ⌘/ only moves that caret down when
    // it is recognised as a repeat, which an extra transaction between the two would break.
    const doc = "let a = 1;\nlet b = 2;\n\nlet d = 4;\n\nlet f = 6;\n";
    const run = (highlightSelection: boolean) => {
      const settings = {
        codeEditing: { highlightSelection },
      } as unknown as EditorSettings;
      const v = mount(doc, EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.cursor(25)]), [
        history(),
        javascript(),
        heavyExtension(doc.length, settings),
      ]);
      vi.advanceTimersByTime(1000);
      commentLine(v);
      vi.advanceTimersByTime(160);
      commentLine(v);
      return [v.state.doc.toString(), v.state.selection.ranges.map((r) => [r.anchor, r.head])];
    };
    expect(run(true)).toEqual(run(false));
  });

  it("leaves no pending search once the editor is destroyed or switches documents", () => {
    vi.useFakeTimers();
    const doc = "  foo\n  foo\n  foo";
    for (const end of [(v: EditorView) => v.destroy(), (v: EditorView) => v.setState(EditorState.create({ doc }))]) {
      const v = mount(doc, EditorSelection.single(2, 3));
      vi.advanceTimersByTime(1000);
      v.dispatch({ selection: EditorSelection.single(2, 4) });
      vi.advanceTimersByTime(30);
      v.dispatch({ selection: EditorSelection.single(2, 5) });
      const dispatch = vi.spyOn(v, "dispatch");
      end(v);
      vi.advanceTimersByTime(1000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("wires into heavyExtension and respects codeEditing.highlightSelection", () => {
    const yaml = "services:\n  app:\n    image: nginx\n    restart: always";
    expect(matches(mount(yaml, EditorSelection.single(10, 12), heavyExtension(yaml.length)))).toEqual([]);

    const dup = "image: a\nimage: b";
    expect(matches(mount(dup, EditorSelection.single(0, 5), heavyExtension(dup.length)))).toEqual(["image"]);
    const disabled = {
      codeEditing: { highlightSelection: false },
    } as unknown as EditorSettings;
    expect(matches(mount(dup, EditorSelection.single(0, 5), heavyExtension(dup.length, disabled)))).toEqual([]);
  });

  describe("overview lane marks", () => {
    const marks = (v: EditorView) => v.state.facet(scrollbarMarks).map((m) => m.from);
    const long = ["foo", ...Array.from({ length: 2000 }, () => "bar"), "foo", "foo"].join("\n");
    const offscreen = [long.length - 7, long.length - 3];
    function selected(doc = long, extensions?: Extension) {
      vi.useFakeTimers();
      const v = mount(doc, EditorSelection.single(0, 3), extensions);
      vi.advanceTimersByTime(1000);
      return v;
    }

    it("marks every other occurrence in the document once the selection settles", () => {
      vi.useFakeTimers();
      const v = mount(long, EditorSelection.single(0));
      v.dispatch({ selection: EditorSelection.single(0, 3) });
      expect(marks(v)).toEqual([]);
      vi.advanceTimersByTime(1000);
      expect(v.viewport.to).toBeLessThan(offscreen[0]!);
      expect(marks(v)).toEqual(offscreen);
      expect(v.state.facet(scrollbarMarks)[0]!.color).toBe("var(--identifier-under-caret-stripe)");
    });

    it("stops at the match limit", () => {
      expect(marks(selected(long, selectionMatches({ maxMatches: 1 })))).toEqual(offscreen.slice(0, 1));
    });

    it.each([
      ["cleared", EditorSelection.single(1)],
      ["whitespace only", EditorSelection.single(3, 4)],
      ["too short", EditorSelection.single(0, 1)],
      ["too long", EditorSelection.single(0, 201)],
      ["multi-cursor", EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.cursor(5)])],
    ])("clears the marks at once when the selection is %s", (_label, selection) => {
      const v = selected(long.replace("\n", "  "));
      v.dispatch({ selection: EditorSelection.single(0, 3) });
      vi.advanceTimersByTime(1000);
      expect(marks(v).length).toBeGreaterThan(0);
      v.dispatch({ selection });
      expect(marks(v)).toEqual([]);
      vi.advanceTimersByTime(1000);
      expect(marks(v)).toEqual([]);
    });

    it("clears the marks when highlighting is turned off", () => {
      vi.useFakeTimers();
      const setting = new Compartment();
      const v = mount(long, EditorSelection.single(0, 3), setting.of(selectionMatches()));
      vi.advanceTimersByTime(1000);
      v.dispatch({ effects: setting.reconfigure([]) });
      expect(marks(v)).toEqual([]);
    });

    it("moves the marks with an edit, then searches again", () => {
      const v = selected();
      const end = v.state.doc.length;
      v.dispatch({
        changes: [
          { from: 4, insert: "x\n" },
          { from: end, insert: "\nfoo" },
        ],
      });
      expect(marks(v)).toEqual(offscreen.map((p) => p + 2));
      vi.advanceTimersByTime(1000);
      expect(marks(v)).toEqual([...offscreen.map((p) => p + 2), end + 3]);
    });
  });
});
