import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { executeAction, getAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useEditorRegistry } from "@/editor/api";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { setFindOpen } from "@/editor/core/cm/find";

const { findAgain } = vi.hoisted(() => ({ findAgain: vi.fn() }));
vi.mock("@/editor/core/view/FindBar", async (orig) => ({
  ...(await orig<typeof import("@/editor/core/view/FindBar")>()),
  findAgain,
}));

const { lspDoc } = await import("./lsp");
const { registerLspActions } = await import("./actions");
const { registerEditorActions } = await import("@/editor/core/actions");
const {
  findUsageOccurrences,
  findUsagesInFile,
  navigationExtension,
  stepUsagesInFile,
  useUsagesStatus,
  usagesInFileStatusText,
  usagesInFileTerm,
} = await import("./navigation");

const DOC = { doc: 7, path: "/p/A.ts", language: "typescript", uiMode: "TypeScript", readOnly: false };
const initialKeymap = useKeymap.getState();
const views: EditorView[] = [];
let disposeLsp: () => void;
let disposeCore: () => void;

beforeAll(() => {
  disposeLsp = registerLspActions();
  disposeCore = registerEditorActions();
});
afterAll(() => {
  disposeCore();
  disposeLsp();
});
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  useEditorRegistry.setState({ active: null });
  useContextKeys.setState({}, true);
  useUsagesStatus.setState({ text: null, owner: null }, true);
  useKeymap.setState(initialKeymap, true);
  vi.clearAllMocks();
});

const cursor = (pos: number) => EditorSelection.single(pos);

function editor(doc: string, selection: EditorSelection = cursor(0), extensions: Extension[] = []): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [lspDoc.of(DOC), navigationExtension(), ...extensions],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function activate(view: EditorView) {
  useEditorRegistry.setState({ active: { view, ctx: DOC } });
  useContextKeys.setState({ textEditorActive: true, editorFocus: true, editorTextFocus: true }, true);
}

const occurrenceTexts = (v: EditorView) =>
  [...v.contentDOM.querySelectorAll(".cm-lsp-occurrence")].map((e) => e.textContent);
const selected = (v: EditorView) => [v.state.selection.main.from, v.state.selection.main.to];

describe("usagesInFileTerm", () => {
  it("uses the primary selection, otherwise the identifier at the caret", () => {
    const selectedText = (doc: string, selection: EditorSelection) =>
      usagesInFileTerm(EditorState.create({ doc, selection }));
    expect(selectedText("const foo = bar;", EditorSelection.single(6, 9))).toBe("foo");
    expect(selectedText("x a+b y", EditorSelection.single(2, 5))).toBe("a+b");
    expect(selectedText("const foo = bar;", EditorSelection.single(6, 8))).toBe("fo");
    expect(selectedText("const value = 1;", cursor(8))).toBe("value");
    expect(selectedText("const value = 1;", cursor(6))).toBe("value");
    expect(selectedText("const value = 1;", cursor(11))).toBe("value");
    expect(selectedText("let café = 1", cursor(7))).toBe("café");
    expect(selectedText("let 𐐀x = 1", cursor(7))).toBe("𐐀x");
    expect(selectedText("const value = 1;", cursor(12))).toBeNull();
    expect(selectedText("", cursor(0))).toBeNull();
  });
});

describe("findUsageOccurrences", () => {
  it("matches whole words only when the term is a word", () => {
    const text = "foo foo_bar foobar foo";
    expect(findUsageOccurrences(text, "foo")).toEqual([
      { from: 0, to: 3 },
      { from: 19, to: 22 },
    ]);
  });

  it("matches other selections as literal, case-sensitive substrings", () => {
    const text = "x a+b a+bx a+b";
    expect(findUsageOccurrences(text, "a+b")).toEqual([
      { from: 2, to: 5 },
      { from: 6, to: 9 },
      { from: 11, to: 14 },
    ]);
    expect(findUsageOccurrences("foo Foo foo", "foo")).toEqual([
      { from: 0, to: 3 },
      { from: 8, to: 11 },
    ]);
    expect(findUsageOccurrences("....", "..")).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
    expect(findUsageOccurrences("café cafés café", "café")).toEqual([
      { from: 0, to: 4 },
      { from: 11, to: 15 },
    ]);
    expect(findUsageOccurrences("foo", "")).toEqual([]);
  });
});

describe("usagesInFileStatusText", () => {
  it("uses one whole text per plural form", () => {
    expect(usagesInFileStatusText(1)).toBe("1 usage in file");
    expect(usagesInFileStatusText(4)).toBe("4 usages in file");
  });
});

describe("Find Usages in File highlighting", () => {
  it("highlights whole words, selects the occurrence at the caret and shows the count", () => {
    const v = editor("const foo = foo + foobar;\nfoo();", cursor(7));
    expect(findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(selected(v)).toEqual([6, 9]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");
    expect(useUsagesStatus.getState().owner).toBe(v);
  });

  it("searches the selected text and jumps to the first whole-word occurrence at or after it", () => {
    const v = editor("foobar foo", EditorSelection.single(0, 3));
    expect(findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["foo"]);
    expect(selected(v)).toEqual([7, 10]);
    expect(useUsagesStatus.getState().text).toBe("1 usage in file");
  });

  it("keeps the selected non-word text and highlights literal substring occurrences", () => {
    const v = editor("x a+b a+bx", EditorSelection.single(2, 5));
    expect(findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["a+b", "a+b"]);
    expect(selected(v)).toEqual([2, 5]);
    expect(useUsagesStatus.getState().text).toBe("2 usages in file");
  });

  it("shows no highlights or status when there is no word at the caret", () => {
    const v = editor("const x = 1;", cursor(8));
    expect(findUsagesInFile(v)).toBe(false);
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState().text).toBeNull();
  });

  it("cycles occurrences forward and backward, wrapping and staying highlighted", () => {
    const v = editor("foo a foo b foo", cursor(0));
    expect(findUsagesInFile(v)).toBe(true);
    expect(selected(v)).toEqual([0, 3]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([6, 9]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([12, 15]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([0, 3]);
    expect(stepUsagesInFile(v, -1)).toBe(true);
    expect(selected(v)).toEqual([12, 15]);
    expect(stepUsagesInFile(v, -1)).toBe(true);
    expect(selected(v)).toEqual([6, 9]);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");
  });

  it("clears highlights, status and cycling on Escape", () => {
    const v = editor("foo foo", cursor(0));
    findUsagesInFile(v);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo"]);
    v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });

  it("clears highlights, status and cycling when the selection collapses", () => {
    const v = editor("foo foo", cursor(0));
    findUsagesInFile(v);
    v.dispatch({ selection: cursor(0) });
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });

  it.each(["query", "find bar"] as const)("clears highlights, status and cycling on a new search (%s)", (how) => {
    const v = editor("foo foo", cursor(0));
    findUsagesInFile(v);
    v.dispatch({
      effects: how === "query" ? setSearchQuery.of(new SearchQuery({ search: "bar" })) : setFindOpen.of(true),
    });
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });
});

describe("Find Usages in File action and Find Next / Previous Occurrence", () => {
  it("dispatching the action highlights, then Find Next / Previous cycle without a normal search", async () => {
    const v = editor("foo foo foo", cursor(0));
    activate(v);
    expect(getAction("find.usagesInFile")?.title).toBe("Find Usages in File");
    expect(await executeAction("find.usagesInFile")).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(selected(v)).toEqual([0, 3]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");

    await executeAction("find.next");
    expect(selected(v)).toEqual([4, 7]);
    await executeAction("find.next");
    expect(selected(v)).toEqual([8, 11]);
    await executeAction("find.previous");
    expect(selected(v)).toEqual([4, 7]);
    expect(findAgain).not.toHaveBeenCalled();

    v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    expect(occurrenceTexts(v)).toEqual([]);
    await executeAction("find.next");
    expect(findAgain).toHaveBeenCalledWith(expect.any(String), true);
    await executeAction("find.previous");
    expect(findAgain).toHaveBeenLastCalledWith(expect.any(String), false);
  });

  it("Ctrl+F7 starts it and F3 / Shift+F3 cycle its occurrences", async () => {
    const v = editor("foo foo foo", cursor(0));
    activate(v);
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    const uninstall = installKeyboardDispatcher(window);
    try {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F7",
          code: "F7",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() => expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]));
      expect(selected(v)).toEqual([0, 3]);

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F3", code: "F3", bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(selected(v)).toEqual([4, 7]));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F3", code: "F3", bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(selected(v)).toEqual([8, 11]));
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F3",
          code: "F3",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() => expect(selected(v)).toEqual([4, 7]));
      expect(findAgain).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });
});
