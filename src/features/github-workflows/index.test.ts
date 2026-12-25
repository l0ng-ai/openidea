import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CONTRIBUTED_DEFINITION, contributedAt, type ContributedDefinition } from "@/editor/api";
import { diagnosticsFor, inspectionsAt } from "@/editor/lsp/diagnostics";
import { workflowNeedsExtension } from "./index";

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn(() => Promise.resolve()) }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<object>()),
  maybeEditorService: () => ({ openFile }),
}));

const PATH = "/p/.github/workflows/ci.yml";
const TEXT =
  "jobs:\n  build:\n    runs-on: x\n  test:\n    needs: [Build, lint]\n  a:\n    needs: b\n  b:\n    needs: a\n";

const views: EditorView[] = [];
function open(text = TEXT, path = PATH, context: { virtual?: boolean } = {}) {
  const ctx = { doc: 1, path, language: "yaml", uiMode: "YAML", readOnly: false, ...context };
  const view = new EditorView({ state: EditorState.create({ doc: text, extensions: workflowNeedsExtension(ctx) }) });
  views.push(view);
  return view;
}

const messages = (path = PATH) => diagnosticsFor(path).map((d) => d.message);
const definitionAt = (view: EditorView, pos: number) =>
  contributedAt<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, pos);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.useRealTimers();
  openFile.mockClear();
});

it("goes to the job a needs: names", () => {
  const view = open();
  const pos = TEXT.indexOf("Build,") + 2;
  const definition = definitionAt(view, pos)!;
  expect(definition.referenceAt!(view.state, pos)).toMatchObject({ from: pos - 2, to: pos + 3 });
  expect(definition(view, pos)).toBe(true);
  expect(openFile).toHaveBeenCalledWith(PATH, { selection: { line: 1, col: 2, endLine: 1, endCol: 7 } });
  expect(definitionAt(view, TEXT.indexOf("lint"))).toBeUndefined();
  expect(definitionAt(view, TEXT.indexOf("runs-on"))).toBeUndefined();
});

it("reports undefined and cyclic dependencies as two inspections, and follows edits", () => {
  const view = open();
  expect(messages()).toEqual([
    "The workflow has no job 'lint'",
    "Cyclic job dependency: a → b → a",
    "Cyclic job dependency: b → a → b",
  ]);
  const at = (text: string) => inspectionsAt(PATH, view.state.doc, TEXT.indexOf(text)).map((i) => i.name);
  expect(at("lint")).toEqual(["Undefined job dependency"]);
  expect(at("b\n  b:")).toEqual(["Cyclic job dependency"]);

  const lint = TEXT.indexOf("lint");
  view.dispatch({
    changes: [
      { from: lint, to: lint + 4, insert: "a" },
      { from: TEXT.length - 2, insert: "build, " },
    ],
  });
  vi.runAllTimers();
  expect(messages()).toEqual(["The workflow has no job 'build, a'"]);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length } });
  vi.runAllTimers();
  expect(messages()).toEqual([]);
});

it("keeps the problems until the file's last editor closes", () => {
  const first = open();
  const second = open();
  first.destroy();
  expect(messages()).toHaveLength(3);
  second.destroy();
  expect(messages()).toEqual([]);
});

it("completes jobs while typing and on request", async () => {
  const text = "jobs:\n  build:\n    runs-on: x\n  test:\n    needs: b";
  const view = open(text);
  const complete = (pos: number, explicit: boolean) => {
    const source = view.state.languageDataAt<CompletionSource>("openideaCompletion", pos)[0]!;
    return source(new CompletionContext(view.state, pos, explicit)) as CompletionResult | null;
  };
  expect(complete(text.length, false)).toMatchObject({ from: text.length - 1, options: [{ label: "build" }] });
  expect(complete(text.length - 1, false)).toBeNull();
  expect(complete(text.length - 1, true)?.options).toHaveLength(1);
});

it("leaves other files alone", () => {
  for (const path of ["/p/ci.yml", "/p/.github/workflows/ci.json", "/p/.github/workflows/sub/ci.yml"]) {
    expect(definitionAt(open(TEXT, path), TEXT.indexOf("Build,"))).toBeUndefined();
    expect(messages(path)).toEqual([]);
  }
  open(TEXT, PATH, { virtual: true });
  expect(messages()).toEqual([]);
});
