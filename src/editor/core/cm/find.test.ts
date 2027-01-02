import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension, Prec, StateEffect } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { getSearchQuery, searchPanelOpen, setSearchQuery } from "@codemirror/search";
import { StreamLanguage } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { languages as cmLanguages } from "@codemirror/language-data";
import { literalKindAt } from "./literals";
import { selectionMarks } from "./selectionMarks";
import { findStyles, markWidgetStyles } from "./theme";
import {
  countMatches,
  findResultLines,
  excludeCurrent,
  findChangedRanges,
  findExcluded,
  isExcluded,
  toggleFindExcluded,
  findExtension,
  findNext,
  findPrevious,
  findScope,
  makeQuery,
  mapScope,
  replaceAll,
  replaceNext,
  setFindScope,
  setFindOpen,
  setQuery,
  setReplacePreview,
  type FindOptions,
} from "./find";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function make(doc: string, o: Partial<FindOptions>, scope?: { from: number; to: number }) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [findExtension()] }),
    parent: document.body,
  });
  views.push(view);
  const q = makeQuery({ search: "", caseSensitive: false, wholeWord: false, regexp: false, replace: "", ...o });
  view.dispatch({ effects: [setSearchQuery.of(q), ...(scope ? [setFindScope.of(scope)] : [])] });
  return view;
}

const sel = (v: EditorView) => [v.state.selection.main.from, v.state.selection.main.to];

class TextWidget extends WidgetType {
  toDOM() {
    const el = document.createElement("span");
    el.className = "widget";
    el.textContent = "hint";
    return el;
  }
}

describe("widgets inside find matches", () => {
  it.each([
    ["before the cursor side", Decoration.widget({ widget: new TextWidget(), side: -1 }).range(3)],
    ["after the cursor side", Decoration.widget({ widget: new TextWidget(), side: 1 }).range(3)],
    ["replacing text", Decoration.replace({ widget: new TextWidget() }).range(2, 4)],
  ])("keep their own colour %s", (_name, widget) => {
    const view = new EditorView({
      parent: document.body,
      doc: "Session",
      extensions: [
        // At the top precedence, as only then does the match wrap the widget.
        Prec.highest(EditorView.decorations.of(Decoration.set(widget))),
        findExtension(),
      ],
    });
    views.push(view);
    view.dispatch({
      effects: [
        setFindOpen.of(true),
        setSearchQuery.of(
          makeQuery({ search: "Session", caseSensitive: true, wholeWord: false, regexp: false, replace: "" }),
        ),
      ],
    });
    const el = view.contentDOM.querySelector<HTMLElement>(".cm-openidea-findMatch .widget")!;
    // Browsers reflect this property to the attribute; jsdom does not.
    el.setAttribute("contenteditable", el.contentEditable);
    expect(el.matches(Object.keys(markWidgetStyles)[0]!)).toBe(true);
    expect(Object.values(markWidgetStyles)[0]!.WebkitTextFillColor).toBe("currentcolor");
    // A text fill of `--fg-search-match` here would reach every widget in the match.
    expect(findStyles[".cm-openidea-findMatch"].WebkitTextFillColor).toBe("currentcolor");
  });
});

describe("find backgrounds", () => {
  it.each([
    ["semantic", Prec.highest],
    ["syntax", Prec.high],
    ["ordinary", Prec.default],
  ])("keeps matches inside %s backgrounds and selections inside matches", (_name, precedence) => {
    const view = new EditorView({
      parent: document.body,
      doc: "Session",
      extensions: [
        selectionMarks,
        findExtension(),
        precedence(EditorView.decorations.of(Decoration.set(Decoration.mark({ class: "token" }).range(0, 7)))),
      ],
    });
    views.push(view);
    view.dispatch({
      effects: [
        setFindOpen.of(true),
        setSearchQuery.of(
          makeQuery({ search: "Session", caseSensitive: true, wholeWord: false, regexp: false, replace: "" }),
        ),
      ],
      selection: EditorSelection.single(1, 6),
    });
    expect(view.contentDOM.querySelector(".token .cm-openidea-findMatch")?.textContent).toBe("Session");
    expect(view.contentDOM.querySelector(".cm-openidea-findMatch .cm-openidea-selected")?.textContent).toBe("essio");
  });
});

describe("find highlights on selection moves", () => {
  const matchEls = (v: EditorView) => [...v.contentDOM.querySelectorAll(".cm-openidea-findMatch")];
  const currentEls = (v: EditorView) => [...v.contentDOM.querySelectorAll(".cm-openidea-findMatch-current")];

  it("marks the selected match current, moves it, and clears it off a match without rescanning", () => {
    const v = make("foo foo foo", { search: "foo" });
    v.dispatch({ effects: setFindOpen.of(true) });
    expect(matchEls(v)).toHaveLength(3);
    expect(currentEls(v)).toHaveLength(0);

    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ selection: EditorSelection.single(0, 3) });
    expect(currentEls(v).map((el) => el.textContent)).toEqual(["foo"]);
    expect(matchEls(v)).toHaveLength(3);
    v.dispatch({ selection: EditorSelection.single(4, 7) });
    expect(matchEls(v).map((el) => el.classList.contains("cm-openidea-findMatch-current"))).toEqual([
      false,
      true,
      false,
    ]);
    v.dispatch({ selection: EditorSelection.single(1, 2) });
    expect(currentEls(v)).toHaveLength(0);
    expect(matchEls(v)).toHaveLength(3);
    expect(cursor).not.toHaveBeenCalled();
  });

  it("rescans whole-word highlights when the selection moves into other word characters", () => {
    const wordChars = EditorState.languageData.of((_state, pos) => [{ wordChars: pos < 3 ? "$" : "" }]);
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a$b", extensions: [wordChars, findExtension()] }),
    });
    views.push(v);
    v.dispatch({
      effects: [
        setSearchQuery.of(
          makeQuery({ search: "$", caseSensitive: false, wholeWord: true, regexp: false, replace: "" }),
        ),
        setFindOpen.of(true),
      ],
    });
    expect(v.contentDOM.querySelector(".cm-openidea-findMatch")).toBeNull();
    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ selection: EditorSelection.cursor(3) });
    expect(cursor).toHaveBeenCalled();
    expect(v.contentDOM.querySelector(".cm-openidea-findMatch")?.textContent).toBe("$");
  });

  it("rescans on document, scope, exclusion, query and find-open changes", () => {
    const v = make("foo foo foo", { search: "foo" });
    v.dispatch({ effects: setFindOpen.of(true) });
    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ changes: { from: 0, insert: "x" } });
    expect(cursor).toHaveBeenCalled();
    cursor.mockClear();
    v.dispatch({ effects: setFindScope.of({ from: 0, to: 4 }) });
    expect(cursor).toHaveBeenCalled();
    cursor.mockClear();
    v.dispatch({ effects: toggleFindExcluded.of({ from: 0, to: 3 }) });
    expect(cursor).toHaveBeenCalled();
    cursor.mockClear();
    const next = makeQuery({ search: "foo", caseSensitive: false, wholeWord: false, regexp: false, replace: "" });
    const nextCursor = vi.spyOn(next, "getCursor");
    v.dispatch({ effects: setSearchQuery.of(next) });
    expect(nextCursor).toHaveBeenCalled();
    nextCursor.mockClear();
    v.dispatch({ effects: setFindOpen.of(false) });
    expect(v.contentDOM.querySelector(".cm-openidea-findMatch")).toBeNull();
    expect(nextCursor).not.toHaveBeenCalled();
    v.dispatch({ effects: setFindOpen.of(true) });
    expect(nextCursor).toHaveBeenCalled();
  });
});

describe("without a usable query", () => {
  it("next, previous and replace do nothing instead of opening CodeMirror's search panel", () => {
    for (const o of [{ search: "" }, { search: "(", regexp: true }]) {
      const v = make("abc abc", { ...o, replace: "x" });
      expect([findNext(v), findPrevious(v), replaceNext(v), replaceAll(v)]).toEqual([false, false, false, false]);
      expect(searchPanelOpen(v.state)).toBe(false);
      expect(v.dom.querySelector(".cm-search")).toBeNull();
      expect(v.state.doc.toString()).toBe("abc abc");
    }
  });
});

describe("whole-file regex navigation", () => {
  it("does not invent a line end when a new search wraps at the caret", () => {
    const v = make("foobar", { search: "(?=o$)", regexp: true });
    v.dispatch({ selection: EditorSelection.cursor(3) });
    expect(countMatches(v.state).total).toBe(0);
    expect(findNext(v, { includeCurrent: true })).toBe(false);
    expect(sel(v)).toEqual([3, 3]);
  });

  it("steps over a surrogate pair before looking for another empty match", () => {
    const v = make("𠮷x", { search: "(?=.)", regexp: true });
    expect(findNext(v)).toBe(true);
    expect(sel(v)).toEqual([2, 2]);
    expect(findPrevious(v)).toBe(true);
    expect(sel(v)).toEqual([0, 0]);
  });

  it.each([
    ["^", 0, 2, 4],
    ["$", 1, 3, 5],
    ["(?=.)", 0, 2, 4],
  ] as const)("moves past the current %s match and wraps in both directions", (search, a, b, c) => {
    const v = make("a\nb\nc", { search, regexp: true });
    v.dispatch({ selection: EditorSelection.cursor(a) });
    for (const pos of [b, c, a]) {
      expect(findNext(v)).toBe(true);
      expect(sel(v)).toEqual([pos, pos]);
    }
    for (const pos of [c, b, a]) {
      expect(findPrevious(v)).toBe(true);
      expect(sel(v)).toEqual([pos, pos]);
    }
  });

  it.each([
    ["$", "a", "a;\n", 2],
    ["^$", "a\n", "a\n;\n", 4],
  ] as const)("keeps the caret in bounds when replacing %s with CRLF at EOF", (search, doc, expected, caret) => {
    const v = make(doc, { search, regexp: true, replace: ";\\r\\n" });
    expect(findNext(v, { includeCurrent: true })).toBe(true);
    expect(replaceNext(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(expected);
    expect(sel(v)).toEqual([caret, caret]);
  });

  it("stops as soon as the previous match ends at the caret", () => {
    const v = make("foo\nbar", { search: "foo|bar", regexp: true });
    v.dispatch({ selection: EditorSelection.cursor(3) });
    const query = getSearchQuery(v.state);
    const cursor = query.getCursor(v.state);
    const next = vi.spyOn(cursor, "next");
    vi.spyOn(query, "getCursor").mockReturnValueOnce(cursor);
    expect(findPrevious(v)).toBe(true);
    expect(sel(v)).toEqual([0, 3]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not treat the caret as a line end when looking backwards", () => {
    const v = make("foobar\nfoo", { search: "foo$|bar", regexp: true });
    v.dispatch({ selection: EditorSelection.range(3, 6) });
    expect(findPrevious(v)).toBe(true);
    expect(sel(v)).toEqual([7, 10]);
  });
});

describe("match counting cache", () => {
  it("reuses starts across selection moves and recomputes the current match", () => {
    const v = make("foo foo foo", { search: "foo" });
    const first = countMatches(v.state);
    expect(first).toEqual({ total: 3, current: 0, capped: false, starts: [0, 4, 8] });
    v.dispatch({ selection: EditorSelection.single(0, 3) });
    const second = countMatches(v.state);
    expect(second.starts).toBe(first.starts);
    expect(second.current).toBe(1);
    v.dispatch({ selection: EditorSelection.single(4, 7) });
    const third = countMatches(v.state);
    expect(third.starts).toBe(first.starts);
    expect(third.current).toBe(2);
    v.dispatch({ selection: EditorSelection.single(1, 2) });
    const fourth = countMatches(v.state);
    expect(fourth.starts).toBe(first.starts);
    expect(fourth.current).toBe(0);
    expect(first.current).toBe(0);
  });

  it("verifies the match end for zero-width matches", () => {
    const v = make("a\nb\nc", { search: "^", regexp: true });
    const first = countMatches(v.state);
    expect(first.starts).toEqual([0, 2, 4]);
    expect(first.current).toBe(1);
    v.dispatch({ selection: EditorSelection.cursor(2) });
    const at = countMatches(v.state);
    expect(at.starts).toBe(first.starts);
    expect(at.current).toBe(2);
    v.dispatch({ selection: EditorSelection.single(2, 3) });
    const range = countMatches(v.state);
    expect(range.starts).toBe(first.starts);
    expect(range.current).toBe(0);
    v.dispatch({ selection: EditorSelection.cursor(1) });
    const off = countMatches(v.state);
    expect(off.starts).toBe(first.starts);
    expect(off.current).toBe(0);
  });

  it("invalidates on document edits, exclusions, scope, query and budget changes", () => {
    const base = { search: "foo", caseSensitive: false, wholeWord: false, regexp: false, replace: "" };
    const v = make("foo foo foo", base);
    const first = countMatches(v.state);
    v.dispatch({ changes: { from: 0, insert: "x" } });
    const edited = countMatches(v.state);
    expect(edited.starts).not.toBe(first.starts);
    expect(edited.starts).toEqual([1, 5, 9]);
    v.dispatch({ effects: toggleFindExcluded.of({ from: 1, to: 4 }) });
    const excluded = countMatches(v.state);
    expect(excluded.starts).not.toBe(edited.starts);
    expect(excluded.starts).toEqual([5, 9]);
    v.dispatch({ effects: setFindScope.of({ from: 5, to: 12 }) });
    const scoped = countMatches(v.state);
    expect(scoped.starts).not.toBe(excluded.starts);
    expect(scoped.starts).toEqual([5, 9]);
    v.dispatch({ effects: setSearchQuery.of(makeQuery({ ...base, search: "o" })) });
    const requery = countMatches(v.state);
    expect(requery.starts).not.toBe(scoped.starts);
    expect(requery.starts).toEqual([6, 7, 10, 11]);
    const budget = countMatches(v.state, 1000);
    expect(budget.starts).not.toBe(requery.starts);
    expect(budget.starts).toEqual(requery.starts);
    expect(countMatches(v.state).starts).toBe(requery.starts);
  });

  it("invalidates when the selection moves into other word characters", () => {
    const wordChars = EditorState.languageData.of((_state, pos) => [{ wordChars: pos < 3 ? "$" : "" }]);
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a$b", extensions: [wordChars, findExtension()] }),
    });
    views.push(v);
    v.dispatch({
      effects: setSearchQuery.of(
        makeQuery({ search: "$", caseSensitive: false, wholeWord: true, regexp: false, replace: "" }),
      ),
    });
    const first = countMatches(v.state);
    expect(first.total).toBe(0);
    v.dispatch({ selection: EditorSelection.cursor(3) });
    const second = countMatches(v.state);
    expect(second.starts).not.toBe(first.starts);
    expect(second.total).toBe(1);
    expect(second.starts).toEqual([1]);
  });

  it("does not cache Search In Changes counts and sees changed ranges", () => {
    let ranges: { from: number; to: number }[] = [{ from: 0, to: 3 }];
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "foo foo",
        extensions: [findChangedRanges.of(() => ranges), findExtension()],
      }),
    });
    views.push(v);
    v.dispatch({
      effects: setSearchQuery.of(
        makeQuery({
          search: "foo",
          caseSensitive: false,
          wholeWord: false,
          regexp: false,
          replace: "",
          inChanges: true,
        }),
      ),
    });
    const first = countMatches(v.state);
    expect(first.starts).toEqual([0]);
    ranges = [{ from: 4, to: 7 }];
    const second = countMatches(v.state);
    expect(second.starts).toEqual([4]);
    expect(second.starts).not.toBe(first.starts);
  });
});

describe("find in selection", () => {
  const doc = "a1 a2\na3 a4\na5 a6\n";
  // Scope: the second line only.
  const scope = { from: 6, to: 11 };

  it("counts only matches inside the scope", () => {
    expect(countMatches(make(doc, { search: "a" }).state).total).toBe(6);
    expect(countMatches(make(doc, { search: "a" }, scope).state).total).toBe(2);
  });

  it("next / previous wrap around inside the scope", () => {
    const v = make(doc, { search: "a" }, scope);
    findNext(v);
    expect(sel(v)).toEqual([6, 7]);
    findNext(v);
    expect(sel(v)).toEqual([9, 10]);
    findNext(v);
    expect(sel(v)).toEqual([6, 7]);
    findPrevious(v);
    expect(sel(v)).toEqual([9, 10]);
  });

  it("replace all touches the scope only, with regex groups", () => {
    const v = make(doc, { search: "a(\\d)", regexp: true, replace: "b$1" }, scope);
    expect(replaceAll(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("a1 a2\nb3 b4\na5 a6\n");
    expect(v.state.field(findScope)).toEqual({ from: 6, to: 11 });
  });

  it("replace next replaces the selected match and selects the next one in scope", () => {
    const v = make(doc, { search: "a", replace: "xyz" }, scope);
    findNext(v);
    replaceNext(v);
    expect(v.state.doc.toString()).toBe("a1 a2\nxyz3 a4\na5 a6\n");
    expect(sel(v)).toEqual([11, 12]);
    replaceNext(v);
    expect(v.state.doc.toString()).toBe("a1 a2\nxyz3 xyz4\na5 a6\n");
    expect(v.state.field(findScope)).toEqual({ from: 6, to: 15 });
  });

  describe("zero-width regex matches", () => {
    const lines = "a\nb\nc\nd";
    // Lines b and c.
    const scope = { from: 2, to: 5 };

    it("replace all inserts at each one in the scope, as the whole-file replace does", () => {
      const whole = make(lines, { search: "^", regexp: true, replace: "// " });
      expect(replaceAll(whole)).toBe(true);
      expect(whole.state.doc.toString()).toBe("// a\n// b\n// c\n// d");

      const v = make(lines, { search: "^", regexp: true, replace: "// " }, scope);
      expect(countMatches(v.state).total).toBe(2);
      expect(replaceAll(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("a\n// b\n// c\nd");

      const ends = make(lines, { search: "$", regexp: true, replace: ";" }, scope);
      expect(replaceAll(ends)).toBe(true);
      expect(ends.state.doc.toString()).toBe("a\nb;\nc;\nd");
    });

    it("a scope ending at a line start keeps that line's ^ but not a $ the cut text implies", () => {
      // Lines b and c with their line breaks, as Shift+Down selects them.
      const lineScope = { from: 2, to: 6 };
      const starts = make(lines, { search: "^", regexp: true, replace: "// " }, lineScope);
      replaceAll(starts);
      expect(starts.state.doc.toString()).toBe("a\n// b\n// c\n// d");

      const ends = make(lines, { search: "$", regexp: true, replace: ";" }, lineScope);
      expect(countMatches(ends.state).total).toBe(2);
      replaceAll(ends);
      expect(ends.state.doc.toString()).toBe("a\nb;\nc;\nd");
    });

    it("matches only where the whole text matches, with its groups, in the count, the results and replace", () => {
      // `ab` alone ends where `.{2}` can't follow; in the whole text it can.
      const cut = make("abcd", { search: "(?!.{2})", regexp: true, replace: "!" }, { from: 0, to: 2 });
      expect(countMatches(cut.state).total).toBe(0);
      expect(replaceAll(cut)).toBe(false);
      expect(cut.state.doc.toString()).toBe("abcd");

      const groups = make("ab", { search: "(?=(b|$))", regexp: true, replace: "[$1]" }, { from: 0, to: 1 });
      expect(replaceAll(groups)).toBe(true);
      expect(groups.state.doc.toString()).toBe("a[b]b");

      const options = { search: "$", caseSensitive: false, wholeWord: false, regexp: true, replace: "" };
      const ends = make("a\nbc\nd", options, { from: 0, to: 3 });
      expect(countMatches(ends.state).total).toBe(1);
      expect(findResultLines(ends.state, options).map((l) => l.line)).toEqual([0]);
    });

    it("reads past the scope's end, so a lookahead over several lines or a word sees what follows", () => {
      const ahead = make(lines, { search: "(?![^]*d)", regexp: true, replace: "!" }, { from: 0, to: 3 });
      expect(countMatches(ahead.state).total).toBe(0);
      expect(replaceAll(ahead)).toBe(false);
      expect(ahead.state.doc.toString()).toBe(lines);

      // `\w+` over the whole text runs past the selected `ab`, as in IntelliJ.
      const word = make("abcd ab", { search: "\\w+", regexp: true, replace: "x" }, { from: 0, to: 2 });
      expect(countMatches(word.state).total).toBe(0);
      const inside = make("abcd ab", { search: "\\w+", regexp: true, replace: "x" }, { from: 0, to: 7 });
      expect(replaceAll(inside)).toBe(true);
      expect(inside.state.doc.toString()).toBe("x x");
    });

    it("the preview and the highlights show what replace writes", () => {
      const v = make("ab", { search: "a(?=(b|$))", regexp: true, replace: "[$1]" }, { from: 0, to: 1 });
      v.dispatch({ effects: [setFindOpen.of(true), setReplacePreview.of(false)] });
      findNext(v);
      expect(v.dom.querySelector('[aria-label="Replacement preview"]')?.textContent).toBe("[b]");
      replaceAll(v);
      expect(v.state.doc.toString()).toBe("[b]b");

      const word = make("abcd ab", { search: "\\w+", regexp: true }, { from: 0, to: 2 });
      word.dispatch({ effects: setFindOpen.of(true) });
      expect(word.contentDOM.querySelector(".cm-openidea-findMatch")).toBeNull();
    });

    it("whole words in plain text see the text past the scope, as in IntelliJ", () => {
      const options = { search: "foo", caseSensitive: false, wholeWord: true, regexp: false, replace: "x" };
      expect(countMatches(make("foobar foo", options, { from: 0, to: 3 }).state).total).toBe(0);
      const v = make("foo bar foo", options, { from: 0, to: 3 });
      expect(replaceAll(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("x bar foo");
    });

    it("replace all with preserve case inserts at each one in the scope", () => {
      const v = make(lines, { search: "^", regexp: true, replace: "// " }, scope);
      expect(replaceAll(v, true)).toBe(true);
      expect(v.state.doc.toString()).toBe("a\n// b\n// c\nd");
    });

    it("previous from a match moves off it", () => {
      const v = make(lines, { search: "$", regexp: true }, scope);
      v.dispatch({ selection: EditorSelection.cursor(5) });
      expect(findPrevious(v)).toBe(true);
      expect(sel(v)).toEqual([3, 3]);
    });

    it("replace all with preserve case inserts at each one", () => {
      const v = make(lines, { search: "^", regexp: true, replace: "// " });
      expect(replaceAll(v, true)).toBe(true);
      expect(v.state.doc.toString()).toBe("// a\n// b\n// c\n// d");
    });

    it("next and previous move between them inside the scope", () => {
      const v = make(lines, { search: "^", regexp: true }, scope);
      v.dispatch({ selection: EditorSelection.cursor(2) });
      expect(findNext(v)).toBe(true);
      expect(sel(v)).toEqual([4, 4]);
      findNext(v);
      expect(sel(v)).toEqual([2, 2]);
      expect(findPrevious(v)).toBe(true);
      expect(sel(v)).toEqual([4, 4]);
      findPrevious(v);
      expect(sel(v)).toEqual([2, 2]);
    });

    it("whole-file replace next advances past a zero-width match at a line start", () => {
      const v = make("a\nb\nc", { search: "^", regexp: true, replace: "> " });
      v.dispatch({ selection: EditorSelection.cursor(0) });
      expect(replaceNext(v)).toBe(true);
      expect(replaceNext(v)).toBe(true);
      expect(replaceNext(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("> a\n> b\n> c");
      // Wraps to the first line's `^`.
      expect(sel(v)).toEqual([0, 0]);

      const ends = make("a\nb\nc", { search: "$", regexp: true, replace: ";" });
      ends.dispatch({ selection: EditorSelection.cursor(0) });
      // The caret starts off a match, so the first click only selects one.
      for (let i = 0; i < 4; i++) expect(replaceNext(ends)).toBe(true);
      expect(ends.state.doc.toString()).toBe("a;\nb;\nc;");
    });

    it("replace next inserts at the caret's match and moves to the next one", () => {
      const v = make(lines, { search: "^", regexp: true, replace: "// " }, scope);
      v.dispatch({ selection: EditorSelection.cursor(2) });
      expect(replaceNext(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("a\n// b\nc\nd");
      expect(sel(v)).toEqual([7, 7]);
      replaceNext(v);
      expect(v.state.doc.toString()).toBe("a\n// b\n// c\nd");

      const ends = make(lines, { search: "$", regexp: true, replace: ";" }, scope);
      ends.dispatch({ selection: EditorSelection.cursor(3) });
      replaceNext(ends);
      expect(sel(ends)).toEqual([6, 6]);
      replaceNext(ends);
      expect(ends.state.doc.toString()).toBe("a\nb;\nc;\nd");

      const trailing = make("a\nb \nc\nd", { search: "\\s*$", regexp: true, replace: "!" }, { from: 2, to: 6 });
      trailing.dispatch({ selection: EditorSelection.cursor(2) });
      replaceNext(trailing);
      replaceNext(trailing);
      replaceNext(trailing);
      expect(trailing.state.doc.toString()).toBe("a\nb!\nc!\nd");
    });
  });

  it("plain-text search is literal", () => {
    const v = make("a\\nb\na\nb", { search: "a\\nb", replace: "\\t" });
    expect(countMatches(v.state).total).toBe(1);
    replaceAll(v);
    expect(v.state.doc.toString()).toBe("\\t\na\nb");
  });

  it("maps the scope through edits without growing at its edges", () => {
    const s = EditorState.create({ doc: "0123456789" });
    const ins = (at: number) => s.changes({ from: at, insert: "xx" });
    expect(mapScope({ from: 2, to: 5 }, ins(2))).toEqual({ from: 4, to: 7 });
    expect(mapScope({ from: 2, to: 5 }, ins(5))).toEqual({ from: 2, to: 5 });
    expect(mapScope({ from: 2, to: 5 }, s.changes({ from: 2, to: 5 }))).toBeNull();
  });
});

describe("replacement preview", () => {
  const previewOf = (v: EditorView) => v.dom.querySelector('[aria-label="Replacement preview"]')?.textContent;

  it("uses the scoped match, hides excluded matches, and respects the editor becoming read-only", () => {
    const line = "unposted:\n";
    const v = make(
      "posted:USD\n" + line,
      { search: "posted:([A-Z]*)", regexp: true, replace: "$1" },
      { from: 11, to: 11 + line.length },
    );
    const preview = () => v.dom.querySelector('[aria-label="Replacement preview"]')?.textContent;
    v.dispatch({ effects: [setFindOpen.of(true), setReplacePreview.of(false)] });
    findNext(v);
    expect(preview()).toBe("Empty replacement");

    const { from, to } = v.state.selection.main;
    v.dispatch({ effects: toggleFindExcluded.of({ from, to }) });
    expect(preview()).toBeUndefined();
    v.dispatch({ effects: toggleFindExcluded.of({ from, to }) });
    expect(preview()).toBe("Empty replacement");

    v.dispatch({ effects: StateEffect.appendConfig.of(EditorState.readOnly.of(true)) });
    expect(preview()).toBeUndefined();
  });

  it("keeps grouped preserve-case previews across selection moves", () => {
    const v = make("Foo Bar\nbaz qux", { search: "(\\w+) (\\w+)", regexp: true, replace: "copy:$2" });
    v.dispatch({ effects: setReplacePreview.of(true) });
    v.dispatch({ selection: EditorSelection.single(0, 7) });
    expect(previewOf(v)).toBe("Copy:Bar");
    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ selection: EditorSelection.single(8, 15) });
    expect(previewOf(v)).toBe("copy:qux");
    expect(cursor).not.toHaveBeenCalled();
  });

  it("keeps origin-sensitive regex previews when Preserve Case is off", () => {
    const v = make("aaaa", { search: "(aa)", regexp: true, replace: "X$0" });
    v.dispatch({ effects: setReplacePreview.of(false) });
    v.dispatch({ selection: EditorSelection.single(0, 2) });
    expect(previewOf(v)).toBe("Xaa");
    v.dispatch({ selection: EditorSelection.single(1, 3) });
    expect(previewOf(v)).toBe("Xaa");
  });

  it("keeps zero-width matches in the preview checkpoint", () => {
    const v = make("a\nb\nc", { search: "b|^", regexp: true, replace: "X$0" });
    v.dispatch({ effects: setReplacePreview.of(true) });
    v.dispatch({ selection: EditorSelection.single(2, 3) });
    expect(previewOf(v)).toBe("xb");
    v.dispatch({ selection: EditorSelection.single(0, 1) });
    expect(previewOf(v)).toBeUndefined();
    v.dispatch({ selection: EditorSelection.single(2, 3) });
    expect(previewOf(v)).toBe("xb");
  });

  it("invalidates the preview checkpoint on exclusions, scope changes and edits", () => {
    const options = { search: "(foo)", regexp: true, replace: "bar$1" };
    const excluded = make("Foo foo Foo", options);
    excluded.dispatch({ effects: setReplacePreview.of(true) });
    excluded.dispatch({ selection: EditorSelection.single(0, 3) });
    expect(previewOf(excluded)).toBe("BarFoo");
    excluded.dispatch({ effects: toggleFindExcluded.of({ from: 0, to: 3 }) });
    expect(previewOf(excluded)).toBeUndefined();
    excluded.dispatch({ effects: toggleFindExcluded.of({ from: 0, to: 3 }) });
    expect(previewOf(excluded)).toBe("BarFoo");

    const scoped = make("Foo foo Foo", options, { from: 4, to: 7 });
    scoped.dispatch({ effects: setReplacePreview.of(true) });
    scoped.dispatch({ selection: EditorSelection.single(4, 7) });
    expect(previewOf(scoped)).toBe("barfoo");
    const scopedQuery = getSearchQuery(scoped.state);
    const scopedCursor = vi.spyOn(scopedQuery, "getCursor");
    scoped.dispatch({ effects: setFindScope.of({ from: 0, to: 7 }) });
    expect(scopedCursor).toHaveBeenCalledTimes(1);
    expect(previewOf(scoped)).toBe("barfoo");

    const edited = make("Foo foo Foo", options);
    edited.dispatch({ effects: setReplacePreview.of(true) });
    edited.dispatch({ selection: EditorSelection.single(0, 3) });
    expect(previewOf(edited)).toBe("BarFoo");
    const editedQuery = getSearchQuery(edited.state);
    const editedCursor = vi.spyOn(editedQuery, "getCursor");
    edited.dispatch({ changes: { from: 11, insert: "!" } });
    expect(editedCursor).toHaveBeenCalledTimes(1);
    expect(previewOf(edited)).toBe("BarFoo");
  });

  it("re-checks whole-word previews when the selection moves into other word characters", () => {
    const wordChars = EditorState.languageData.of((_state, pos) => [{ wordChars: pos < 2 ? "$" : "" }]);
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: "a$b", extensions: [wordChars, findExtension()] }),
    });
    views.push(v);
    v.dispatch({
      effects: [
        setSearchQuery.of(
          makeQuery({ search: "\\$", caseSensitive: false, wholeWord: true, regexp: true, replace: "<$0>" }),
        ),
        setReplacePreview.of(true),
      ],
    });
    // The "$" match is selected backwards so the main head (where wordChars is read) is still before 2.
    v.dispatch({ selection: EditorSelection.single(2, 1) });
    expect(previewOf(v)).toBeUndefined();
    v.dispatch({ selection: EditorSelection.single(1, 2) });
    expect(previewOf(v)).toBe("<$>");
  });

  it("does not checkpoint preview scans for Search In Changes", () => {
    let ranges: { from: number; to: number }[] = [{ from: 0, to: 3 }];
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "foo foo",
        extensions: [findChangedRanges.of(() => ranges), findExtension()],
      }),
    });
    views.push(v);
    v.dispatch({
      effects: [
        setSearchQuery.of(
          makeQuery({
            search: "(foo)",
            caseSensitive: false,
            wholeWord: false,
            regexp: true,
            replace: "$1",
            inChanges: true,
          }),
        ),
        setReplacePreview.of(true),
      ],
      selection: EditorSelection.single(0, 3),
    });
    expect(previewOf(v)).toBe("foo");
    ranges = [{ from: 4, to: 7 }];
    v.dispatch({ effects: setReplacePreview.of(true) });
    expect(previewOf(v)).toBeUndefined();
  });
});

/** Same cases as `regex_templates` in `crates/ide-search/tests/replace.rs`. */
describe("regex replacement templates", () => {
  const ten = "(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)";
  const cases: Array<[text: string, search: string, replace: string, expected: string]> = [
    ["foo.old();", "(\\w+)\\.old", "$1_new", "foo_new();"],
    ["getName()", "get(\\w+)", "fetch$1Value", "fetchNameValue()"],
    ["a", "(a)", "$10", "a0"],
    ["a", "(a)", "$01", "a"],
    ["abcdefghij", ten, "$10$1$11", "jaa1"],
    ["ab", "a(b)", "<$0>", "<ab>"],
    ["foo.old", "(\\w+)\\.old", "${1}_new", "foo_new"],
    ["k1", "(?<key>\\w)(?<n_1>\\d)", "$n_1-$key=${key}${n_1}", "1-k=k1"],
    ["a", "(a)(b)?", "[$2${2}$1]", "[a]"],
    ["a", "(?<x>a)|(?<y>b)", "$x|$y", "a|"],
    ["a", "(a)", "$$1 \\$1 \\\\$1", "$1 $1 \\a"],
    ["a", "(a)", "\\n\\t\\w\\", "\n\t\\w\\"],
    ["a", "(a)", "US$ $", "US$ $"],
    ["a", "(a)", "${ ${} ${x.y} ${1", "${ ${} ${x.y} ${1"],
    // Case changes; Unicode letters may change the length.
    ["foo_bar", "_(\\w)", "\\u$1", "fooBar"],
    ["FooBar", "^(\\w+)", "\\l$1", "fooBar"],
    ["max size", "(\\w+) (\\w+)", "\\U$1_$2\\E = $1", "MAX_SIZE = max"],
    ["MAX SIZE", "(\\w+) (\\w+)", "\\L$1\\U-$2", "max-SIZE"],
    ["nAME", "(\\w+)", "\\u\\L$1", "Name"],
    ["nAME", "(\\w+)", "\\L\\u$1", "Name"],
    ["nAME", "(\\w+)", "\\U\\l$1", "nAME"],
    ["ab", "(a)(x)?(b)", "\\u$2$3$1", "Ba"],
    ["a", "(a)", "\\ubc \\Ubc\\E \\u\\E$1\\u", "Bc BC a"],
    ["a", "(a)", "\\l\\u$1 \\U\\n$1", "A \nA"],
    ["a", "(a)", "\\\\u$1 \\\\U$1", "\\ua \\Ua"],
    ["straße éa ǆ", "(\\S+) (\\S+) (\\S+)", "\\U$1\\E \\u$2 \\u$3", "STRASSE Éa Ǆ"],
    ["𐐨𐐨", "(.+)", "\\u$1", "𐐀𐐨"],
  ];

  it.each(cases)("%s s/%s/%s/", (text, search, replace, expected) => {
    const options = { search, regexp: true, replace };
    const replaced = (run: (v: EditorView) => void, scope?: { from: number; to: number }) => {
      const v = make(text, options, scope);
      run(v);
      return v.state.doc.toString();
    };
    const next = (v: EditorView) => {
      findNext(v);
      replaceNext(v);
    };
    const scope = { from: 0, to: text.length };
    expect([replaced(replaceAll), replaced(replaceAll, scope), replaced(next), replaced(next, scope)]).toEqual(
      Array.from({ length: 4 }, () => expected),
    );
  });

  it.each(["$2", "$0$1$9x", "${2}", "${99999999999999999999}", "$name", "$key_new", "${key_new}", "${1_new}", "<$&>"])(
    "%s changes nothing",
    (replace) => {
      for (const scope of [undefined, { from: 0, to: 3 }]) {
        const v = make("a a", { search: "(?<key>a)", regexp: true, replace }, scope);
        v.dispatch({ effects: [setFindOpen.of(true), setReplacePreview.of(false)] });
        findNext(v);
        expect([replaceNext(v), replaceAll(v), replaceNext(v, true), replaceAll(v, true)]).toEqual(
          Array.from({ length: 4 }, () => false),
        );
        expect(v.state.doc.toString()).toBe("a a");
        expect(v.dom.querySelector('[aria-label="Replacement preview"]')).toBeNull();
      }
    },
  );

  it("switching Regex off takes the template as text", () => {
    const v = make("a", { search: "a", regexp: true, replace: "\\n" });
    setQuery(v, { search: "a", caseSensitive: false, wholeWord: false, regexp: false, replace: "\\n" });
    replaceAll(v);
    expect(v.state.doc.toString()).toBe("\\n");
  });

  it("keeps the case of the expanded text", () => {
    const v = make("GETNAME", { search: "get(name)", regexp: true, replace: "fetch$1Value" });
    replaceAll(v, true);
    expect(v.state.doc.toString()).toBe("FETCHNAMEVALUE");
  });

  it("writes a replacement in capitals in the case of each match with Preserve Case on", () => {
    const v = make("link Link LINK getLink", { search: "link", replace: "URL" });
    replaceAll(v, true);
    expect(v.state.doc.toString()).toBe("url Url URL getUrl");
  });

  it("changes the case as the template says with Preserve Case on", () => {
    const v = make("foo_bar", { search: "_(\\w)", regexp: true, replace: "\\u$1" });
    replaceAll(v, true);
    expect(v.state.doc.toString()).toBe("fooBar");
  });
});

describe("plain-text queries", () => {
  it("match regex syntax and line breaks literally, case-insensitively", () => {
    const v = make("a.b(c)[d]$ x A.B(C)[D]$ axb\nend\n1 + 1 = 2", { search: "a.b(c)[d]$" });
    expect(countMatches(v.state).total).toBe(2);
    expect(countMatches(make("one\ntwo\none two", { search: "one\ntwo" }).state).total).toBe(1);
    expect(countMatches(make("1+1 11", { search: "1+1" }).state).total).toBe(1);
    expect(countMatches(make("a/b a\\b", { search: "a\\b" }).state).total).toBe(1);
  });

  it("replace with `$` and backslashes as written", () => {
    const v = make("cost: x; cost: y", { search: "cost", replace: "$& $1 $$ \\n" });
    replaceAll(v);
    expect(v.state.doc.toString()).toBe("$& $1 $$ \\n: x; $& $1 $$ \\n: y");
    const w = make("cost", { search: "cost", replace: "$" });
    replaceNext(w, true);
    replaceNext(w, true);
    expect(w.state.doc.toString()).toBe("$");
  });

  it("previous wraps from the start to the last match, skipping the selected one", () => {
    const v = make("ab ab ab", { search: "ab" });
    v.dispatch({ selection: { anchor: 0, head: 2 } });
    findPrevious(v);
    expect(sel(v)).toEqual([6, 8]);
    findPrevious(v);
    expect(sel(v)).toEqual([3, 5]);
    const only = make("x ab", { search: "ab" });
    only.dispatch({ selection: { anchor: 2, head: 4 } });
    expect(findPrevious(only)).toBe(false);
    expect(sel(only)).toEqual([2, 4]);
    expect(findPrevious(make("x", { search: "ab" }))).toBe(false);
  });
});

describe("search context, exclude and preserve case", () => {
  const lang = StreamLanguage.define<null>({
    token(stream) {
      if (stream.match("//")) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.match(/^"[^"]*"/)) return "string";
      stream.next();
      return null;
    },
  });
  const code = 'foo("foo") // foo\nfoo';
  const base = { search: "", caseSensitive: false, wholeWord: false, regexp: false, replace: "" };
  function makeCode(o: Partial<FindOptions>) {
    const view = new EditorView({
      state: EditorState.create({ doc: code, extensions: [lang, findExtension()] }),
      parent: document.body,
    });
    views.push(view);
    view.dispatch({ effects: setSearchQuery.of(makeQuery({ ...base, search: "foo", ...o })) });
    return view;
  }
  const starts = (v: EditorView) => countMatches(v.state).starts;

  it.each(["inComments", "inStringLiterals", "exceptComments", "exceptCommentsAndStringLiterals"] as const)(
    "exports the same %s syntax filter as the bar",
    (context) => {
      const v = makeCode({ context });
      const lines = findResultLines(v.state, { ...base, search: "foo", context });
      expect(lines.flatMap((m) => m.ranges.map(([from]) => v.state.doc.line(m.line + 1).from + from))).toEqual(
        starts(v),
      );
    },
  );

  it("filters matches by comment / string literal", () => {
    expect(starts(makeCode({}))).toEqual([0, 5, 14, 18]);
    expect(starts(makeCode({ context: "inComments" }))).toEqual([14]);
    expect(starts(makeCode({ context: "inStringLiterals" }))).toEqual([5]);
    expect(starts(makeCode({ context: "exceptComments" }))).toEqual([0, 5, 18]);
    expect(starts(makeCode({ context: "exceptCommentsAndStringLiterals" }))).toEqual([0, 18]);
    expect(literalKindAt(makeCode({}).state, 14)).toBe("comment");
  });

  it("counts escape sequences as part of their string literal", async () => {
    const view = (doc: string, ext: Extension, o: Partial<FindOptions>) => {
      const v = new EditorView({
        state: EditorState.create({ doc, extensions: [ext, findExtension()] }),
        parent: document.body,
      });
      views.push(v);
      v.dispatch({ effects: setSearchQuery.of(makeQuery({ ...base, ...o })) });
      return countMatches(v.state).starts;
    };
    const js = 'let n = "\\n\\t" + `${n}\\n`; // n';
    expect(view(js, javascript(), { search: "n", context: "exceptCommentsAndStringLiterals" })).toEqual([4, 20]);
    expect(view(js, javascript(), { search: "n", context: "inStringLiterals" })).toEqual([10, 23]);
    expect(view(js, javascript(), { search: "\\t", context: "inStringLiterals" })).toEqual([11]);
    // Between two interpolations.
    expect(view("`${a}\\n${b}`", javascript(), { search: "n", context: "inStringLiterals" })).toEqual([6]);
    // After an interpolation holding a string or a comment.
    expect(view('`${f("a")}\\n`', javascript(), { search: "n", context: "inStringLiterals" })).toEqual([11]);
    expect(view("`${/*c*/a}\\n`", javascript(), { search: "n", context: "inStringLiterals" })).toEqual([11]);
    // Rust's escapes have no highlight tag.
    const rust = (await cmLanguages.find((l) => l.name === "Rust")!.load()) as Extension;
    expect(view('let n = "\\n\\t";', rust, { search: "n", context: "exceptCommentsAndStringLiterals" })).toEqual([4]);
    // An escape outside a string (Markdown's `\*`) stays plain text.
    expect(literalKindAt(EditorState.create({ doc: "a \\* b", extensions: [markdown()] }), 3)).toBeNull();
  });

  it("excluded matches are skipped by next and replace all, until the query changes", () => {
    const v = makeCode({ replace: "bar" });
    findNext(v);
    expect(sel(v)).toEqual([0, 3]);
    excludeCurrent(v);
    expect(sel(v)).toEqual([5, 8]);
    expect(isExcluded(v.state, 0, 3)).toBe(true);
    expect(countMatches(v.state).total).toBe(3);
    replaceAll(v, false);
    expect(v.state.doc.toString()).toBe('foo("bar") // bar\nbar');
    v.dispatch({ effects: setSearchQuery.of(makeQuery({ ...base, search: "o" })) });
    expect(v.state.field(findExcluded)).toEqual([]);
  });

  it("excluding an excluded match includes it again", () => {
    const v = makeCode({});
    v.dispatch({ effects: toggleFindExcluded.of({ from: 0, to: 3 }), selection: { anchor: 0, head: 3 } });
    excludeCurrent(v);
    expect(isExcluded(v.state, 0, 3)).toBe(false);
  });

  it("preserve case keeps each occurrence's case", () => {
    const v = make("foo Foo FOO", { search: "foo", replace: "bar" });
    replaceAll(v, true);
    expect(v.state.doc.toString()).toBe("bar Bar BAR");
    const w = make("Foo foo", { search: "foo", replace: "bar" });
    findNext(w);
    replaceNext(w, true);
    expect(w.state.doc.toString()).toBe("Bar foo");
    expect(sel(w)).toEqual([4, 7]);
  });

  it("does not cache context-filtered counts or previews", () => {
    const counts = makeCode({ context: "inComments" });
    const a = countMatches(counts.state);
    const b = countMatches(counts.state);
    expect(a.starts).toEqual([14]);
    expect(b.starts).toEqual([14]);
    expect(b.starts).not.toBe(a.starts);

    const v = makeCode({ regexp: true, search: "(foo)", context: "inComments", replace: "$1" });
    const preview = () => v.dom.querySelector('[aria-label="Replacement preview"]')?.textContent;
    v.dispatch({ effects: setReplacePreview.of(true) });
    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ selection: EditorSelection.single(14, 17) });
    expect(preview()).toBe("foo");
    expect(cursor).toHaveBeenCalledTimes(1);
    v.dispatch({ selection: EditorSelection.single(18, 21) });
    expect(preview()).toBeUndefined();
    expect(cursor).toHaveBeenCalledTimes(2);
  });

  it("rescans context-filtered highlights on selection moves", () => {
    const v = makeCode({ context: "inComments" });
    v.dispatch({ effects: setFindOpen.of(true) });
    const query = getSearchQuery(v.state);
    const cursor = vi.spyOn(query, "getCursor");
    v.dispatch({ selection: EditorSelection.single(14, 17) });
    expect(cursor).toHaveBeenCalled();
  });
});

describe("in-file Find result lines", () => {
  it.each([
    [
      { search: "foo" },
      [
        [
          0,
          [
            [3, 6],
            [7, 10],
            [11, 14],
          ],
        ],
        [1, [[0, 3]]],
      ],
    ],
    [
      { search: "foo", caseSensitive: true },
      [
        [
          0,
          [
            [3, 6],
            [11, 14],
          ],
        ],
        [1, [[0, 3]]],
      ],
    ],
    [
      { search: "foo", wholeWord: true },
      [
        [
          0,
          [
            [3, 6],
            [7, 10],
          ],
        ],
        [1, [[0, 3]]],
      ],
    ],
    [
      { search: "f.o", regexp: true, caseSensitive: true },
      [
        [
          0,
          [
            [3, 6],
            [11, 14],
          ],
        ],
        [1, [[0, 3]]],
      ],
    ],
    [{ search: "missing" }, []],
    [{ search: "" }, []],
    [{ search: "[", regexp: true }, []],
  ] as const)("preserves matching options %j and UTF-16 columns", (options, expected) => {
    const v = make("😀 foo FOO foobar\nfoo", options);
    expect(findResultLines(v.state, { ...useOptions, ...options }).map((m) => [m.line, m.ranges])).toEqual(expected);
  });

  const useOptions: FindOptions = { search: "foo", regexp: false, caseSensitive: false, wholeWord: false, replace: "" };

  it("searches edited text in the selection scope, grouping ranges on the same line", () => {
    const v = make("foo\nfoo foo\nfoo", useOptions, { from: 4, to: 11 });
    v.dispatch({ changes: { from: 4, to: 7, insert: "FOO" } });
    expect(findResultLines(v.state, useOptions)).toEqual([
      {
        line: 1,
        text: "FOO foo",
        textOffset: 0,
        ranges: [
          [0, 3],
          [4, 7],
        ],
      },
    ]);
  });

  it("splits multiline matches into highlighted result lines", () => {
    const v = make("before foo\nbar after", { search: "foo\nbar" });
    expect(findResultLines(v.state, { ...useOptions, search: "foo\nbar" })).toEqual([
      { line: 0, text: "before foo", textOffset: 0, ranges: [[7, 10]] },
      { line: 1, text: "bar after", textOffset: 0, ranges: [[0, 3]] },
    ]);
  });

  it("retains excluded occurrences", () => {
    const v = make("foo foo foo", useOptions);
    v.dispatch({ effects: toggleFindExcluded.of({ from: 4, to: 7 }) });
    expect(findResultLines(v.state, useOptions)[0]?.ranges).toEqual([
      [0, 3],
      [8, 11],
    ]);
  });

  it("exports every match beyond the bar counter limit", () => {
    const v = make("foo\n".repeat(10_005), useOptions);
    expect(findResultLines(v.state, useOptions)).toHaveLength(10_005);
  });
});
