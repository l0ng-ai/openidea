import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/bindings";

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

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

function open(extensions: Extension) {
  const view = new EditorView({ state: EditorState.create({ doc: "x", extensions }) });
  views.push(view);
  return view;
}

const document = (language: string) => lspDoc.of({ doc: 7, path: PATH, language, uiMode: null, readOnly: false });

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
