import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/bindings";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

const { mirroredChange } = await import("@/editor/api");
const { structure } = await import("@/editor/structure");
const { diagnosticsFor, setFileDiagnostics } = await import("./diagnostics");
const { lspDoc } = await import("./lsp");
const { spellingExtension } = await import("./spelling");
const { syntaxErrorsExtension } = await import("./syntaxErrors");
const { unresolvedReferences } = await import("./fileReferences");
const { unimplementedFunctionsExtension } = await import("./semantic/cpp/unimplemented");
const { CPP_UNIMPLEMENTED_PRODUCER, SPELLING_PRODUCER, SYNTAX_ERRORS_PRODUCER } =
  await import("@/platform/inspections");

const PATH = "/p/a";
const items: Diagnostic[] = [
  {
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
    severity: "warning",
    message: "m",
    source: null,
    code: null,
  },
];
const views: EditorView[] = [];

function open(extensions: Extension, doc = "x", anchor = 0) {
  const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor }, extensions }) });
  views.push(view);
  return view;
}

const document = (language: string, doc = 7) => lspDoc.of({ doc, path: PATH, language, uiMode: null, readOnly: false });

// The checks are debounced: with the timers never advanced, only the test publishes.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  for (const source of [SPELLING_PRODUCER, SYNTAX_ERRORS_PRODUCER, "file-references", CPP_UNIMPLEMENTED_PRODUCER])
    setFileDiagnostics(PATH, source, []);
  vi.useRealTimers();
});

describe("diagnostics of a file open in several views", () => {
  it.each([
    ["typos", "rust", SPELLING_PRODUCER, spellingExtension],
    ["syntax errors", "php", SYNTAX_ERRORS_PRODUCER, syntaxErrorsExtension],
    ["unresolved paths", "html", "file-references", unresolvedReferences],
    ["unimplemented functions", "cpp", CPP_UNIMPLEMENTED_PRODUCER, unimplementedFunctionsExtension],
  ])("keeps %s until the last view closes", (_name, language, source, extension) => {
    const first = open([document(language), extension()]);
    const second = open([document(language), extension()]);
    setFileDiagnostics(PATH, source, items);

    first.destroy();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "m" }]);
    second.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears unresolved paths once every view has switched to an unchecked language", () => {
    const language = new Compartment();
    const checkedAs = (id: string) => [document(id), unresolvedReferences()];
    const first = open(language.of(checkedAs("html")));
    const second = open(language.of(checkedAs("html")));
    setFileDiagnostics(PATH, "file-references", items);

    first.dispatch({ effects: language.reconfigure(checkedAs("rust")) });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    second.dispatch({ effects: language.reconfigure(checkedAs("rust")) });
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("still clears with the last view after a view rebuilt its plugins", () => {
    const language = new Compartment();
    const view = open(language.of([document("html"), unresolvedReferences()]));
    view.dispatch({ effects: language.reconfigure([document("html"), unresolvedReferences()]) });
    setFileDiagnostics(PATH, "file-references", items);
    view.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);

    const reopened = open([document("html"), unresolvedReferences()]);
    setFileDiagnostics(PATH, "file-references", items);
    reopened.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});

it("hides partial Python names, retains unrelated errors and restores real errors after idle", async () => {
  const { diagnosticsAt, diagnosticsExtension, installDiagnosticsEvents } = await import("./diagnostics");
  const stop = installDiagnosticsEvents();
  const parse = vi.spyOn(structure, "syntaxErrors").mockResolvedValue({ errors: [], truncated: false });
  const path = "/p/typing.py";
  const view = new EditorView({
    state: EditorState.create({
      doc: "missing\n",
      selection: { anchor: 8 },
      extensions: [
        lspDoc.of({ doc: 1, path, language: "python", uiMode: null, readOnly: false }),
        diagnosticsExtension(),
        syntaxErrorsExtension(),
      ],
    }),
    parent: globalThis.document.body,
  });
  const stable: Diagnostic = { ...items[0]!, severity: "error", code: "unresolved-reference" };
  const current: Diagnostic = { ...stable, range: { start: { line: 1, col: 0 }, end: { line: 1, col: 1 } } };
  try {
    await vi.advanceTimersByTimeAsync(1);
    setFileDiagnostics(path, "ty", [stable]);
    for (const char of "prin") {
      view.dispatch({ ...view.state.replaceSelection(char), userEvent: "input.type" });
      setFileDiagnostics(path, "ty", [stable, current]);
      // eslint-disable-next-line no-await-in-loop -- sample the rendered diagnostics between keystrokes
      await vi.advanceTimersByTimeAsync(150);
      expect(diagnosticsAt(view, 0)).toHaveLength(1);
      expect(diagnosticsAt(view, 8)).toEqual([]);
    }
    expect(parse).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(diagnosticsAt(view, 8)).toHaveLength(1);
    view.dispatch({ ...view.state.replaceSelection("t"), userEvent: "input.type" });
    await vi.advanceTimersByTimeAsync(1);
    expect(diagnosticsAt(view, 8)).toEqual([]);
    setFileDiagnostics(path, "ty", [stable]);
    await vi.advanceTimersByTimeAsync(600);
    expect(diagnosticsAt(view, 0)).toHaveLength(1);
    expect(diagnosticsAt(view, 8)).toEqual([]);
  } finally {
    view.destroy();
    setFileDiagnostics(path, "ty", []);
    parse.mockRestore();
    stop();
  }
});

it("keeps a Python header error hidden while entering its indented body", () => {
  const text = "if True:";
  const editor = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: { anchor: text.length },
      extensions: [document("python"), syntaxErrorsExtension()],
    }),
  });
  views.push(editor);
  setFileDiagnostics(PATH, SYNTAX_ERRORS_PRODUCER, items);
  expect(diagnosticsFor(PATH)).toHaveLength(1);
  for (const c of ["\n    ", ..."pass"]) {
    editor.dispatch({ ...editor.state.replaceSelection(c), userEvent: "input.type" });
    expect(diagnosticsFor(PATH)).toEqual([]);
  }
});

it.each([
  ["closing a call before the final newline", "x\nf(1,\n", 6, 6, ")"],
  ["deleting lines", "x\na\nb\n", 2, 6, "y"],
] as const)("clears an old EOF error when %s and keeps earlier errors", (_, text, from, to, insert) => {
  const view = open([document("python"), syntaxErrorsExtension()], text);
  const eof = { line: view.state.doc.lines - 1, col: 0 };
  setFileDiagnostics(PATH, SYNTAX_ERRORS_PRODUCER, [...items, { ...items[0]!, range: { start: eof, end: eof } }]);
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
  expect(diagnosticsFor(PATH).map((d) => d.range.start.line)).toEqual([0]);
});

describe("Python syntax checks in a split editor", () => {
  const checked = (language = "python", doc = 7) => [document(language, doc), syntaxErrorsExtension()];

  afterEach(() => {
    vi.restoreAllMocks();
    setFileDiagnostics(PATH, "ty", []);
  });

  it("parses once per edit and hides only the line typed in the originating split", async () => {
    const parse = vi.spyOn(structure, "syntaxErrors").mockResolvedValue({ errors: [], truncated: false });
    const first = open(checked(), "x\ny", 3);
    const second = open(checked(), "x\ny");
    await vi.advanceTimersByTimeAsync(550);
    expect(parse).toHaveBeenCalledTimes(1);
    setFileDiagnostics(
      PATH,
      "ty",
      [0, 1].map((line) => ({
        ...items[0]!,
        range: { start: { line, col: 0 }, end: { line, col: 1 } },
        code: "unresolved-reference",
      })),
    );

    const edit = first.state.replaceSelection("z");
    first.dispatch({ ...edit, userEvent: "input.type" });
    second.dispatch({ changes: edit.changes, annotations: mirroredChange.of(true) });
    first.destroy();
    expect(diagnosticsFor(PATH).map((d) => d.range.start.line)).toEqual([0]);
    await vi.advanceTimersByTimeAsync(550);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(diagnosticsFor(PATH)).toHaveLength(2);
  });

  it.each([
    ["php", 7],
    ["python", 8],
  ] as const)("rebinds both panes from %s to Python document %i", async (previous, doc) => {
    const parse = vi.spyOn(structure, "syntaxErrors").mockResolvedValue({ errors: [], truncated: false });
    const language = new Compartment();
    const first = open(language.of(checked(previous)));
    const second = open(language.of(checked(previous)));
    for (const view of [first, second]) view.dispatch({ effects: language.reconfigure(checked("python", doc)) });
    await vi.advanceTimersByTimeAsync(1);
    expect(parse).toHaveBeenCalledExactlyOnceWith(doc, expect.anything());
    setFileDiagnostics(PATH, "ty", items);
    second.dispatch({ changes: { from: 0, insert: "z" } });
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
