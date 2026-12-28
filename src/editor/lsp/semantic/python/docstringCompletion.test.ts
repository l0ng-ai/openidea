import { CompletionContext, type Completion } from "@codemirror/autocomplete";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { languages } from "@codemirror/language-data";
import type { PythonDocFormat } from "@/editor/core/cm/docComment";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { pythonDocstringCompletion, pythonDocstringCompletionExtension } from "./docstringCompletion";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const initialSettings = useProject.getState().settings;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: initialSettings });
});

function setFormat(format: PythonDocFormat): void {
  useProject.setState({ settings: { editor: { docstringFormat: format } } as never });
}

function stateAt(doc: string, unit = "    "): { state: EditorState; pos: number } {
  const pos = doc.indexOf("|");
  expect(pos).toBeGreaterThanOrEqual(0);
  const text = doc.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc: text,
      selection: { anchor: pos },
      extensions: [python, indentUnit.of(unit)],
    }),
  );
  return { state, pos };
}

function complete(doc: string, format: PythonDocFormat, unit = "    ", explicit = false) {
  setFormat(format);
  const { state, pos } = stateAt(doc, unit);
  return { result: pythonDocstringCompletion(new CompletionContext(state, pos, explicit)), state, pos };
}

function applyOption(doc: string, format: PythonDocFormat, label: string, unit = "    "): string {
  setFormat(format);
  const { state, pos } = stateAt(doc, unit);
  const result = pythonDocstringCompletion(new CompletionContext(state, pos, false));
  expect(result).not.toBeNull();
  const option = result!.options.find((candidate) => candidate.label === label);
  expect(option).toBeDefined();
  const view = new EditorView({ state });
  views.push(view);
  const apply = option!.apply as (view: EditorView, completion: Completion, from: number, to: number) => void;
  expect(typeof apply).toBe("function");
  apply(view, option!, result!.from, pos);
  const head = view.state.selection.main.head;
  return view.state.doc.sliceString(0, head) + "|" + view.state.doc.sliceString(head);
}

describe("reStructuredText and Epytext docstring tags", () => {
  const REST = [":param", ":type", ":return:", ":rtype:", ":raises", ":var", ":ivar", ":cvar", ":keyword", ":meta"];
  const EPYTEXT = ["@param", "@type", "@return:", "@rtype:", "@raise", "@ivar", "@cvar", "@var", "@keyword"];

  it("offers every reST field tag after the marker and filters as the tag is typed", () => {
    const all = complete('def f():\n    """\n    :|\n    """\n', "rest");
    expect(all.result?.options.map((o) => o.label)).toEqual(REST);
    expect(all.result?.from).toBe(all.state.doc.line(3).from + 4);
    expect(all.result?.validFor).toEqual(/^:[\w]*:?$/);

    const partial = complete('def f():\n    """\n    :p|\n    """\n', "rest");
    expect(partial.result?.options.map((o) => o.label)).toEqual([":param"]);
    expect(partial.result?.from).toBe(partial.state.doc.line(3).from + 4);

    const colon = complete('def f():\n    """\n    :return:|\n    """\n', "rest");
    expect(colon.result?.options.map((o) => o.label)).toEqual([":return:"]);
    expect(complete('def f():\n    """\n    :x|\n    """\n', "rest").result).toBeNull();
    expect(complete('def f():\n    """\n    param|\n    """\n', "rest").result).toBeNull();
  });

  it("inserts a reST tag with a trailing space and the caret after it", () => {
    expect(applyOption('def f():\n    """\n    :p|\n    """\n', "rest", ":param")).toBe(
      'def f():\n    """\n    :param |\n    """\n',
    );
    expect(applyOption('def f():\n    """\n    :ret|\n    """\n', "rest", ":return:")).toBe(
      'def f():\n    """\n    :return: |\n    """\n',
    );
  });

  it("offers and inserts Epytext tags, and leaves the other marker alone", () => {
    const all = complete('def f():\n    """\n    @|\n    """\n', "epytext");
    expect(all.result?.options.map((o) => o.label)).toEqual(EPYTEXT);
    expect(applyOption('def f():\n    """\n    @p|\n    """\n', "epytext", "@param")).toBe(
      'def f():\n    """\n    @param |\n    """\n',
    );
    expect(applyOption('def f():\n    """\n    @ret|\n    """\n', "epytext", "@return:")).toBe(
      'def f():\n    """\n    @return: |\n    """\n',
    );
    expect(complete('def f():\n    """\n    :p|\n    """\n', "epytext").result).toBeNull();
    expect(complete('def f():\n    """\n    @p|\n    """\n', "rest").result).toBeNull();
  });
});

describe("Google and NumPy docstring sections", () => {
  const GOOGLE = [
    "Args:",
    "Arguments:",
    "Keyword Args:",
    "Attributes:",
    "Returns:",
    "Yields:",
    "Raises:",
    "Warns:",
    "Examples:",
    "Notes:",
    "See Also:",
  ];
  const NUMPY = [
    "Parameters",
    "Other Parameters",
    "Attributes",
    "Returns",
    "Yields",
    "Raises",
    "Warns",
    "Notes",
    "See Also",
    "Examples",
    "Warnings",
  ];

  it("offers Google section headers at the start of a docstring line", () => {
    const empty = 'def f():\n    """\n    |\n    """\n';
    expect(complete(empty, "google").result).toBeNull();
    const all = complete(empty, "google", "    ", true);
    expect(all.result?.options.map((o) => o.label)).toEqual(GOOGLE);
    expect(all.result?.from).toBe(all.state.doc.line(3).from + 4);
    expect(all.result?.validFor).toEqual(/^[A-Za-z ]*$/);

    expect(complete('def f():\n    """\n    Key|\n    """\n', "google").result?.options.map((o) => o.label)).toEqual([
      "Keyword Args:",
    ]);
    expect(complete('def f():\n    """\n    See A|\n    """\n', "google").result?.options.map((o) => o.label)).toEqual([
      "See Also:",
    ]);
    expect(complete('def f():\n    """\n    Some text|\n    """\n', "google").result).toBeNull();
    expect(complete('def f():\n    """\n    Args:|\n    """\n', "google").result).toBeNull();
  });

  it("inserts a Google header with an indented line for its content", () => {
    expect(applyOption('def f():\n    """\n    Args|\n    """\n', "google", "Args:")).toBe(
      'def f():\n    """\n    Args:\n        |\n    """\n',
    );
    expect(applyOption('def f():\n    """\n    Key|\n    """\n', "google", "Keyword Args:")).toBe(
      'def f():\n    """\n    Keyword Args:\n        |\n    """\n',
    );
    expect(applyOption('def f():\n\t"""\n\tArgs|\n\t"""\n', "google", "Args:", "\t")).toBe(
      'def f():\n\t"""\n\tArgs:\n\t\t|\n\t"""\n',
    );
  });

  it("offers NumPy headers and inserts their underline", () => {
    const all = complete('def f():\n    """\n    |\n    """\n', "numpy", "    ", true);
    expect(all.result?.options.map((o) => o.label)).toEqual(NUMPY);
    expect(complete('def f():\n    """\n    Param|\n    """\n', "numpy").result?.options.map((o) => o.label)).toEqual([
      "Parameters",
    ]);
    expect(applyOption('def f():\n    """\n    Param|\n    """\n', "numpy", "Parameters")).toBe(
      'def f():\n    """\n    Parameters\n    ----------\n    |\n    """\n',
    );
    expect(applyOption('def f():\n    """\n    Ret|\n    """\n', "numpy", "Returns")).toBe(
      'def f():\n    """\n    Returns\n    -------\n    |\n    """\n',
    );
  });
});

describe("where docstrings are recognised", () => {
  it("completes in module, class and raw docstrings", () => {
    expect(complete('"""\n:p|\n"""\n', "rest").result?.options.map((o) => o.label)).toEqual([":param"]);
    expect(complete('class C:\n    """\n    :p|\n    """\n', "rest").result?.options.map((o) => o.label)).toEqual([
      ":param",
    ]);
    expect(complete('def f():\n    r"""\n    :p|\n    """\n', "rest").result?.options.map((o) => o.label)).toEqual([
      ":param",
    ]);
  });

  it("handles an unfinished triple-quoted docstring", () => {
    const result = complete('def f():\n    """\n    :p|', "rest");
    expect(result.result?.options.map((o) => o.label)).toEqual([":param"]);
    expect(applyOption('def f():\n    """\n    :p|', "rest", ":param")).toBe('def f():\n    """\n    :param |');
  });

  it.each([
    ["plain format", 'def f():\n    """\n    :p|\n    """\n', "plain"],
    ["an assignment string", 'def f():\n    x = """\n    :p|\n    """\n', "rest"],
    ["a later string", 'def f():\n    """doc"""\n    """\n    :p|\n    """\n', "rest"],
    ["a comment", "def f():\n    # :p|\n    pass\n", "rest"],
    ["code outside a string", "def f():\n    :p|\n", "rest"],
    ["an f-string", 'def f():\n    f"""\n    :p|\n    """\n', "rest"],
    ["a bytes literal", 'def f():\n    b"""\n    :p|\n    """\n', "rest"],
    ["the opening quotes line", 'def f():\n    """|\n    Args:\n    """\n', "google"],
    ["a summary line", 'def f():\n    """Summary Args|\n    """\n', "google"],
    ["the closing quotes line", 'def f():\n    """\n    Args:\n    |"""\n', "google"],
  ])("does not complete in %s", (_, doc, format) => {
    expect(complete(doc, format as PythonDocFormat).result).toBeNull();
  });

  it("contributes the source through openideaCompletion", () => {
    const state = EditorState.create({
      doc: '"""\n:p',
      extensions: [python, pythonDocstringCompletionExtension()],
    });
    expect(state.languageDataAt("openideaCompletion", state.doc.length)).toContain(pythonDocstringCompletion);
  });
});
