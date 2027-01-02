import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setDiagnostics } from "@codemirror/lint";
import type { CodeAction, Diagnostic } from "@/bindings";

const resolved: CodeAction = {
  title: "Introduce local variable",
  kind: "refactor.extract",
  isPreferred: false,
  disabledReason: null,
  edit: {
    files: [
      {
        kind: "edit",
        path: "/p/a.ts",
        edits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "const x = 1;\n" }],
      },
      { kind: "create", path: "/p/b.ts", overwrite: false },
    ],
  },
  command: null,
  data: null,
  server: 1,
};
const runInteractiveCodeAction = vi.fn(async () => false);
vi.mock("./interactiveCommand", () => ({ runInteractiveCodeAction }));
const lspCodeActions = vi.fn();
const lspCodeActionQuery = vi.fn();
const lspApplyCodeAction = vi.fn();
const lspResolveCodeAction = vi.fn(async () => ({ status: "ok" as const, data: resolved }));
const cancelRequest = vi.fn(async () => undefined);
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspResolveCodeAction,
      lspCodeActionQuery,
      lspCodeActions,
      lspApplyCodeAction,
      cancelRequest,
    },
  };
});

const {
  actionsForDiagnostic,
  applyQuickFix,
  INTENTIONS_POPUP_DELAY_MS,
  quickFixesAt,
  applyKindSilently,
  runKindAction,
  bulbLine,
  changedLines,
  indentUnderBrace,
  intentionPreview,
  intentionsExtension,
  lightsBulb,
  listedCodeActions,
  listedIntentions,
  showIntentions,
  withInspectionControls,
} = await import("./intentions");
const { useLspPopup, closePopup } = await import("./popupStore");
const { asyncIntentionProviders, inspectionControlProviders, intentionProviders } = await import("@/editor/api");
const { setFileDiagnostics, toLintDiagnostics } = await import("./diagnostics");
const { lspDoc } = await import("./lsp");
const { inForeground } = await import("./foreground");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  closePopup();
  vi.clearAllMocks();
  vi.useRealTimers();
});
const queryAnswer = (data: CodeAction[]) => ({ status: "ok" as const, data: { actions: data, advertisedKinds: null } });

describe("⌥↵ popup timing", () => {
  const editor = (doc: string, caret: number, path = "/p/a.ts") => {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [lspDoc.of({ doc: 1, path, language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    return view;
  };
  it("shows the popup while the server is still answering, then fills it", async () => {
    vi.useFakeTimers();
    const view = editor("f(1);\n", 0);
    let resolve!: (v: unknown) => void;
    lspCodeActionQuery.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const shown = showIntentions(view);
    await vi.advanceTimersByTimeAsync(INTENTIONS_POPUP_DELAY_MS);
    const popup = useLspPopup.getState().popup;
    expect(popup).toMatchObject({ kind: "list", title: "Intentions", busy: true, items: [] });
    resolve(queryAnswer([{ ...resolved, edit: null }]));
    await shown;
    expect(useLspPopup.getState().popup).toMatchObject({ kind: "list", busy: false });
    expect((useLspPopup.getState().popup as { items: { label: string }[] }).items.map((i) => i.label)).toEqual([
      "Introduce local variable",
    ]);
  });

  it("shows the answer at once when it beats the delay", async () => {
    vi.useFakeTimers();
    const view = editor("f(1);\n", 0);
    lspCodeActionQuery.mockResolvedValue(queryAnswer([{ ...resolved, edit: null }]));
    await showIntentions(view);
    const popup = useLspPopup.getState().popup;
    expect(popup).toMatchObject({ kind: "list", busy: false });
    // Every row is there before the delay could have shown an empty list.
    expect((popup as { items: unknown[] }).items).toHaveLength(1);
  });

  it("leaves out java-analyzer's fixes for C-style arrays, which the built-in inspection has too", async () => {
    vi.useFakeTimers();
    const view = editor("class A { int a[]; }\n", 15, "/p/A.java");
    const problem = (code: string): Diagnostic => ({
      range: { start: { line: 0, col: 15 }, end: { line: 0, col: 17 } },
      severity: "hint",
      message: code,
      source: "java-analyzer",
      code,
    });
    const fix = (title: string, code: string) => ({
      ...resolved,
      title,
      kind: "quickfix",
      edit: null,
      diagnostics: [problem(code)],
    });
    lspCodeActionQuery.mockResolvedValue(
      queryAnswer([
        fix("Move `[]` to the type", "c-style-array"),
        fix("Suppress `CStyleArrayDeclaration` for field", "c-style-array"),
        fix("Remove the field", "unused-private-member"),
        { ...resolved, edit: null },
      ]),
    );
    await showIntentions(view);
    const labels = (useLspPopup.getState().popup as { items: { label: string }[] }).items.map((i) => i.label);
    expect(labels).toContain("Remove the field");
    expect(labels).toContain("Introduce local variable");
    expect(labels.filter((l) => /\[\]|CStyleArray/.test(l))).toEqual([]);
  });

  it("asks the line's errors alongside the caret's actions instead of after them", async () => {
    vi.useFakeTimers();
    const view = editor("val order: Order\n", 4);
    const error: Diagnostic = {
      range: { start: { line: 0, col: 11 }, end: { line: 0, col: 16 } },
      severity: "error",
      message: "Unresolved reference: Order",
      source: "kotlin",
      code: null,
    };
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, [error])));
    const fix = { ...resolved, title: "Create class 'Order'", kind: "quickfix", edit: null };
    lspCodeActionQuery.mockImplementation(async (_request: number, _doc: number, range: { start: { col: number } }) =>
      queryAnswer(range.start.col === 11 ? [fix] : []),
    );
    await showIntentions(view);
    expect(lspCodeActionQuery).toHaveBeenCalledTimes(2);
    const onlys = lspCodeActionQuery.mock.calls.map((c) => c[3]);
    expect(onlys).toEqual(expect.arrayContaining([[], ["quickfix"]]));
    expect((useLspPopup.getState().popup as { items: { label: string }[] }).items.map((i) => i.label)).toEqual([
      "Create class 'Order'",
    ]);
    setFileDiagnostics("/p/a.ts", "kotlin", []);
  });

  it("drops the busy popup when the request fails and nothing local is offered", async () => {
    vi.useFakeTimers();
    const view = editor("f(1);\n", 0);
    let reject!: (e: unknown) => void;
    lspCodeActionQuery.mockImplementation(
      () =>
        new Promise((_, r) => {
          reject = r;
        }),
    );
    const shown = showIntentions(view);
    await vi.advanceTimersByTimeAsync(INTENTIONS_POPUP_DELAY_MS);
    expect((useLspPopup.getState().popup as { busy: boolean }).busy).toBe(true);
    reject({ kind: "internal", message: "boom" });
    await shown;
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("closes instead of reopening when the caret's context changed meanwhile", async () => {
    vi.useFakeTimers();
    const view = editor("f(1);\n", 0);
    let resolve!: (v: unknown) => void;
    lspCodeActionQuery.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const shown = showIntentions(view);
    await vi.advanceTimersByTimeAsync(INTENTIONS_POPUP_DELAY_MS);
    expect(useLspPopup.getState().popup).not.toBeNull();
    view.dispatch({ changes: { from: 0, insert: "g();\n" } });
    resolve(queryAnswer([{ ...resolved, edit: null }]));
    await shown;
    expect(useLspPopup.getState().popup).toBeNull();
  });

  it("keeps a popup the user opened while the actions were being computed", async () => {
    vi.useFakeTimers();
    const view = editor("f(1);\n", 0);
    let resolve!: (v: unknown) => void;
    lspCodeActionQuery.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const shown = showIntentions(view);
    await vi.advanceTimersByTimeAsync(INTENTIONS_POPUP_DELAY_MS);
    const mine = useLspPopup.getState().popup;
    // Something else (a chooser, another ⌥↵) replaced it.
    const other = { kind: "list" as const, anchor: { x: 0, y: 0 }, title: "Other", items: [] };
    useLspPopup.setState((s) => ({ popup: other, seq: s.seq + 1 }));
    resolve(queryAnswer([{ ...resolved, edit: null }]));
    await shown;
    expect(useLspPopup.getState().popup).toBe(other);
    expect(mine).not.toBe(other);
  });
});

describe("actions of the caret line's gutter mark", () => {
  it("are not listed, so not selected, until the server's fixes are there", async () => {
    vi.useFakeTimers();
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);\n",
        extensions: [
          lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          intentionProviders.of(() => [
            { id: "remove", label: "Remove Breakpoint", gutter: true, run: () => {} },
            { id: "split", label: "Split", run: () => {} },
          ]),
        ],
      }),
    });
    views.push(view);
    const popup = () => useLspPopup.getState().popup as { busy: boolean; items: { label: string }[] };
    const labels = () => popup().items.map((i) => i.label);
    let resolve!: (v: unknown) => void;
    lspCodeActionQuery.mockImplementation(() => new Promise((r) => (resolve = r)));
    const shown = showIntentions(view);
    await vi.advanceTimersByTimeAsync(INTENTIONS_POPUP_DELAY_MS);
    expect(popup().busy).toBe(true);
    expect(labels()).toEqual(["Split"]);
    resolve(queryAnswer([{ ...resolved, title: "Fix it", kind: "quickfix", edit: null }]));
    await shown;
    expect(labels()).toEqual(["Fix it", "Split", "Remove Breakpoint"]);
  });
});

describe("context actions a feature finds through the language server", () => {
  const editor = (...providers: Parameters<typeof asyncIntentionProviders.of>[0][]) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);\n",
        extensions: [
          lspDoc.of({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
          ...providers.map((p) => asyncIntentionProviders.of(p)),
        ],
      }),
    });
    views.push(view);
    return view;
  };
  const labels = () => (useLspPopup.getState().popup as { items: { label: string }[] }).items.map((i) => i.label);
  const intention = (label: string) => ({ id: label, label, run: () => {} });

  it("waits for them and lists them with the server's actions", async () => {
    let answer!: (v: ReturnType<typeof intention>[]) => void;
    const view = editor(() => new Promise((r) => (answer = r)));
    lspCodeActionQuery.mockResolvedValue(queryAnswer([{ ...resolved, edit: null }]));
    const shown = showIntentions(view);
    await Promise.resolve();
    answer([intention("Create exception breakpoint on Failure")]);
    await shown;
    expect(labels()).toEqual(
      expect.arrayContaining(["Create exception breakpoint on Failure", "Introduce local variable"]),
    );
  });

  it("lists them alone when the server has nothing", async () => {
    const view = editor(async () => [intention("Disable exception breakpoint on Failure")]);
    lspCodeActionQuery.mockResolvedValue(queryAnswer([]));
    await showIntentions(view);
    expect(labels()).toEqual(["Disable exception breakpoint on Failure"]);
  });

  it("keeps the other rows when one provider fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = editor(
      async () => {
        throw new Error("boom");
      },
      async () => [intention("Enable exception breakpoint on Failure")],
    );
    lspCodeActionQuery.mockResolvedValue(queryAnswer([]));
    await showIntentions(view);
    expect(labels()).toEqual(["Enable exception breakpoint on Failure"]);
    error.mockRestore();
  });

  it("drops a fallback the server's own fix supersedes, and lists a preferred one first", async () => {
    const fallback = {
      ...intention("Import 'Widget' from 'lib'"),
      quickFix: true,
      emphasis: true,
      supersededBy: (a: CodeAction) => a.title.startsWith("Import"),
    };
    const create = { ...intention("Create class 'Widget'"), quickFix: true };
    const view = editor(async () => [create, fallback]);
    const fix = (title: string) => ({ ...resolved, title, kind: "quickfix", edit: null });
    lspCodeActionQuery.mockResolvedValue(queryAnswer([fix("Ignore 'Widget'")]));
    await showIntentions(view);
    expect(labels().slice(0, 3)).toEqual(["Import 'Widget' from 'lib'", "Create class 'Widget'", "Ignore 'Widget'"]);

    closePopup();
    lspCodeActionQuery.mockResolvedValue(queryAnswer([fix("Ignore 'Widget'"), fix("Import 'Widget' from 'own'")]));
    await showIntentions(view);
    expect(labels()).not.toContain("Import 'Widget' from 'lib'");
    expect(labels()).toContain("Import 'Widget' from 'own'");
  });
});

describe("inspection controls in ⌥↵ (issue #42)", () => {
  const editorAt = (path: string, extra: Extension = []) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "import os\n",
        selection: { anchor: 8 },
        extensions: [lspDoc.of({ doc: 1, path, language: "python", uiMode: null, readOnly: false }), extra],
      }),
    });
    views.push(view);
    return view;
  };
  const unused = {
    range: { start: { line: 0, col: 7 }, end: { line: 0, col: 9 } },
    severity: "warning" as const,
    message: "`os` imported but unused",
    source: "Ruff",
    code: "F401",
  };
  const labels = (items: { label: string }[]) => items.map((i) => i.label);

  it("gives the fixes of the one inspection at the caret its → menu", () => {
    setFileDiagnostics("/p/one.py", "ruff", [unused]);
    const view = editorAt("/p/one.py");
    const fix = { id: "0", label: "Remove unused import", icon: "bulb-fix", run: vi.fn() };
    const refactor = { id: "1", label: "Extract method", icon: "bulb", run: vi.fn() };
    const [withMenu, plain] = withInspectionControls(view, [fix, refactor]);
    expect(withMenu!.submenu?.map((s) => ("label" in s ? s.label : "-"))).toEqual([
      "Edit inspection profile setting",
      "Disable inspection",
      "-",
      "Add rule…",
    ]);
    expect(plain!.submenu).toBeUndefined();
    setFileDiagnostics("/p/one.py", "ruff", []);
  });

  it("offers an options row when the inspection has no fix", () => {
    setFileDiagnostics("/p/two.py", "ruff", [unused]);
    const view = editorAt("/p/two.py");
    const items = withInspectionControls(view, []);
    expect(labels(items)).toEqual(["Inspection 'ruff F401' options"]);
    expect(items[0]!.submenu).toHaveLength(4);
    setFileDiagnostics("/p/two.py", "ruff", []);
    expect(withInspectionControls(view, [])).toEqual([]);
  });

  it("puts the options row before the actions of a gutter mark", () => {
    setFileDiagnostics("/p/gutter-options.py", "ruff", [unused]);
    const items = withInspectionControls(editorAt("/p/gutter-options.py"), [
      { id: "refactor", label: "Extract method", run: vi.fn() },
      { id: "remove", label: "Remove Breakpoint", gutter: true, run: vi.fn() },
    ]);
    expect(labels(items)).toEqual(["Extract method", "Inspection 'ruff F401' options", "Remove Breakpoint"]);
    setFileDiagnostics("/p/gutter-options.py", "ruff", []);
  });

  it("adds the rows features contribute for the inspection", () => {
    setFileDiagnostics("/p/three.py", "ruff", [unused]);
    const suppress = vi.fn();
    const view = editorAt(
      "/p/three.py",
      inspectionControlProviders.of((_view, id) =>
        id === "lsp:ruff:F401" ? [{ id: "suppress", label: "Suppress for statement", run: suppress }] : [],
      ),
    );
    const [options] = withInspectionControls(view, []);
    expect(options!.submenu?.map((s) => ("label" in s ? s.label : "-"))).toEqual([
      "Edit inspection profile setting",
      "Disable inspection",
      "-",
      "Add rule…",
      "Suppress for statement",
    ]);
    setFileDiagnostics("/p/three.py", "ruff", []);
  });

  it.each(["info", "warning", "error"] as const)(
    "uses the effective %s severity for local and LSP fixes",
    (severity) => {
      const path = `/p/severity-${severity}.py`;
      setFileDiagnostics(path, "ruff", [{ ...unused, severity }]);
      const view = editorAt(path);
      view.dispatch(setDiagnostics(view.state, [{ from: 7, to: 9, severity, message: unused.message }]));
      const items = listedIntentions(view, [
        { id: "refactor", label: "Extract method", icon: "bulb", run: vi.fn() },
        { id: "local", label: "Local fix", quickFix: true, run: vi.fn() },
        { id: "lsp", label: "LSP fix", quickFix: true, emphasis: true, run: vi.fn() },
      ]);
      expect(items.map((i) => i.id)).toEqual(["lsp", "local", "refactor"]);
      expect(items.slice(0, 2).map((i) => i.icon)).toEqual(Array(2).fill(severity === "error" ? "bulb-fix" : "bulb"));
      const controls = withInspectionControls(view, items);
      expect(controls.slice(0, 2).every((i) => i.submenu?.length === 4)).toBe(true);
      expect(controls[2]!.submenu).toBeUndefined();
      setFileDiagnostics(path, "ruff", []);
    },
  );

  it("lists the actions of a gutter mark after the others, in their own section", () => {
    const items = listedIntentions(editorAt("/p/gutter.py"), [
      { id: "remove", label: "Remove Breakpoint", gutter: true, run: vi.fn() },
      { id: "edit", label: "Edit Breakpoint", gutter: true, run: vi.fn() },
      { id: "refactor", label: "Extract method", run: vi.fn() },
      { id: "fix", label: "Local fix", quickFix: true, run: vi.fn() },
      { id: "off", label: "Unavailable", disabled: "No", run: vi.fn() },
    ]);
    expect(items.map((i) => [i.id, i.section?.id])).toEqual([
      ["fix", "quick-fixes"],
      ["refactor", "intentions"],
      ["remove", "gutter"],
      ["edit", "gutter"],
      ["off", "unavailable"],
    ]);
  });

  it("gives the red bulb only to the fixes of an error, not to every fix of its line", () => {
    const path = "/p/error-and-typo.py";
    const view = editorAt(path);
    view.dispatch(setDiagnostics(view.state, [{ from: 7, to: 9, severity: "error", message: "broken" }]));
    const items = listedIntentions(view, [
      { id: "typo", label: "Save 'os' to dictionary", quickFix: true, errorFix: false, run: vi.fn() },
      { id: "error", label: "Fix it", quickFix: true, errorFix: true, run: vi.fn() },
      { id: "unknown", label: "Local fix", quickFix: true, run: vi.fn() },
    ]);
    expect(Object.fromEntries(items.map((i) => [i.id, i.icon]))).toEqual({
      typo: "bulb",
      error: "bulb-fix",
      unknown: "bulb-fix",
    });
  });
});

describe("silent code actions", () => {
  it("does not run lazy plugin actions that could prompt during Actions on Save", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);",
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    lspCodeActionQuery.mockResolvedValueOnce(
      queryAnswer([{ ...resolved, kind: "source.fixAll", server: 0, edit: null }]),
    );
    expect(await applyKindSilently(view, "source.fixAll")).toBe(false);
    expect(lspApplyCodeAction).not.toHaveBeenCalled();
    expect(lspResolveCodeAction).not.toHaveBeenCalled();
  });
});

describe("fix-all from every server", () => {
  const fixAll = (server: number, title: string): CodeAction => ({
    ...resolved,
    title,
    kind: "source.fixAll",
    server,
    edit: null,
    data: "{}",
  });
  const editor = () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "const a = 'x';",
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    return view;
  };

  it("applies each server's source.fixAll in turn, asking the next one again after an edit", async () => {
    const view = editor();
    const ts = fixAll(1, "Fix all fixable JS/TS issues");
    const eslint = fixAll(2, "Fix all fixable ESLint issues");
    const eslintAfter = { ...eslint, data: '{"version":2}' };
    lspCodeActionQuery
      .mockResolvedValueOnce(queryAnswer([ts, eslint]))
      .mockResolvedValueOnce(queryAnswer([{ ...ts, data: '{"again":true}' }, eslintAfter]));
    lspApplyCodeAction.mockResolvedValue({ status: "ok", data: null });
    expect(await applyKindSilently(view, "source.fixAll")).toBe(true);
    expect(lspCodeActionQuery).toHaveBeenCalledTimes(2);
    expect(lspApplyCodeAction.mock.calls.map((c) => (c as unknown[])[1])).toEqual([ts, eslintAfter]);
  });

  it("goes on with the next server when one server's action fails", async () => {
    const view = editor();
    const ts = fixAll(1, "Fix all fixable JS/TS issues");
    const eslint = fixAll(2, "Fix all fixable ESLint issues");
    lspCodeActionQuery.mockResolvedValue(queryAnswer([ts, eslint]));
    lspApplyCodeAction
      .mockResolvedValueOnce({ status: "error", error: { kind: "internal", message: "boom" } })
      .mockResolvedValueOnce({ status: "ok", data: null });
    expect(await applyKindSilently(view, "source.fixAll")).toBe(true);
    expect(lspApplyCodeAction.mock.calls.map((c) => ((c as unknown[])[1] as CodeAction).server)).toEqual([1, 2]);
  });

  it("applies a single organize-imports action", async () => {
    const view = editor();
    const a = { ...fixAll(1, "Organize Imports"), kind: "source.organizeImports" };
    const b = { ...fixAll(2, "Organize Imports"), kind: "source.organizeImports" };
    lspCodeActionQuery.mockResolvedValueOnce(queryAnswer([a, b]));
    lspApplyCodeAction.mockResolvedValue({ status: "ok", data: null });
    expect(await applyKindSilently(view, "source.organizeImports")).toBe(true);
    expect(lspApplyCodeAction).toHaveBeenCalledTimes(1);
  });
});

describe("intention preview", () => {
  it("does not resolve lazy plugin actions while previewing", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);",
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    const cache = new Map<CodeAction, Promise<CodeAction>>();
    const preview = await intentionPreview(
      view,
      { ...resolved, server: 0, edit: null },
      cache,
      new AbortController().signal,
    );
    expect(preview).toEqual({ kind: "text", text: "Preview isn't available for this action" });
    expect(lspResolveCodeAction).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
    expect(await intentionPreview(view, { ...resolved, server: 0 }, cache, new AbortController().signal)).toMatchObject(
      { kind: "diff" },
    );
  });

  it("tells which rows have a preview without asking for one", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);",
        extensions: [
          lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          asyncIntentionProviders.of(async () => [{ id: "local", label: "Local", run: () => {} }]),
        ],
      }),
    });
    views.push(view);
    lspCodeActionQuery.mockResolvedValue(queryAnswer([{ ...resolved, edit: null }]));
    await showIntentions(view);
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "list") throw new Error("no popup");
    expect(popup.items.map((item) => [item.label, popup.hasPreview?.(item)])).toEqual([
      ["Local", false],
      ["Introduce local variable", true],
    ]);
    const source = popup.previewSource?.();
    expect(popup.previewSource?.()).toBe(source);
    view.dispatch({ changes: { from: 0, insert: "g();" } });
    expect(popup.previewSource?.()).not.toBe(source);
    expect(lspResolveCodeAction).not.toHaveBeenCalled();
  });

  it("resolves the action once and shows its diff for this file", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);",
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    const action = { ...resolved, edit: null };
    const cache = new Map<CodeAction, Promise<CodeAction>>();
    const signal = new AbortController().signal;
    const preview = await intentionPreview(view, action, cache, signal);
    expect(preview).toEqual({
      kind: "diff",
      lines: [
        { kind: "added", text: "const x = 1;" },
        { kind: "context", text: "f(1);" },
      ],
      note: "Also changes 1 other file",
    });
    await intentionPreview(view, action, cache, signal);
    expect(lspResolveCodeAction).toHaveBeenCalledOnce();
  });
});

describe("listedCodeActions", () => {
  const action = (title: string, kind: string): CodeAction => ({ ...resolved, title, kind, edit: null });
  it("lists one action per title, quick fixes first", () => {
    const list = listedCodeActions([
      action("Generate toString()", "quickassist"),
      action("Add unimplemented methods", "quickfix"),
      action("Generate toString()", "source.generate.toString"),
    ]);
    expect(list.map((a) => [a.title, a.kind])).toEqual([
      ["Add unimplemented methods", "quickfix"],
      ["Generate toString()", "quickassist"],
    ]);
  });
});

describe("changedLines", () => {
  const text = (s: string) => EditorState.create({ doc: s }).doc;
  it("spans the lines an edit inserted", () => {
    expect(changedLines(text("class A {\n}\n"), text("class A {\n  f() {\n  }\n}\n"))).toEqual([{ from: 2, to: 3 }]);
  });
  it("keeps separate edits apart", () => {
    const before = text("package p;\n\nclass A {\n  int a;\n  int b;\n  void f() {\n  }\n}\n");
    const after = text(
      "package p;\n\nimport java.util.List;\n\nclass A {\n  int a;\n  int b;\n  void f() {\n    List<String> x = null;\n    x.size();\n  }\n}\n",
    );
    expect(changedLines(before, after)).toEqual([
      { from: 3, to: 4 },
      { from: 9, to: 10 },
    ]);
  });
  it("is empty for equal texts", () => {
    expect(changedLines(text("a\nb"), text("a\nb"))).toEqual([]);
  });
});

describe("bulbLine", () => {
  const state = (s: string) => EditorState.create({ doc: s });
  it("prefers an indented caret line, then the lines around it", () => {
    expect(bulbLine(state("    x\ny"), 1)).toEqual({ line: 1, gutter: false });
    expect(bulbLine(state("x\n\ny"), 1)).toEqual({ line: 2, gutter: false });
  });
  it("falls back to the gutter when no nearby line has room", () => {
    expect(bulbLine(state("x\n  y\nz"), 1)).toEqual({ line: 1, gutter: true });
  });
});

describe("lightsBulb", () => {
  const kinds = (k: string | null) => lightsBulb({ ...resolved, kind: k });
  it("lights for fixes and refactorings only", () => {
    expect([null, "quickfix", "refactor.extract", "quickassist"].map(kinds)).toEqual([true, true, true, true]);
    expect(["source.organizeImports", "source.doc", "gopls.doc.features"].map(kinds)).toEqual([false, false, false]);
  });
});

describe("lightbulb lookup cancellation", () => {
  const mount = (doc = "f(1);\n", caret = 0) => {
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [
          lspDoc.of({ doc: 1, path: "/p/a.py", language: "python", uiMode: null, readOnly: false }),
          intentionsExtension(),
        ],
      }),
    });
    views.push(view);
    view.focus();
    if (!view.hasFocus) throw new Error("the jsdom view did not take focus");
    return view;
  };
  const pending = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const startLookup = async () => {
    await vi.advanceTimersByTimeAsync(600);
    expect(lspCodeActionQuery).toHaveBeenCalled();
    return lspCodeActionQuery.mock.calls.at(-1)![0] as number;
  };

  it("cancels a superseded lookup and asks the new one through the query command", async () => {
    vi.useFakeTimers();
    const first = pending();
    lspCodeActionQuery.mockImplementationOnce(() => first.promise);
    lspCodeActionQuery.mockResolvedValueOnce(queryAnswer([]));
    const view = mount();
    const firstId = await startLookup();
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual([]);
    expect(cancelRequest).not.toHaveBeenCalled();
    view.dispatch({ selection: { anchor: 1 } });
    expect(cancelRequest).toHaveBeenCalledWith(firstId);
    await vi.advanceTimersByTimeAsync(600);
    expect(lspCodeActionQuery).toHaveBeenCalledTimes(2);
    const secondId = lspCodeActionQuery.mock.calls[1]![0] as number;
    expect(secondId).not.toBe(firstId);
    expect(lspCodeActionQuery.mock.calls[1]![3]).toEqual([]);
    first.resolve(queryAnswer([]));
    await Promise.resolve();
  });

  it("cancels the lookup when the document changes", async () => {
    vi.useFakeTimers();
    const first = pending();
    lspCodeActionQuery.mockImplementationOnce(() => first.promise);
    const view = mount();
    const firstId = await startLookup();
    view.dispatch({ changes: { from: 0, insert: "g();" } });
    expect(cancelRequest).toHaveBeenCalledWith(firstId);
    first.resolve(queryAnswer([]));
    await Promise.resolve();
  });

  it("cancels the lookup when the editor is destroyed", async () => {
    vi.useFakeTimers();
    const first = pending();
    lspCodeActionQuery.mockImplementationOnce(() => first.promise);
    const view = mount();
    const firstId = await startLookup();
    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(cancelRequest).toHaveBeenCalledWith(firstId);
    first.resolve(queryAnswer([]));
    await Promise.resolve();
  });

  it("keeps the ⌥↵ and by-kind queries on the cancellable command with their kinds", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(1);\n",
        selection: { anchor: 0 },
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    lspCodeActionQuery.mockResolvedValue(queryAnswer([]));
    await showIntentions(view);
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual([]);
    lspCodeActionQuery.mockClear();
    await runKindAction(view, "refactor", { none: "Nothing", label: "Refactor" });
    expect(lspCodeActionQuery).toHaveBeenCalledTimes(1);
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual(["refactor"]);
  });

  it("filters disabled actions and duplicate line fixes from the query result", async () => {
    vi.useFakeTimers();
    const view = new EditorView({
      state: EditorState.create({
        doc: "val order: Order\n",
        selection: { anchor: 4 },
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    const error: Diagnostic = {
      range: { start: { line: 0, col: 11 }, end: { line: 0, col: 16 } },
      severity: "error",
      message: "Unresolved reference: Order",
      source: "kotlin",
      code: null,
    };
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, [error])));
    const fix = { ...resolved, title: "Create class 'Order'", kind: "quickfix", edit: null };
    const disabled = { ...resolved, title: "Disabled fix", kind: "quickfix", disabledReason: "Not now", edit: null };
    lspCodeActionQuery.mockImplementation(async (_request: number, _doc: number, range: { start: { col: number } }) =>
      queryAnswer(range.start.col === 11 ? [fix] : [fix, disabled]),
    );
    await showIntentions(view);
    const items = (useLspPopup.getState().popup as { items: { label: string }[] }).items;
    expect(items.map((i) => i.label)).toEqual(["Create class 'Order'"]);
    setFileDiagnostics("/p/a.ts", "kotlin", []);
  });
});

describe("indentUnderBrace", () => {
  const text = (s: string) => EditorState.create({ doc: s }).doc;
  it("moves code generated at the brace's column one level in", () => {
    const doc = text("class A : B {\noverride fun f() {\n    g()\n}\n}");
    expect(indentUnderBrace(doc, 2, 4, "    ").map((c) => [doc.lineAt(c.from).number, c.insert])).toEqual([
      [2, "    "],
      [3, "    "],
      [4, "    "],
    ]);
  });
  it("leaves code already indented, or not under a brace", () => {
    expect(indentUnderBrace(text("class A {\n    f()\n}"), 2, 2, "    ")).toEqual([]);
    expect(indentUnderBrace(text("class A:\npass\nx"), 2, 3, "    ")).toEqual([]);
  });
});

describe("quick fixes for overlapping diagnostics", () => {
  const unused: Diagnostic = {
    range: { start: { line: 0, col: 1 }, end: { line: 0, col: 37 } },
    severity: "warning",
    message: "github.com/sergi/go-diff is not used in this module",
    source: "go mod tidy",
    code: null,
    unnecessary: false,
    deprecated: false,
  };
  const upgrade: Diagnostic = {
    ...unused,
    severity: "info",
    message: "github.com/sergi/go-diff can be upgraded",
    source: "upgrade available",
  };
  const remove: CodeAction = {
    ...resolved,
    title: "Remove dependency: github.com/sergi/go-diff",
    kind: "quickfix",
    isPreferred: true,
    diagnostics: [unused],
  };
  const update: CodeAction = {
    ...remove,
    title: "Upgrade to v1.4.0",
    isPreferred: false,
    diagnostics: [upgrade],
  };

  it("keeps only actions for each problem even when another problem's fix is preferred", () => {
    expect(actionsForDiagnostic([remove, update], unused)).toEqual([remove]);
    expect(actionsForDiagnostic([remove, update], upgrade)).toEqual([update]);
    expect(actionsForDiagnostic([remove], upgrade)).toEqual([]);
    expect(actionsForDiagnostic([remove, { ...update, diagnostics: [] }], upgrade)).toEqual([]);
    expect(actionsForDiagnostic([{ ...remove, diagnostics: [unused, upgrade] }], upgrade)).toHaveLength(1);
  });

  it("retains the range fallback only when every action omits diagnostics", () => {
    const actions = [
      { ...remove, diagnostics: [] },
      { ...update, diagnostics: undefined },
    ];
    expect(actionsForDiagnostic(actions, unused)).toEqual(actions);
    expect(actionsForDiagnostic(actions, upgrade)).toEqual(actions);
  });

  it.each([
    { message: "another problem" },
    { range: { ...unused.range, end: { line: 0, col: 38 } } },
    { code: "other" },
    { source: "other" },
  ])("checks diagnostic identity: %j", (over) => {
    const problem = { ...unused, code: "unused" };
    expect(actionsForDiagnostic([{ ...remove, diagnostics: [{ ...problem, ...over }] }], problem)).toEqual([]);
  });

  it.each([unused, upgrade])("uses the matching fix for hover and Apply Quick Fix: $message", async (problem) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: " github.com/sergi/go-diff v1.3.1         ",
        selection: { anchor: 3 },
        extensions: [lspDoc.of({ doc: 1, path: "/p/go.mod", language: "go", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, [problem])));
    const expected = problem === unused ? remove : update;
    lspCodeActions.mockResolvedValue({ status: "ok", data: [remove, update] });
    expect(await quickFixesAt(view, 1, 37, problem)).toEqual([expected]);
    await applyQuickFix(view);
    expect(runInteractiveCodeAction).toHaveBeenCalledWith(1, expected);
  });

  it("prefers a preferred matching fix and preserves empty ranges widened for display", async () => {
    const problem = { ...upgrade, range: { start: { line: 0, col: 2 }, end: { line: 0, col: 2 } } };
    const first = { ...update, diagnostics: [problem] };
    const preferred = { ...first, title: "Preferred upgrade", isPreferred: true };
    const view = new EditorView({
      state: EditorState.create({
        doc: " dependency",
        selection: { anchor: 2 },
        extensions: [lspDoc.of({ doc: 1, path: "/p/go.mod", language: "go", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, [problem])));
    lspCodeActions.mockResolvedValue({ status: "ok", data: [remove, first, preferred] });
    expect(await quickFixesAt(view, 2, 3, problem)).toEqual([preferred, first]);
    await applyQuickFix(view);
    expect(runInteractiveCodeAction).toHaveBeenCalledWith(1, preferred);
  });
});

// #6381: Code Vision's usage counts search the whole project on the same server; while the user
// waits for code actions they give way (`foreground.ts`), but never for background lookups.
describe("code actions the user waits for go before background requests", () => {
  const editor = (doc = "f(1);\n", caret = 0) => {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false })],
      }),
    });
    views.push(view);
    return view;
  };
  const held = () => {
    let release!: () => void;
    const pending = () => new Promise((r) => (release = () => r(queryAnswer([{ ...resolved, edit: null }]))));
    lspCodeActionQuery.mockImplementation(pending);
    lspCodeActions.mockImplementation(
      () => new Promise((r) => (release = () => r({ status: "ok", data: [{ ...resolved, edit: null }] }))),
    );
    return () => release();
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it.each([
    ["⌥↵", (view: EditorView) => showIntentions(view)],
    [
      "a code action by kind",
      (view: EditorView) => runKindAction(view, "refactor", { none: "Nothing", label: "Refactor" }),
    ],
  ])("%s holds background requests back until the server answers", async (_name, run) => {
    const release = held();
    const view = editor();
    const running = run(view);
    await tick();
    expect(lspCodeActionQuery).toHaveBeenCalled();
    expect(inForeground()).toBe(true);
    release();
    await running;
    expect(inForeground()).toBe(false);
  });

  it("Apply Quick Fix holds background requests back while it looks for the fix", async () => {
    const view = editor("f(1);\n", 1);
    const problem: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 4 } },
      severity: "error",
      message: "broken",
      source: "ts",
      code: null,
    };
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, [problem])));
    const release = held();
    const running = applyQuickFix(view);
    await tick();
    expect(inForeground()).toBe(true);
    release();
    await running;
    expect(inForeground()).toBe(false);
  });

  it("an Actions on Save lookup does not hold them back", async () => {
    const release = held();
    const running = applyKindSilently(editor(), "source.fixAll");
    await tick();
    expect(lspCodeActionQuery).toHaveBeenCalled();
    expect(inForeground()).toBe(false);
    release();
    await running;
  });
});

describe("lightbulb red state", () => {
  const warning: Diagnostic = {
    range: { start: { line: 0, col: 7 }, end: { line: 0, col: 9 } },
    severity: "warning",
    message: "`os` imported but unused",
    source: "ruff",
    code: "F401",
  };
  const info: Diagnostic = { ...warning, severity: "info", message: "outdated import", source: "upgrade" };
  const error: Diagnostic = { ...warning, severity: "error", message: "unresolved reference", source: "pyright" };
  const fix = (title: string, diagnostics?: Diagnostic[]): CodeAction => ({
    ...resolved,
    title,
    kind: "quickfix",
    diagnostics,
  });
  const mount = async (problems: Diagnostic[], actions: CodeAction[]) => {
    vi.useFakeTimers();
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "import os\n",
        selection: { anchor: 8 },
        extensions: [
          lspDoc.of({ doc: 1, path: "/p/a.py", language: "python", uiMode: null, readOnly: false }),
          intentionsExtension(),
        ],
      }),
    });
    views.push(view);
    view.dispatch(setDiagnostics(view.state, toLintDiagnostics(view.state.doc, problems)));
    lspCodeActionQuery.mockResolvedValue(queryAnswer(actions));
    view.focus();
    if (!view.hasFocus) throw new Error("the jsdom view did not take focus");
    await vi.advanceTimersByTimeAsync(600);
    for (let i = 0; i < 20; i++) {
      // oxlint-disable-next-line no-await-in-loop -- drain the lookup's promise chain before reading the bulb
      await Promise.resolve();
    }
    return view;
  };
  const redBulb = (view: EditorView) => view.dom.querySelector(".cm-lsp-bulb")!.classList.contains("cm-lsp-bulb-fix");

  it("keeps the bulb ordinary when quick fixes match only warning and info diagnostics", async () => {
    const view = await mount(
      [warning, info, error],
      [fix("Remove unused import", [warning]), fix("Upgrade import", [info])],
    );
    expect(redBulb(view)).toBe(false);
  });

  it("lights the red bulb when one of several quick fixes matches an error diagnostic", async () => {
    const view = await mount(
      [warning, info, error],
      [fix("Remove unused import", [warning]), fix("Upgrade import", [info]), fix("Fix reference", [error])],
    );
    expect(redBulb(view)).toBe(true);
  });

  it("keeps the bulb ordinary when a quick fix declares no diagnostics and the line has no error", async () => {
    const view = await mount([warning], [fix("Local fix")]);
    expect(redBulb(view)).toBe(false);
  });

  it("falls back to an error on the caret line when a quick fix declares no diagnostics", async () => {
    const view = await mount([error], [fix("Local fix")]);
    expect(redBulb(view)).toBe(true);
  });
});
