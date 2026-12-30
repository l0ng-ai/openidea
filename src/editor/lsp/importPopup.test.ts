import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autocompletion, closeCompletion, startCompletion } from "@codemirror/autocomplete";
import { EditorState, Text, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction, Diagnostic, TextEdit } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { findLanguageDescription, loadSupport } from "../core/cm/languages";
import type { DiagnosticPublication } from "./diagnostics";
import { hideHint } from "./hint";
import { lspDoc } from "./lsp";
import { offsetsToRange } from "./positions";
import { closePopup, openPopup, useLspPopup, type LspPopup } from "./popupStore";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  resolve: vi.fn(),
  apply: vi.fn(),
  cancel: vi.fn(),
  listener: undefined as ((event?: DiagnosticPublication) => void) | undefined,
  diagnostics: [] as Diagnostic[],
}));
vi.mock("./diagnostics", () => ({
  diagnosticsFor: () => mocks.diagnostics,
  subscribeDiagnostics: (_path: string, listener: typeof mocks.listener) => {
    mocks.listener = listener;
    return () => {
      if (mocks.listener === listener) mocks.listener = undefined;
    };
  },
  inspectionsAt: () => [],
  holdFileDiagnostics: () => () => {},
  setFileDiagnostics: () => {},
  gotoDiagnostic: () => {},
  isQuietUnused: () => false,
  diagnosticsAt: () => [],
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspCodeActionQuery: mocks.query,
      lspResolveCodeAction: mocks.resolve,
      cancelRequest: mocks.cancel,
    },
  };
});
vi.mock("./intentions", async (orig) => ({
  ...(await orig<typeof import("./intentions")>()),
  applyCodeAction: mocks.apply,
}));
import {
  acceptImportHint,
  importPopupAllowedAt,
  importPopupDiagnosticKey,
  importPopupExtension,
  importSourceOf,
  importStyleOf,
  isUnresolvedNameDiagnostic,
  preferredImportFixes,
  unresolvedNameAt,
} from "./importPopup";

const path = "/p/main.py";
const python = await loadSupport(findLanguageDescription("Python", "main.py")!);
const views: EditorView[] = [];
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const rangeOf = (doc: Text, needle: string): Diagnostic["range"] => {
  const from = doc.toString().indexOf(needle);
  if (from < 0) throw new Error(`Missing ${needle}`);
  return offsetsToRange(doc, from, from + needle.length);
};
const range = (line: number, col: number, endCol: number): Diagnostic["range"] => ({
  start: { line, col },
  end: { line, col: endCol },
});
const diagnosticFor = (doc: Text, over: Partial<Diagnostic> = {}): Diagnostic => ({
  range: over.range ?? rangeOf(doc, "Path"),
  severity: "error",
  message: '"Path" is not defined',
  code: "reportUndefinedVariable",
  source: "basedpyright",
  ...over,
});
const edit = (doc: Text, text = "from pathlib import Path\n"): TextEdit => ({
  range: offsetsToRange(doc, 0, 0),
  new_text: text,
});
const action = (doc: Text, over: Partial<CodeAction> = {}): CodeAction => ({
  title: 'Import "Path" from "pathlib"',
  kind: "quickfix",
  isPreferred: false,
  disabledReason: null,
  edit: {
    files: [{ kind: "edit", path, edits: [edit(doc)], version: 1 }],
    preconditions: [{ path, hash: "snapshot" }],
  },
  command: null,
  data: null,
  server: 1,
  ...over,
});
const candidate = (doc: Text, title: string, statement: string, over: Partial<CodeAction> = {}): CodeAction =>
  action(doc, {
    title,
    edit: {
      files: [{ kind: "edit", path, edits: [edit(doc, statement)], version: 1 }],
      preconditions: [],
    },
    ...over,
  });

const configure = (autoImport: Record<string, unknown> = { showImportPopup: true }) =>
  useProject.setState({ settings: { editor: { autoImport } } as never });

interface MountOptions {
  over?: Partial<EditorDocContext>;
  stateReadOnly?: boolean;
  focus?: boolean;
  extensions?: Extension[];
}
function mount(marked: string, options: MountOptions = {}) {
  const caret = marked.indexOf("|");
  if (caret < 0) throw new Error("Missing caret marker");
  const text = marked.slice(0, caret) + marked.slice(caret + 1);
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: { anchor: caret },
      extensions: [
        python!,
        lspDoc.of({
          doc: 3,
          path,
          language: "python",
          virtual: false,
          readOnly: false,
          uiMode: "Python",
          ...options.over,
        }),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
        ...(options.extensions ?? []),
        importPopupExtension(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  if (options.focus !== false) view.focus();
  return { view, doc: view.state.doc };
}
async function publish(items: Diagnostic[]) {
  // Let a just-dispatched focus change reach CodeMirror before the diagnostics arrive.
  await vi.advanceTimersByTimeAsync(10);
  mocks.diagnostics = items;
  mocks.listener?.({ source: "basedpyright", items });
}
const settle = () => vi.advanceTimersByTimeAsync(250);
/** The text of the import hint above the name, without its shortcut. */
const hint = () => {
  const button = document.querySelector(".cm-lsp-import-hint");
  return button ? button.firstChild!.textContent : null;
};
const popup = () => {
  const current = useLspPopup.getState().popup;
  return current?.kind === "list" ? current : null;
};
/** The candidates Alt+Enter lists. */
const shownPopup = (view = views.at(-1)!) => {
  expect(popup()).toBeNull();
  expect(acceptImportHint(view)).toBe(true);
  const current = popup();
  if (!current) throw new Error("Expected a list popup");
  return current;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.listener = undefined;
  mocks.diagnostics = [];
  configure();
  mocks.query.mockResolvedValue(ok({ actions: [], advertisedKinds: ["quickfix"] }));
  mocks.resolve.mockImplementation(async (_doc: number, a: CodeAction) => ok(a));
  mocks.cancel.mockResolvedValue(ok(null));
});
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  closePopup();
  useProject.setState({ settings: null });
  mocks.diagnostics = [];
  vi.useRealTimers();
});

describe("import popup", () => {
  it("asks above the name without taking the keyboard, and Alt+Enter adds the only import", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    const fix = action(doc);
    mocks.query.mockResolvedValue(ok({ actions: [fix], advertisedKinds: ["quickfix"] }));
    const diagnostic = diagnosticFor(doc);
    expect(acceptImportHint(view)).toBe(false);
    await publish([diagnostic]);
    await settle();
    expect(mocks.query.mock.calls[0]!.slice(1)).toEqual([3, diagnostic.range, ["quickfix"]]);
    expect(hint()).toBe("pathlib.Path?");
    expect(view.hasFocus).toBe(true);
    expect(popup()).toBeNull();
    expect(acceptImportHint(view)).toBe(true);
    expect(mocks.apply).toHaveBeenCalledWith(view, fix);
    expect(popup()).toBeNull();
    expect(hint()).toBeNull();
    expect(acceptImportHint(view)).toBe(false);
  });

  it("lists several candidates on a click, with the module of each", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    const other = candidate(doc, 'Import "Path" from "zipfile"', "from zipfile import Path\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc), other], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(hint()).toBe("pathlib.Path? (multiple choices…)");
    document.querySelector<HTMLElement>(".cm-lsp-import-hint")!.click();
    const shown = popup()!;
    expect(shown.title).toBe("Import");
    expect(shown.items[0]).toMatchObject({
      id: '0:Import "Path" from "pathlib"',
      label: 'Import "Path" from "pathlib"',
      detail: "pathlib",
    });
    closePopup();
    await shown.items[1]!.run();
    expect(mocks.apply).toHaveBeenCalledWith(view, other);
  });

  it("waits for diagnostics to settle before asking for fixes", async () => {
    const { doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await vi.advanceTimersByTimeAsync(200);
    expect(mocks.query).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.query).toHaveBeenCalledOnce();
  });

  it("lists only import fixes for the diagnostic under the caret", async () => {
    const { doc } = mount("value: An|y = None\n");
    const diagnostic = diagnosticFor(doc, { range: rangeOf(doc, "Any"), message: '"Any" is not defined' });
    const other = diagnosticFor(doc, { range: rangeOf(doc, "value"), message: '"value" is not defined' });
    const matching = { diagnostics: [diagnostic] };
    mocks.query.mockResolvedValue(
      ok({
        actions: [
          action(doc, { title: "Create class 'Any'", edit: null, diagnostics: [diagnostic] }),
          candidate(doc, 'Import "Other" from "other"', "from other import Other\n", { diagnostics: [other] }),
          candidate(doc, 'Import "Any" from "typing"', "from typing import Any\n", matching),
          candidate(doc, 'Import "Any" from "collections.abc"', "from collections.abc import Any\n", matching),
          candidate(doc, 'Import "Any" from "typing"', "from typing import Any\n", {
            diagnostics: [diagnostic],
            disabledReason: "Unavailable",
          }),
          candidate(doc, 'Import "Any" from "typing"', "from typing import Any\n", {
            diagnostics: [diagnostic],
            kind: "refactor",
          }),
          candidate(doc, 'Import "Any" from "typing"', "from typing import Any\n", matching),
        ],
        advertisedKinds: ["quickfix"],
      }),
    );
    await publish([diagnostic]);
    await settle();
    expect(shownPopup().items.map((item) => [item.label, item.detail])).toEqual([
      ['Import "Any" from "typing"', "typing"],
      ['Import "Any" from "collections.abc"', "collections.abc"],
    ]);
  });

  it("lists basedpyright's fixes, titled with the statement they add", async () => {
    const { doc } = mount("p = Pa|th()\n");
    const ignore = action(doc, { title: "Add `# pyright: ignore[reportUndefinedVariable]`" });
    mocks.query.mockResolvedValue(
      ok({
        actions: [
          candidate(doc, "from pathlib import Path", "from pathlib import Path\n"),
          candidate(doc, "import pathlib", "import pathlib\n"),
          ignore,
        ],
        advertisedKinds: ["quickfix"],
      }),
    );
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(shownPopup().items.map((item) => [item.label, item.detail])).toEqual([
      ["from pathlib import Path", undefined],
      ["import pathlib", undefined],
    ]);
  });

  it("resolves lazy import fixes before showing them", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    const lazy = action(doc, { edit: null, data: "lazy" });
    const resolved = action(doc);
    mocks.query.mockResolvedValue(ok({ actions: [lazy], advertisedKinds: ["quickfix"] }));
    mocks.resolve.mockResolvedValue(ok(resolved));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.resolve.mock.calls[0]!.slice(0, 2)).toEqual([3, lazy]);
    expect(acceptImportHint(view)).toBe(true);
    expect(mocks.apply).toHaveBeenCalledWith(view, resolved);
  });

  it("skips lazy fixes that do not resolve to an applyable fix", async () => {
    const { doc } = mount("p = Pa|th()\n");
    const lazy = action(doc, { edit: null, data: "lazy" });
    mocks.query.mockResolvedValue(ok({ actions: [lazy], advertisedKinds: ["quickfix"] }));
    mocks.resolve.mockResolvedValue(ok(lazy));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.resolve).toHaveBeenCalledOnce();
    expect(hint()).toBeNull();
  });

  it("ranks the preferred import style first and keeps the other style available", async () => {
    configure({ showImportPopup: true, preferredImportStyle: "import" });
    const { doc } = mount("p = Pa|th()\n");
    const fromFix = candidate(doc, 'Import "Path" from "pathlib"', "from pathlib import Path\n");
    const importFix = candidate(doc, 'Import "pathlib"', "import pathlib\n");
    mocks.query.mockResolvedValue(ok({ actions: [fromFix, importFix], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(shownPopup().items.map((item) => [item.label, item.detail])).toEqual([
      ['Import "pathlib"', "pathlib"],
      ['Import "Path" from "pathlib"', "pathlib"],
    ]);
  });

  it("does not show when the setting is off", async () => {
    configure({});
    const { doc } = mount("p = Pa|th()\n");
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  const noShowCases: [string, MountOptions][] = [
    ["another language", { over: { language: "javascript", path: "/p/main.js" } }],
    ["a read-only document", { over: { readOnly: true } }],
    ["a virtual document", { over: { virtual: true } }],
    ["a read-only editor state", { stateReadOnly: true }],
    ["an unfocused editor", { focus: false }],
  ];
  it.each(noShowCases)("does not show in %s", async (_name, options) => {
    const { doc } = mount("p = Pa|th()\n", options);
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  const noShowTexts: [string, string][] = [
    ["a comment", "# Pa|th()\n"],
    ["an inline comment", "x = 1  # Pa|th()\n"],
    ["a string", 'x = "Pa|th()"\n'],
    ["an f-string", 'x = f"{Pa|th()}"\n'],
    ["an import statement", "import Pa|th\n"],
    ["a from import", "from pathlib import Pa|th\n"],
  ];
  it.each(noShowTexts)("does not show inside %s", async (_name, text) => {
    const { doc } = mount(text);
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
  });

  it("does not query when no unresolved-name error covers the caret", async () => {
    const { doc } = mount("p = Pa|th()\n");
    await publish([
      diagnosticFor(doc, { range: range(0, 0, 1), message: '"p" is not defined' }),
      diagnosticFor(doc, { severity: "warning" }),
    ]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
    await publish([]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("waits while completion is open and shows after completion closes", async () => {
    const { view, doc } = mount("p = Pa|th()\n", {
      extensions: [autocompletion({ override: [() => new Promise<null>(() => {})] })],
    });
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    expect(startCompletion(view)).toBe(true);
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(hint()).toBeNull();
    closeCompletion(view);
    await settle();
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(hint()).toBe("pathlib.Path?");
  });

  it("closes an open popup when completion starts", async () => {
    const { view, doc } = mount("p = Pa|th()\n", {
      extensions: [autocompletion({ override: [() => new Promise<null>(() => {})] })],
    });
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(hint()).not.toBeNull();
    startCompletion(view);
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
  });

  const otherPopups: [string, LspPopup][] = [
    ["imports on paste", { kind: "importsOnPaste", imports: [], onApply: () => {}, onClose: () => {} }],
    ["rename", { kind: "rename", anchor: { x: 0, y: 0 }, title: "Rename", initial: "Path", onSubmit: () => {} }],
  ];
  it.each(otherPopups)("leaves the %s popup in place and does not query", async (_name, other) => {
    const { doc } = mount("p = Pa|th()\n");
    openPopup(other);
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(useLspPopup.getState().popup).toBe(other);
  });

  it("does not show when the server offers no import fix", async () => {
    const { doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(
      ok({ actions: [action(doc, { title: "Create class 'Path'", edit: null })], advertisedKinds: ["quickfix"] }),
    );
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(hint()).toBeNull();
  });

  it("cancels a pending query when the caret moves and ignores its late reply", async () => {
    type QueryResult = { status: "ok"; data: { actions: CodeAction[]; advertisedKinds: string[] | null } };
    let answer!: (value: QueryResult) => void;
    mocks.query.mockImplementationOnce(
      () =>
        new Promise<QueryResult>((resolve) => {
          answer = resolve;
        }),
    );
    const { view, doc } = mount("p = Pa|th()\n");
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).toHaveBeenCalledOnce();
    const request = mocks.query.mock.calls[0]![0];
    view.dispatch({ selection: { anchor: 0 } });
    expect(mocks.cancel).toHaveBeenCalledWith(request);
    answer(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await settle();
    expect(hint()).toBeNull();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("dismisses on caret move and does not re-show for the same diagnostic", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    const diagnostic = diagnosticFor(doc);
    await publish([diagnostic]);
    await settle();
    expect(hint()).not.toBeNull();
    view.dispatch({ selection: { anchor: 0 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
    view.dispatch({ selection: { anchor: 8 } });
    await publish([diagnostic]);
    await settle();
    expect(hint()).toBeNull();
    expect(mocks.query).toHaveBeenCalledOnce();
  });

  it("does not show twice for the same diagnostic even after dismissal", async () => {
    const { doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    const diagnostic = diagnosticFor(doc);
    await publish([diagnostic]);
    await settle();
    expect(hint()).not.toBeNull();
    hideHint(views.at(-1)!);
    await publish([diagnostic]);
    await settle();
    expect(hint()).toBeNull();
    expect(mocks.query).toHaveBeenCalledOnce();
  });

  it("dismisses on typing", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(hint()).not.toBeNull();
    view.dispatch({
      changes: { from: 6, insert: "x" },
      selection: { anchor: 7 },
      userEvent: "input.type",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
  });

  it("dismisses on blur", async () => {
    const { view, doc } = mount("p = Pa|th()\n");
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(hint()).not.toBeNull();
    view.contentDOM.blur();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(0);
    expect(hint()).toBeNull();
  });

  it("shows existing diagnostics when the editor gains focus", async () => {
    const { view, doc } = mount("p = Pa|th()\n", { focus: false });
    mocks.query.mockResolvedValue(ok({ actions: [action(doc)], advertisedKinds: ["quickfix"] }));
    await publish([diagnosticFor(doc)]);
    await settle();
    expect(mocks.query).not.toHaveBeenCalled();
    view.focus();
    await vi.advanceTimersByTimeAsync(10);
    await settle();
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(hint()).not.toBeNull();
  });
});

describe("unresolved name diagnostics", () => {
  it("recognizes unresolved-name errors across Python servers", () => {
    const base = diagnosticFor(Text.of(["Path"]));
    expect(isUnresolvedNameDiagnostic(base)).toBe(true);
    expect(isUnresolvedNameDiagnostic({ ...base, code: "F821", message: "Undefined name 'Path'" })).toBe(true);
    expect(isUnresolvedNameDiagnostic({ ...base, code: "unresolved-reference", message: "Path" })).toBe(true);
    expect(isUnresolvedNameDiagnostic({ ...base, code: null, message: "Name 'Path' is not defined" })).toBe(true);
    expect(isUnresolvedNameDiagnostic({ ...base, severity: "warning" })).toBe(false);
    expect(isUnresolvedNameDiagnostic({ ...base, unnecessary: true })).toBe(false);
    expect(isUnresolvedNameDiagnostic({ ...base, code: "E0001", message: "Something else" })).toBe(false);
  });

  it("finds the narrowest unresolved diagnostic covering the caret, end inclusive", () => {
    const doc = Text.of(["p = Path()"]);
    const outer = { ...diagnosticFor(doc), range: range(0, 0, 10) };
    const inner = { ...diagnosticFor(doc), range: range(0, 4, 8) };
    const overlapping = { ...diagnosticFor(doc), range: range(0, 6, 10) };
    expect(unresolvedNameAt([outer, inner, overlapping], doc, 8)).toBe(inner);
    expect(unresolvedNameAt([outer, inner], doc, 6)).toBe(inner);
    expect(unresolvedNameAt([inner], doc, 3)).toBeNull();
    expect(unresolvedNameAt([inner], doc, 9)).toBeNull();
    expect(unresolvedNameAt([{ ...inner, range: range(0, 0, 99) }], doc, 4)).toBeNull();
    expect(unresolvedNameAt([{ ...inner, range: range(0, 8, 4) }], doc, 4)).toBeNull();
  });

  it("keys a diagnostic by its range, code and message", () => {
    const doc = Text.of(["p = Path()"]);
    const base = diagnosticFor(doc);
    expect(importPopupDiagnosticKey(base)).toBe(importPopupDiagnosticKey({ ...base }));
    expect(importPopupDiagnosticKey(base)).not.toBe(importPopupDiagnosticKey({ ...base, message: "Other" }));
    expect(importPopupDiagnosticKey(base)).not.toBe(importPopupDiagnosticKey({ ...base, range: range(0, 5, 8) }));
  });

  it("allows executable Python positions but not comments, strings or import statements", () => {
    const at = (marked: string) => {
      const pos = marked.indexOf("|");
      const doc = marked.slice(0, pos) + marked.slice(pos + 1);
      return { state: EditorState.create({ doc, extensions: [python!] }), pos };
    };
    for (const marked of ["p = Pa|th()\n", "x = foo(Pa|th)\n"]) {
      const { state, pos } = at(marked);
      expect(importPopupAllowedAt(state, pos)).toBe(true);
    }
    for (const marked of [
      "# Pa|th()\n",
      "x = 1  # Pa|th()\n",
      'x = "Pa|th()"\n',
      "x = 'Pa|th()'\n",
      'x = f"{Pa|th()}"\n',
      "import Pa|th\n",
      "from pathlib import Pa|th\n",
    ]) {
      const { state, pos } = at(marked);
      expect(importPopupAllowedAt(state, pos)).toBe(false);
    }
  });

  it("checks a large document only up to the caret", () => {
    const filler = Array.from({ length: 3000 }, (_, index) => `value_${index} = ${index}`).join("\n");
    const doc = `text = """\nfirst line\nPath\n"""\n${filler}\n`;
    const insideString = doc.indexOf("Path") + 1;
    expect(importPopupAllowedAt(EditorState.create({ doc, extensions: [python!] }), insideString)).toBe(false);
    const code = doc.indexOf("value_10") + 2;
    expect(importPopupAllowedAt(EditorState.create({ doc, extensions: [python!] }), code)).toBe(true);
    const comment = `${doc}# Path\n`;
    const commentAt = comment.lastIndexOf("Path") + 1;
    expect(importPopupAllowedAt(EditorState.create({ doc: comment, extensions: [python!] }), commentAt)).toBe(false);
    const imported = `${doc}from pathlib import Path\n`;
    const importAt = imported.lastIndexOf("Path") + 1;
    expect(importPopupAllowedAt(EditorState.create({ doc: imported, extensions: [python!] }), importAt)).toBe(false);
  });
});

describe("import style and source", () => {
  const doc = Text.of(["p = Path()"]);

  it("reads the style from edits first", () => {
    expect(importStyleOf(candidate(doc, "Import Path", "from pathlib import Path\n"))).toBe("from");
    expect(importStyleOf(candidate(doc, "Import Path", "import pathlib\n"))).toBe("import");
    expect(importStyleOf(candidate(doc, "Import Path", "# note\nfrom pathlib import Path\n"))).toBe("from");
    expect(importStyleOf(candidate(doc, "Import Path", "  import pkg.mod\n"))).toBe("import");
  });

  it("falls back to known title forms when the edit is absent", () => {
    expect(importStyleOf(action(doc, { edit: null }))).toBe("from");
    expect(importStyleOf(action(doc, { edit: null, title: 'Import "pathlib.Path"' }))).toBe("import");
    expect(importStyleOf(action(doc, { edit: null, title: "Import pathlib.Path" }))).toBe("import");
    expect(importStyleOf(action(doc, { edit: null, title: "Import 'Path' (pathlib)" }))).toBeNull();
  });

  it("names the module a fix imports from", () => {
    expect(importSourceOf(candidate(doc, 'Import "Path"', "from pathlib import Path\n"))).toBe("pathlib");
    expect(importSourceOf(candidate(doc, 'Import "Path"', "import pathlib\n"))).toBe("pathlib");
    expect(importSourceOf(action(doc, { edit: null, title: 'Import "Path" from "pathlib"' }))).toBe("pathlib");
    expect(importSourceOf(action(doc, { edit: null, title: 'Import "Path" (pathlib)' }))).toBe("pathlib");
    expect(importSourceOf(action(doc, { edit: null, title: 'Import "pathlib.Path"' }))).toBe("pathlib.Path");
    expect(importSourceOf(action(doc, { edit: null, title: "Create class 'Path'" }))).toBeNull();
  });
});

describe("preferredImportFixes", () => {
  const doc = Text.of(["p = Path()"]);
  const fromFix = candidate(doc, 'Import "Path" from "pathlib"', "from pathlib import Path\n");
  const importFix = candidate(doc, 'Import "pathlib"', "import pathlib\n");
  const other = action(doc, { edit: null, title: "Create class 'Path'" });

  it("ranks the preferred style first and keeps every candidate", () => {
    expect(preferredImportFixes([importFix, other, fromFix], "from")).toEqual([fromFix, importFix, other]);
    expect(preferredImportFixes([fromFix, other, importFix], "import")).toEqual([importFix, fromFix, other]);
  });

  it("leaves the server order alone when only one style is offered", () => {
    const fixes = [fromFix, candidate(doc, 'Import "Second"', "from second import Second\n")];
    expect(preferredImportFixes(fixes, "import")).toEqual(fixes);
  });
});
