import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import type { Highlight, IdeError, Locals, Range } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: IdeError };
type R<T> = Promise<Result<T>>;
const ok = <T>(data: T): R<T> => Promise.resolve({ status: "ok" as const, data });
const unavailable = (): R<Highlight[]> =>
  Promise.resolve({ status: "error" as const, error: { kind: "unavailable", message: "no server" } as IdeError });

const cmd = {
  lspHover: vi.fn((): R<unknown> => ok(null)),
  lspDocumentLinks: vi.fn((): R<unknown> => ok([])),
  cancelRequest: vi.fn((): R<unknown> => ok(null)),
  lspDocumentHighlights: vi.fn((): R<Highlight[]> => ok([])),
  syntaxSupport: vi.fn((): R<{ tree: boolean; locals: boolean }> => ok({ tree: true, locals: true })),
  syntaxLocals: vi.fn((): R<Locals> => ok({ status: "noIdentifier" })),
};

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});

const { findAgain } = vi.hoisted(() => ({ findAgain: vi.fn() }));
vi.mock("@/editor/core/view/FindBar", async (orig) => ({
  ...(await orig<typeof import("@/editor/core/view/FindBar")>()),
  findAgain,
}));

const { executeAction, getAction } = await import("@/platform/actions");
const { useContextKeys } = await import("@/platform/context");
const { useEditorRegistry } = await import("@/editor/api");
const { installKeyboardDispatcher, useKeymap } = await import("@/platform/keymap");
const { setFindOpen } = await import("@/editor/core/cm/find");
const { lspDoc } = await import("./lsp");
const { registerLspActions } = await import("./actions");
const { registerEditorActions } = await import("@/editor/core/actions");
const { clearBackoffs } = await import("./availability");
const {
  findUsageOccurrences,
  findUsagesInFile,
  navigationExtension,
  stepUsagesInFile,
  useUsagesStatus,
  usagesInFileStatusText,
  usagesInFileTerm,
} = await import("./navigation");

const DOC: EditorDocContext = {
  doc: 7,
  path: "/p/A.ts",
  language: "typescript",
  uiMode: "TypeScript",
  readOnly: false,
};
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
beforeEach(() => {
  clearBackoffs();
  cmd.lspDocumentHighlights.mockReset().mockImplementation(() => ok([]));
  cmd.syntaxSupport.mockReset().mockImplementation(() => ok({ tree: true, locals: true }));
  cmd.syntaxLocals.mockReset().mockImplementation(() => ok({ status: "noIdentifier" }));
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
const r = (line: number, col: number, endCol: number): Range => ({ start: { line, col }, end: { line, col: endCol } });
const at = (doc: string, line: number, col: number) => {
  const lines = doc.split("\n");
  let offset = 0;
  for (let i = 0; i < line; i++) offset += lines[i]!.length + 1;
  return offset + col;
};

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

function editorIn(ctx: EditorDocContext, doc: string, selection: EditorSelection = cursor(0)): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection,
      extensions: [lspDoc.of(ctx), navigationExtension()],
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

type LocalSymbol = Extract<Locals, { status: "local" }>["symbol"];

function local(definition: Range, references: Range[], over: Partial<LocalSymbol> = {}): Locals {
  return {
    status: "local",
    symbol: {
      name: "name",
      kind: "var",
      definition,
      scope: { start: { line: 0, col: 0 }, end: { line: 100, col: 0 } },
      references,
      certain: true,
      conflicts: [],
      ...over,
    },
  };
}

const occurrenceTexts = (v: EditorView) =>
  [...v.contentDOM.querySelectorAll(".cm-lsp-occurrence")].map((e) => e.textContent);
const selected = (v: EditorView) => [v.state.selection.main.from, v.state.selection.main.to];
const hintText = () => document.querySelector(".cm-lsp-hint")?.textContent ?? null;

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

// 0: function local() {
// 1:   const name = 1;            <- definition, write
// 2:   return name;               <- reference in the same scope, read
// 3: }
// 4: function other() {
// 5:   const name = "name";       <- another scope and a string
// 6:   // name                    <- comment
// 7:   return name;               <- another scope
// 8: }
const SEMANTIC_DOC = [
  "function local() {",
  "  const name = 1;",
  "  return name;",
  "}",
  "function other() {",
  '  const name = "name";',
  "  // name",
  "  return name;",
  "}",
].join("\n");
const NAME_DEF = r(1, 8, 12);
const NAME_REF = r(2, 9, 13);
const NAME_DEF_RANGE: [number, number] = [at(SEMANTIC_DOC, 1, 8), at(SEMANTIC_DOC, 1, 12)];

const THREE_FOO = "foo foo foo";
const fooAt = (from: number, kind: Highlight["kind"]): Highlight => ({ range: r(0, from, from + 3), kind });
const threeFoo = (): Highlight[] => [fooAt(8, "read"), fooAt(0, "write"), fooAt(4, "read")];

describe("Find Usages in File semantic occurrences (language server)", () => {
  it("highlights only the symbol's occurrences, excluding other scopes, strings and comments", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: NAME_DEF, kind: "write" },
        { range: NAME_REF, kind: "read" },
      ]),
    );
    const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 2, 10)));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["name", "name"]);
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence-write")).toHaveLength(1);
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence-read")).toHaveLength(1);
    expect(selected(v)).toEqual(NAME_DEF_RANGE);
    expect(useUsagesStatus.getState().text).toBe("2 usages in file");
    expect(useUsagesStatus.getState().owner).toBe(v);
    expect(cmd.lspDocumentHighlights).toHaveBeenCalledWith(7, { line: 2, col: 10 });
    expect(cmd.syntaxLocals).not.toHaveBeenCalled();
  });

  it("selects the first occurrence in file order even when the server lists them unsorted", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: NAME_REF, kind: "read" },
        { range: NAME_DEF, kind: "write" },
      ]),
    );
    const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 7, 10)));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(selected(v)).toEqual(NAME_DEF_RANGE);
    expect(occurrenceTexts(v)).toEqual(["name", "name"]);
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence-write")).toHaveLength(1);
    expect(useUsagesStatus.getState().text).toBe("2 usages in file");
  });

  it("asks at the selection start when an identifier is selected", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: NAME_DEF, kind: "write" },
        { range: NAME_REF, kind: "read" },
      ]),
    );
    const from = at(SEMANTIC_DOC, 2, 9);
    const to = at(SEMANTIC_DOC, 2, 13);
    const v = editor(SEMANTIC_DOC, EditorSelection.single(from, to));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(cmd.lspDocumentHighlights).toHaveBeenCalledWith(7, { line: 2, col: 9 });
    expect(selected(v)).toEqual(NAME_DEF_RANGE);
    expect(occurrenceTexts(v)).toEqual(["name", "name"]);
  });

  it("clears highlights, status and cycling on Escape", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: NAME_DEF, kind: "write" },
        { range: NAME_REF, kind: "read" },
      ]),
    );
    const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 1, 10)));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["name", "name"]);
    v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });

  it("clears highlights, status and cycling when the selection collapses", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: r(0, 0, 3), kind: "write" },
        { range: r(0, 4, 7), kind: "read" },
      ]),
    );
    const v = editor(THREE_FOO, cursor(0));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(selected(v)).toEqual([0, 3]);
    v.dispatch({ selection: cursor(0) });
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });

  it.each(["query", "find bar"] as const)("clears highlights, status and cycling on a new search (%s)", async (how) => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: r(0, 0, 3), kind: "write" },
        { range: r(0, 4, 7), kind: "read" },
      ]),
    );
    const v = editor(THREE_FOO, cursor(0));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toHaveLength(2);
    v.dispatch({
      effects: how === "query" ? setSearchQuery.of(new SearchQuery({ search: "bar" })) : setFindOpen.of(true),
    });
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    expect(stepUsagesInFile(v, 1)).toBe(false);
  });

  const pendingChanges: [string, (v: EditorView) => void][] = [
    ["the selection moves", (v) => v.dispatch({ selection: cursor(8) })],
    ["the document is edited", (v) => v.dispatch({ changes: { from: 0, insert: "x" } })],
    ["the editor is detached", (v) => v.dom.remove()],
  ];

  it.each(pendingChanges)("aborts without dispatching when %s while the server is asked", async (_label, change) => {
    let answer: (value: Result<Highlight[]>) => void = () => {};
    cmd.lspDocumentHighlights.mockImplementation(
      () =>
        new Promise<Result<Highlight[]>>((resolve) => {
          answer = resolve;
        }),
    );
    const v = editor(THREE_FOO, cursor(0));
    const pending = findUsagesInFile(v);
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    change(v);
    const after = selected(v);
    answer({
      status: "ok",
      data: [
        { range: r(0, 0, 3), kind: "write" },
        { range: r(0, 8, 11), kind: "read" },
      ],
    });
    expect(await pending).toBe(false);
    expect(occurrenceTexts(v)).toEqual([]);
    expect(selected(v)).toEqual(after);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
  });
});

describe("Find Usages in File action and Find Next / Previous Occurrence", () => {
  it("dispatching the action highlights, then Find Next / Previous cycle without a normal search", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok(threeFoo()));
    const v = editor(THREE_FOO, cursor(0));
    activate(v);
    expect(getAction("find.usagesInFile")?.title).toBe("Find Usages in File");
    expect(await executeAction("find.usagesInFile")).toBe(true);
    await vi.waitFor(() => expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]));
    expect(selected(v)).toEqual([0, 3]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");

    await executeAction("find.next");
    expect(selected(v)).toEqual([4, 7]);
    await executeAction("find.next");
    expect(selected(v)).toEqual([8, 11]);
    await executeAction("find.next");
    expect(selected(v)).toEqual([0, 3]);
    await executeAction("find.previous");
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
    cmd.lspDocumentHighlights.mockImplementation(() => ok(threeFoo()));
    const v = editor(THREE_FOO, cursor(0));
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

describe("Find Usages in File syntax fallback and text search", () => {
  it("highlights a certain local from the syntax tree when the server is not ready", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => unavailable());
    cmd.syntaxLocals.mockReturnValueOnce(ok(local(NAME_DEF, [NAME_REF])));
    const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 2, 10)));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["name", "name"]);
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2);
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence-write")).toHaveLength(1);
    expect(selected(v)).toEqual(NAME_DEF_RANGE);
    expect(useUsagesStatus.getState().text).toBe("2 usages in file");
    expect(cmd.syntaxLocals).toHaveBeenCalledWith(7, { line: 2, col: 10 }, null);
    await vi.waitFor(() => expect(hintText()).toBe("Based on syntax (language server not ready)"));
  });

  it("searches a non-word selection literally without asking the language server", async () => {
    const doc = "x a+b a+bx";
    const v = editor(doc, EditorSelection.single(2, 5));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(cmd.lspDocumentHighlights).not.toHaveBeenCalled();
    expect(cmd.syntaxLocals).not.toHaveBeenCalled();
    expect(occurrenceTexts(v)).toEqual(["a+b", "a+b"]);
    expect(selected(v)).toEqual([2, 5]);
    expect(useUsagesStatus.getState().text).toBe("2 usages in file");
  });

  it("falls back to text for a word selection when the server finds no symbol there", async () => {
    const v = editor("foobar foo", EditorSelection.single(0, 3));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(cmd.lspDocumentHighlights).toHaveBeenCalledWith(7, { line: 0, col: 0 });
    expect(cmd.syntaxLocals).not.toHaveBeenCalled();
    expect(occurrenceTexts(v)).toEqual(["foo"]);
    expect(selected(v)).toEqual([7, 10]);
    expect(useUsagesStatus.getState().text).toBe("1 usage in file");
  });

  it("uses the literal text search in a file without language support", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => unavailable());
    cmd.syntaxSupport.mockImplementation(() => ok({ tree: false, locals: false }));
    const v = editorIn(
      { ...DOC, path: "/p/notes.txt", language: "plaintext", uiMode: "Plain Text" },
      "const foo = foo + foobar;\nfoo();",
      cursor(7),
    );
    expect(await findUsagesInFile(v)).toBe(true);
    expect(cmd.syntaxSupport).toHaveBeenCalledWith("plaintext");
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(selected(v)).toEqual([6, 9]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");
  });

  it("highlights whole words and selects the occurrence at the caret in the text fallback", async () => {
    const v = editor("const foo = foo + foobar;\nfoo();", cursor(7));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(selected(v)).toEqual([6, 9]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");
  });

  const unresolvedLocals: [string, () => R<Locals>][] = [
    [
      "a non-local identifier",
      () => ok<Locals>({ status: "notLocal", name: "name", range: NAME_REF, reason: "topLevel" }),
    ],
    [
      "an ambiguous local",
      () => ok<Locals>(local(NAME_DEF, [NAME_REF], { certain: false, conflicts: [NAME_DEF] })),
    ],
  ];

  it.each(unresolvedLocals)(
    "does not text-search when syntax sees %s and no server answers",
    async (_label, locals) => {
      cmd.lspDocumentHighlights.mockImplementation(() => unavailable());
      cmd.syntaxLocals.mockImplementation(locals);
      const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 2, 10)));
      expect(await findUsagesInFile(v)).toBe(false);
      expect(occurrenceTexts(v)).toEqual([]);
      expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
      await vi.waitFor(() => expect(hintText()).toBe("No language server available"));
    },
  );

  it("clears earlier highlights when syntax cannot resolve the symbol and no server answers", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok<Highlight[]>([
        { range: r(0, 0, 3), kind: "write" },
        { range: r(0, 4, 7), kind: "read" },
      ]),
    );
    const v = editor(THREE_FOO, cursor(0));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(occurrenceTexts(v)).toHaveLength(2);
    cmd.lspDocumentHighlights.mockImplementation(() => unavailable());
    cmd.syntaxLocals.mockReturnValueOnce(
      ok<Locals>({ status: "notLocal", name: "foo", range: r(0, 0, 3), reason: "topLevel" }),
    );
    expect(await findUsagesInFile(v)).toBe(false);
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState()).toMatchObject({ text: null, owner: null });
    await vi.waitFor(() => expect(hintText()).toBe("No language server available"));
  });

  it("reports a server error and does not fall back to text when syntax finds no local", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      Promise.resolve({
        status: "error" as const,
        error: { kind: "internal", message: "server broke" } as IdeError,
      }),
    );
    cmd.syntaxLocals.mockReturnValueOnce(
      ok<Locals>({ status: "notLocal", name: "name", range: NAME_REF, reason: "topLevel" }),
    );
    const v = editor(SEMANTIC_DOC, cursor(at(SEMANTIC_DOC, 2, 10)));
    expect(await findUsagesInFile(v)).toBe(false);
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState().text).toBeNull();
    await vi.waitFor(() => expect(hintText()).toBe("server broke"));
  });

  it("shows the hint and returns false when there is no word at the caret", async () => {
    const v = editor("const x = 1;", cursor(8));
    expect(await findUsagesInFile(v)).toBe(false);
    expect(cmd.lspDocumentHighlights).not.toHaveBeenCalled();
    expect(occurrenceTexts(v)).toEqual([]);
    expect(useUsagesStatus.getState().text).toBeNull();
    await vi.waitFor(() => expect(hintText()).toBe("No usages found in file"));
  });

  it("cycles semantic occurrences forward and backward, wrapping and staying highlighted", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok(threeFoo()));
    const v = editor(THREE_FOO, cursor(0));
    expect(await findUsagesInFile(v)).toBe(true);
    expect(selected(v)).toEqual([0, 3]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([4, 7]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([8, 11]);
    expect(stepUsagesInFile(v, 1)).toBe(true);
    expect(selected(v)).toEqual([0, 3]);
    expect(stepUsagesInFile(v, -1)).toBe(true);
    expect(selected(v)).toEqual([8, 11]);
    expect(stepUsagesInFile(v, -1)).toBe(true);
    expect(selected(v)).toEqual([4, 7]);
    expect(occurrenceTexts(v)).toEqual(["foo", "foo", "foo"]);
    expect(useUsagesStatus.getState().text).toBe("3 usages in file");
  });
});
