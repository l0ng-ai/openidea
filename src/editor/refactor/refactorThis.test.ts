import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction, CodeActionQuery } from "@/bindings";

type Result = { status: "ok"; data: unknown } | { status: "error"; error: { kind: string; message: string } };
const ok = (data: unknown): Result => ({ status: "ok", data });
const unavailable: Result = { status: "error", error: { kind: "unavailable", message: "no server" } };

let query: (request: number) => Promise<Result> = async () => ok({ actions: [], advertisedKinds: null });
let prepare: Result = ok(null);
const lspCodeActionQuery = vi.fn(async (request: number, _doc: number, _range: unknown, _only: string[]) =>
  query(request),
);
const lspPrepareRename = vi.fn(async () => prepare);
let onApply: (() => void) | null = null;
// applyCodeAction resolves the picked action, then executes it (interactive command support).
const lspResolveCodeAction = vi.fn(async (_doc: number, action: CodeAction) => ok(action));
const lspExecuteCodeAction = vi.fn(async () => {
  onApply?.();
  return ok([]);
});
const lspCodeActions = vi.fn(async () => ok([]));
const cancelRequest = vi.fn(async () => undefined);
const languages = vi.fn(async () => [{ id: "rust", name: "Rust", lineComment: "//", blockComment: ["/*", "*/"] }]);

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspCodeActionQuery,
      lspPrepareRename,
      lspResolveCodeAction,
      lspExecuteCodeAction,
      lspCodeActions,
      cancelRequest,
      languages,
    },
  };
});
let expression = false;
let candidates: unknown[] = [];
vi.mock("@/editor/structure", () => ({
  structure: {
    support: vi.fn(async () => ({ tree: true, locals: false })),
    expressionAt: vi.fn(async () => ({
      expression: expression ? { kind: "call_expression" } : null,
      exact: expression,
      candidates,
    })),
    identifiers: vi.fn(async () => []),
  },
}));
const showHint = vi.fn();
const pendingDone = vi.fn();
const showPendingHint = vi.fn(() => pendingDone);
vi.mock("@/editor/lsp/hint", () => ({ showHint, showPendingHint }));
const introduceFallback = vi.fn(async () => true);
vi.mock("./introduce", () => ({
  introduceFallback,
  expressionCandidates: (_doc: unknown, at: { candidates?: unknown[] }) => at.candidates ?? [],
}));
const safeDelete = vi.fn();
vi.mock("./safeDelete", () => ({ safeDelete }));
const startHierarchyRefactoring = vi.fn();
vi.mock("./hierarchy", () => ({ startHierarchyRefactoring }));
const startExtractInterface = vi.fn();
vi.mock("./extractInterface", () => ({ EXTRACT_INTERFACE_LANGUAGES: new Set(["java"]), startExtractInterface }));
const canInvertBoolean = vi.fn(() => false);
const invertBoolean = vi.fn();
vi.mock("./invertBoolean", () => ({ canInvertBoolean, invertBoolean }));
const canInlinePythonVariable = vi.fn(() => false);
const pythonInlineFallback = vi.fn(async (_view: EditorView) => false);
vi.mock("./pythonInline", () => ({ canInlinePythonVariable, pythonInlineFallback }));
const canIntroducePythonField = vi.fn(() => false);
vi.mock("./pythonField", () => ({ canIntroducePythonField }));

const { registerAction } = await import("@/platform/actions");
const { classifyAction, kindAdvertised, cannotPerform } = await import("./catalog");
const { refactorThis, requestKind, runRefactoring } = await import("./refactorThis");
const { useLspPopup, closePopup } = await import("@/editor/lsp/popupStore");
const { lspDoc } = await import("@/editor/lsp/lsp");
const { inplaceRenameExtension, inplaceSession } = await import("@/editor/lsp/inplaceRename");
const { temporaryHighlights } = await import("@/editor/lsp/tempHighlight");
const { inForeground } = await import("@/editor/lsp/foreground");

const action = (title: string, kind: string, disabledReason: string | null = null): CodeAction => ({
  title,
  kind,
  isPreferred: false,
  disabledReason,
  edit: null,
  command: null,
  data: null,
  server: 1,
});
const answer =
  (actions: CodeAction[], advertisedKinds: string[] | null = null) =>
  async () =>
    ok({ actions, advertisedKinds } satisfies CodeActionQuery);

let view: EditorView | null = null;
const views: EditorView[] = [];
function editor(text = "fn main() { let total = price * 2; }", language = "rust", caretAt = "price", readOnly = false) {
  const at = text.indexOf(caretAt);
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: { anchor: at >= 0 ? at + 1 : 0 },
      extensions: [
        lspDoc.of({
          doc: 1,
          path: `/p/a.${language === "java" ? "java" : "rs"}`,
          language,
          uiMode: null,
          readOnly,
        }),
        inplaceRenameExtension(),
      ],
    }),
  });
  views.push(view);
  return view;
}
const labels = () => {
  const p = useLspPopup.getState().popup;
  return p?.kind === "list" ? p.items.map((i) => i.label) : null;
};

beforeEach(() => {
  query = answer([]);
  prepare = ok(null);
  expression = false;
  candidates = [];
  onApply = null;
  canInvertBoolean.mockReturnValue(false);
  canInlinePythonVariable.mockReturnValue(false);
  pythonInlineFallback.mockResolvedValue(false);
  canIntroducePythonField.mockReturnValue(false);
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  view = null;
  closePopup();
  vi.clearAllMocks();
});

describe("catalog", () => {
  it("maps server kinds and titles to IDEA refactorings", () => {
    const c = (title: string, kind: string | null) => classifyAction({ title, kind });
    expect(c("Extract to function in module scope", "refactor.extract.function")).toBe("extractMethod");
    expect(c("Extract into function", "refactor.extract")).toBe("extractMethod");
    expect(c("Extract into variable", "refactor.extract")).toBe("extractVariable");
    expect(c("Extract to constant in enclosing scope", "refactor.extract.constant")).toBe("extractVariable");
    expect(c("Extract to constant in module scope", "refactor.extract.constant")).toBe("extractConstant");
    expect(c("Extract field", "refactor.extract.field")).toBe("extractField");
    expect(c("Introduce parameter", "refactor.extract.parameter")).toBe("extractParameter");
    expect(c("Inline variable", "refactor.inline")).toBe("inline");
    expect(c("Move to a new file", "refactor.move.newFile")).toBe("move");
    expect(c("Change signature", "refactor.changeSignature")).toBe("changeSignature");
    expect(c("Convert parameters to destructured object", "refactor.rewrite.parameters.toDestructured")).toBeNull();
    expect(c("Extract type alias", "refactor.extract.type")).toBeNull();
    expect(c("Extract to type alias", "refactor.extract.type")).toBe("extractTypeAlias");
    expect(c("Extract to typedef", "refactor.extract.typedef")).toBe("extractTypeAlias");
    expect(c("Extract to interface", "refactor.extract.interface")).toBe("extractInterface");
    expect(c("Extract to interface", "refactor")).toBe("extractInterface");
    expect(c("Remove unused", "quickfix")).toBeNull();
    // typescript-language-server reports plain `refactor` for everything.
    expect(c("Extract to inner function in function 'formatMoney'", "refactor")).toBe("extractMethod");
    expect(c("Extract to constant in enclosing scope", "refactor")).toBe("extractVariable");
    expect(c("Extract to type alias", "refactor")).toBe("extractTypeAlias");
    expect(c("Extract type as type alias", "refactor.extract")).toBeNull();
    expect(c("Extract struct from enum variant", "refactor.extract")).toBeNull();
    expect(c("Move to a new file", "refactor")).toBe("move");
    expect(c("Inline variable", "refactor")).toBe("inline");
    expect(c("Convert to template string", "refactor")).toBeNull();
    // pylsp-rope (Python).
    expect(c("Extract method including similar statements", "refactor.extract")).toBe("extractMethod");
    expect(c("Extract global method", "refactor.extract")).toBeNull();
    expect(c("Extract variable", "refactor.extract")).toBe("extractVariable");
    expect(c("Extract global variable including similar statements", "refactor.extract")).toBe("extractConstant");
    expect(c("Inline method/variable/parameter", "refactor.inline")).toBe("inline");
    expect(c("Introduce parameter", "refactor")).toBe("extractParameter");
    expect(c("To method object", "refactor.rewrite")).toBeNull();
    expect(c("Convert local variable to field", "refactor.rewrite")).toBe("extractField");
  });

  it("maps java-analyzer's localized extract kinds by the stable suffix", () => {
    const c = (title: string, kind: string | null) => classifyAction({ title, kind });
    // java-analyzer localizes titles (zh here); the `refactor.extract.<id>` kind is not.
    expect(c("提取为局部变量", "refactor.extract.variable")).toBe("extractVariable");
    expect(c("提取为方法", "refactor.extract.method")).toBe("extractMethod");
    expect(c("提取为字段", "refactor.extract.field")).toBe("extractField");
    expect(c("提取为常量", "refactor.extract.constant")).toBe("extractConstant");
    // Extract Interface keeps its own flow: the kind alone doesn't claim it.
    expect(c("Extract interface...", "refactor.extract.interface")).toBeNull();
    // A bare kind still uses the title, as before.
    expect(c("提取为局部变量", "refactor.extract")).toBeNull();
  });

  it.each([
    ["提取为局部变量", "extract_variable", "extractVariable"],
    ["提取为常量", "extract_constant", "extractConstant"],
    ["提取为字段", "extract_field", "extractField"],
    ["提取为方法", "extract_method", "extractMethod"],
    ["引入形参 `text`", "introduce_parameter", "extractParameter"],
  ])("maps java-analyzer's %s with a bare extract kind by its resolve id", (title, id, expected) => {
    expect(classifyAction({ title, kind: "refactor.extract", data: { id } })).toBe(expected);
  });

  it("ignores unknown ids and preserves more specific kinds", () => {
    const data = { id: "extract_constant" };
    expect(classifyAction({ title: "Fix", kind: "quickfix", data })).toBeNull();
    expect(classifyAction({ title: "Extract", kind: "refactor.extract.variable", data })).toBe("extractVariable");
    expect(classifyAction({ title: "Extract method", kind: "refactor.extract", data: { id: 1 } })).toBe(
      "extractMethod",
    );
  });

  it("knows which kinds an advertised list can produce", () => {
    expect(kindAdvertised(null, "refactor.move")).toBe(true);
    expect(kindAdvertised(["quickfix", "refactor.extract"], "refactor.move")).toBe(false);
    expect(kindAdvertised(["", "quickfix"], "refactor.move")).toBe(false);
    expect(kindAdvertised(["refactor"], "refactor.move")).toBe(true);
    expect(kindAdvertised(["refactor.move.newFile"], "refactor.move")).toBe(true);
  });

  it("formats IDEA's hint", () => {
    expect(cannotPerform("Caret should be on a symbol.")).toBe(
      "Cannot perform refactoring. Caret should be on a symbol",
    );
  });
});

describe("Refactor This", () => {
  it("lists applicable refactorings in menu order and groups extraction actions", async () => {
    prepare = ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } });
    query = answer([
      action("Inline variable", "refactor.inline"),
      action("Extract into variable", "refactor.extract"),
      action("Convert to raw string", "refactor.rewrite"),
      action("Extract into function", "refactor.extract", "Can't extract here"),
    ]);
    await refactorThis(editor(), vi.fn());
    expect(labels()).toEqual(["Rename…", "Introduce Variable…", "Inline…", "Safe Delete…", "Convert to raw string"]);
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind === "list" && popup.items[1]?.section?.label).toBe("Extract/Introduce");
    // IDEA's numbered list: 1-9 run a row directly.
    expect((useLspPopup.getState().popup as { numbered?: boolean }).numbered).toBe(true);
    expect(lspCodeActionQuery).toHaveBeenCalledOnce();
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual(["refactor"]);
  });

  it("offers Extract Interface, Pull Members Up and Push Members Down in Java files, after IDEA's other refactorings", async () => {
    query = answer([action("Convert to switch expression", "refactor.rewrite")]);
    const v = editor("class Dog extends Animal { int price; }", "java");
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual([
      "Extract Interface…",
      "Pull Members Up…",
      "Push Members Down…",
      "Convert to switch expression",
    ]);
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Push Members Down…")!.run();
    expect(startHierarchyRefactoring).toHaveBeenCalledWith(v, "pushDown");
    items.find((i) => i.label === "Extract Interface…")!.run();
    expect(startExtractInterface).toHaveBeenCalledWith(v);
    closePopup();
    v.destroy();
    // Other languages have no server for them; nor does Java while its server is down.
    await refactorThis(editor(), vi.fn());
    expect(labels()).not.toContain("Pull Members Up…");
    expect(labels()).not.toContain("Extract Interface…");
    query = async () => unavailable;
    await refactorThis(editor("class Dog {}", "java"), vi.fn());
    expect(labels()).toEqual(["Nothing here"]);
  });

  it("runs the mapped server action, Rename and Safe Delete", async () => {
    prepare = ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } });
    query = answer([action("Inline variable", "refactor.inline")]);
    const rename = vi.fn();
    const v = editor();
    await refactorThis(v, rename);
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Inline…")!.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    items.find((i) => i.label === "Rename…")!.run();
    expect(rename).toHaveBeenCalledWith(v);
    items.find((i) => i.label === "Safe Delete…")!.run();
    expect(safeDelete).toHaveBeenCalledWith(v);
  });

  it("offers Invert Boolean in IDEA order when a boolean target is at the caret and runs it locally", async () => {
    canInvertBoolean.mockReturnValue(true);
    prepare = ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } });
    query = answer([action("Inline variable", "refactor.inline")]);
    const v = editor("flag = True", "python");
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual(["Rename…", "Change Signature…", "Inline…", "Safe Delete…", "Invert Boolean…"]);
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Invert Boolean…")!.run();
    expect(invertBoolean).toHaveBeenCalledWith(v);
    expect(canInvertBoolean).toHaveBeenCalledWith(v);
  });

  it("offers Python Introduce Field when the server is usable without actions and runs the fallback", async () => {
    canIntroducePythonField.mockReturnValue(true);
    expression = true;
    query = answer([]);
    const v = editor("class A:\n    def f(self):\n        return price * 2", "python");
    await refactorThis(v, vi.fn());
    expect(labels()).toContain("Introduce Field…");
    expect(canIntroducePythonField).toHaveBeenCalledWith(v);
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Introduce Field…")!.run();
    await vi.waitFor(() => expect(introduceFallback).toHaveBeenCalledWith(v, "field", "empty"));
  });

  it("lets a server-provided Extract Field action win over the Python field fallback", async () => {
    canIntroducePythonField.mockReturnValue(true);
    query = answer([action("Extract field", "refactor.extract.field")]);
    const text = "class A:\n    def f(self):\n        return price * 2";
    const v = editor(text, "python");
    const from = text.indexOf("price");
    v.dispatch({ selection: { anchor: from, head: from + 5 } });
    await refactorThis(v, vi.fn());
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Introduce Field…")!.run();
    await vi.waitFor(() => expect(lspExecuteCodeAction).toHaveBeenCalledOnce());
    expect(introduceFallback).not.toHaveBeenCalled();
  });

  it("offers Python Introduce Field only in Python files", async () => {
    canIntroducePythonField.mockReturnValue(true);
    await refactorThis(editor(), vi.fn());
    expect(labels()).not.toContain("Introduce Field…");
    expect(canIntroducePythonField).not.toHaveBeenCalled();
  });

  it("offers the syntax-based Introduce Variable / Constant when the server is down and an expression is there", async () => {
    query = async () => unavailable;
    expression = true;
    await refactorThis(editor(), vi.fn());
    expect(labels()).toEqual(["Introduce Variable…", "Introduce Constant…"]);
  });

  it("offers Inline in IDEA order when the Python server has no inline action and runs the fallback", async () => {
    canInlinePythonVariable.mockReturnValue(true);
    prepare = ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } });
    query = answer([]);
    const v = editor("value = 1\nprint(value)", "python", "value");
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual(["Rename…", "Change Signature…", "Inline…", "Safe Delete…"]);
    expect(canInlinePythonVariable).toHaveBeenCalledWith(v);
    const items = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    items.find((i) => i.label === "Inline…")!.run();
    expect(pythonInlineFallback).toHaveBeenCalledWith(v);

    // A server rope action still wins over the fallback.
    closePopup();
    pythonInlineFallback.mockClear();
    query = answer([action("Inline variable", "refactor.inline")]);
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual(["Rename…", "Change Signature…", "Inline…", "Safe Delete…"]);
    const serverItems = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    serverItems.find((i) => i.label === "Inline…")!.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(pythonInlineFallback).not.toHaveBeenCalled();

    // The server being down does not hide the fallback (no server means no Rename/Safe Delete either).
    closePopup();
    pythonInlineFallback.mockClear();
    query = async () => unavailable;
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual(["Inline…"]);
    const downItems = (useLspPopup.getState().popup as { items: { label: string; run: () => void }[] }).items;
    downItems.find((i) => i.label === "Inline…")!.run();
    expect(pythonInlineFallback).toHaveBeenCalledWith(v);
  });

  it("says so when nothing applies", async () => {
    const v = editor();
    await refactorThis(v, vi.fn());
    expect(labels()).toEqual(["Nothing here"]);
    const popup = useLspPopup.getState().popup as { items: { disabled?: string | null }[] };
    expect(popup.items[0]!.disabled).toBeTruthy();
    expect(showHint).not.toHaveBeenCalled();
  });

  it("lets background requests give way while it asks the server", async () => {
    let release: (r: Result) => void = () => {};
    query = () => new Promise((r) => (release = r));
    const running = refactorThis(editor(), vi.fn());
    await new Promise((r) => setTimeout(r, 0));
    expect(inForeground()).toBe(true);
    release(ok({ actions: [action("Inline variable", "refactor.inline")], advertisedKinds: null }));
    await running;
    expect(inForeground()).toBe(false);
  });

  it("cancels a superseded query and drops answers after the caret moved", async () => {
    let release: (r: Result) => void = () => {};
    query = (_request) => new Promise((r) => (release = r)).then((x) => x as Result);
    const v = editor();
    const first = refactorThis(v, vi.fn());
    await new Promise((r) => setTimeout(r, 0));
    const firstId = lspCodeActionQuery.mock.calls[0]![0];
    const releaseFirst = release;
    query = answer([action("Inline variable", "refactor.inline")]);
    v.dispatch({ selection: { anchor: 2 } });
    const second = refactorThis(v, vi.fn());
    expect(cancelRequest).toHaveBeenCalledWith(firstId);
    releaseFirst({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
    await Promise.all([first, second]);
    expect(labels()).toEqual(["Inline…"]);

    closePopup();
    let late: (r: Result) => void = () => {};
    query = () => new Promise((r) => (late = r));
    const third = refactorThis(v, vi.fn());
    await new Promise((r) => setTimeout(r, 0));
    v.dispatch({ selection: { anchor: 5 } });
    late(ok({ actions: [action("Inline variable", "refactor.inline")], advertisedKinds: null }));
    await third;
    expect(useLspPopup.getState().popup).toBeNull();
  });
});

describe("Refactor menu actions", () => {
  // #6381: on a busy server (jdtls searching usages for Code Vision) the answer can take seconds.
  it("say they are waiting, and let background requests give way until the server answers", async () => {
    let release: (r: Result) => void = () => {};
    query = () => new Promise((r) => (release = r));
    const v = editor();
    const running = runRefactoring(v, "inline");
    await new Promise((r) => setTimeout(r, 0));
    expect(showPendingHint).toHaveBeenCalledWith(v, "Looking for refactorings…");
    expect(inForeground()).toBe(true);
    expect(pendingDone).not.toHaveBeenCalled();
    release(ok({ actions: [action("Inline variable", "refactor.inline")], advertisedKinds: null }));
    await running;
    expect(inForeground()).toBe(false);
    expect(pendingDone).toHaveBeenCalled();
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
  });

  it("apply the single matching action, or offer a choice", async () => {
    query = answer([action("Move to a new file", "refactor.move.newFile")]);
    await runRefactoring(editor(), "move");
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual(["refactor.move"]);

    closePopup();
    query = answer([action("Inline variable", "refactor.inline"), action("Inline call", "refactor.inline.call")]);
    await runRefactoring(view!, "inline");
    expect(labels()).toEqual(["Inline variable", "Inline call"]);
  });

  it("move the requests of a .http file with its own dialog, without a language server", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "http.moveRequests", title: "Move HTTP Requests…", run });
    await runRefactoring(editor("GET /price\n", "http"), "move");
    off();
    expect(run).toHaveBeenCalledOnce();
    expect(lspCodeActionQuery).not.toHaveBeenCalled();
  });

  it("say the server doesn't support it when its advertised kinds can't produce it", async () => {
    query = answer([], ["quickfix", "refactor.extract", "refactor.inline"]);
    const v = editor();
    await runRefactoring(v, "move");
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring. The language server for Rust doesn't support Move",
    );
  });

  it("give IDEA's caret reason, the server's disabled reason, or the missing server", async () => {
    const v = editor();
    await runRefactoring(v, "inline");
    expect(showHint).toHaveBeenLastCalledWith(
      v,
      "Cannot perform refactoring. Caret should be positioned at the name of the element to be refactored",
    );
    query = answer([action("Extract into function", "refactor.extract", "Selection is not a statement")]);
    await runRefactoring(v, "extractMethod");
    expect(showHint).toHaveBeenLastCalledWith(v, "Cannot perform refactoring. Selection is not a statement");
    query = async () => unavailable;
    await runRefactoring(v, "changeSignature");
    expect(showHint).toHaveBeenLastCalledWith(v, "Cannot perform refactoring. No language server for Rust is running");
  });

  it("offer to install pylsp-rope when a Python refactoring it provides finds nothing", async () => {
    const prompt = vi.fn();
    const dispose = registerAction({
      id: "tools.promptInstall",
      title: "Install Missing Tool",
      run: ({ arg }) => prompt(arg),
    });
    try {
      const py = editor("total = price * 2", "python");
      const call = editor("def helper():\n    pass\nprint(helper())", "python", "helper()");
      await runRefactoring(py, "extractMethod");
      // A function call is not an inlineable variable: the fallback declines and the prompt remains.
      await runRefactoring(call, "inline");
      await runRefactoring(py, "extractParameter");
      expect(prompt.mock.calls.map((c) => c[0])).toEqual([
        { name: "pylsp", refactoring: "Extract Method" },
        { name: "pylsp", refactoring: "Inline" },
        { name: "pylsp", refactoring: "Introduce Parameter" },
      ]);
      prompt.mockClear();
      // Not a rope refactoring, another language, or the server already offers it.
      await runRefactoring(py, "move");
      await runRefactoring(editor(), "extractMethod");
      query = answer([action("Extract method", "refactor.extract")]);
      await runRefactoring(editor("total = price * 2", "python"), "extractMethod");
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("falls back to Python Inline Variable when the server is down, fails, or has no inline action", async () => {
    const prompt = vi.fn();
    const dispose = registerAction({
      id: "tools.promptInstall",
      title: "Install Missing Tool",
      run: ({ arg }) => prompt(arg),
    });
    try {
      pythonInlineFallback.mockResolvedValueOnce(true);
      query = async () => unavailable;
      const down = editor("value = 1\nprint(value)", "python", "value");
      await runRefactoring(down, "inline");
      expect(pythonInlineFallback).toHaveBeenCalledWith(down);
      expect(prompt).not.toHaveBeenCalled();
      expect(showHint).not.toHaveBeenCalled();

      pythonInlineFallback.mockClear();
      pythonInlineFallback.mockResolvedValueOnce(true);
      query = answer([]);
      const empty = editor("value = 1\nprint(value)", "python", "value");
      await runRefactoring(empty, "inline");
      expect(pythonInlineFallback).toHaveBeenCalledWith(empty);
      expect(prompt).not.toHaveBeenCalled();
      expect(showHint).not.toHaveBeenCalled();

      pythonInlineFallback.mockClear();
      pythonInlineFallback.mockResolvedValueOnce(true);
      query = async () => ({ status: "error", error: { kind: "internal", message: "boom" } });
      const failed = editor("value = 1\nprint(value)", "python", "value");
      await runRefactoring(failed, "inline");
      expect(pythonInlineFallback).toHaveBeenCalledWith(failed);
      expect(prompt).not.toHaveBeenCalled();
      expect(showHint).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("runs Python Inline fallback even when the server answered with other refactorings only", async () => {
    query = answer([action("Extract method", "refactor.extract")]);
    pythonInlineFallback.mockResolvedValueOnce(true);
    const v = editor("value = 1\nprint(value)", "python", "value");
    await runRefactoring(v, "inline");
    expect(pythonInlineFallback).toHaveBeenCalledWith(v);
    expect(lspExecuteCodeAction).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
  });

  it("prefers the server's Inline action over the Python fallback", async () => {
    query = answer([action("Inline method/variable/parameter", "refactor.inline")]);
    const v = editor("value = 1\nprint(value)", "python", "value");
    await runRefactoring(v, "inline");
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(pythonInlineFallback).not.toHaveBeenCalled();
  });

  it("does not ask the server or run the Python fallback in a read-only document", async () => {
    const v = editor("value = 1\nprint(value)", "python", "value", true);
    await runRefactoring(v, "inline");
    expect(showHint).toHaveBeenCalledWith(v, cannotPerform("The file is read-only"));
    expect(lspCodeActionQuery).not.toHaveBeenCalled();
    expect(pythonInlineFallback).not.toHaveBeenCalled();
  });

  it("run Invert Boolean locally without asking the language server", async () => {
    const v = editor("flag = True", "python");
    await runRefactoring(v, "invertBoolean");
    expect(invertBoolean).toHaveBeenCalledWith(v);
    expect(lspCodeActionQuery).not.toHaveBeenCalled();
    expect(showPendingHint).not.toHaveBeenCalled();
    expect(showHint).not.toHaveBeenCalled();
  });

  it("Introduce Variable falls back to the syntax refactoring", async () => {
    query = async () => unavailable;
    const v = editor();
    await runRefactoring(v, "extractVariable");
    expect(introduceFallback).toHaveBeenCalledWith(v, "variable", "notReady");
    expect(showHint).not.toHaveBeenCalled();
  });

  it("resolves the localized Java constant action for the selected string literal", async () => {
    const text = 'return indicator.getProjectId() + "|" + indicator.getPackageId();';
    const v = editor(text, "java");
    const from = text.indexOf('"|"');
    v.dispatch({ selection: { anchor: from, head: from + 3 } });
    const lazy = (title: string, id: string) =>
      ({ ...action(title, "refactor.extract"), data: { id, label: title } }) as unknown as CodeAction;
    const constant = lazy("提取为常量", "extract_constant");
    query = answer([lazy("提取为局部变量", "extract_variable"), constant]);
    onApply = () => v.dispatch({ changes: { from, to: from + 3, insert: "EXTRACTED" } });
    await runRefactoring(v, "extractConstant");
    expect(lspResolveCodeAction).toHaveBeenCalledWith(1, constant);
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(introduceFallback).not.toHaveBeenCalled();
  });

  it("Introduce Variable builds the variable itself when the server offers only Extract constant", async () => {
    query = answer([action("Extract constant", "refactor.extract.constant")]);
    const v = editor();
    await runRefactoring(v, "extractVariable");
    expect(introduceFallback).toHaveBeenCalledWith(v, "variable", "otherKind");
  });

  it("never fall back to unrelated code actions", async () => {
    const v = editor();
    await runRefactoring(v, "extractField");
    expect(lspCodeActions).not.toHaveBeenCalled();
    expect(introduceFallback).not.toHaveBeenCalled();
    expect(showHint).toHaveBeenLastCalledWith(
      v,
      "Cannot perform refactoring. Caret should be inside an expression in a class",
    );
  });

  it("runs Python Introduce Field locally when no language server is running", async () => {
    query = async () => unavailable;
    const v = editor("class A:\n    def f(self):\n        return price * 2", "python");
    await runRefactoring(v, "extractField");
    expect(introduceFallback).toHaveBeenCalledWith(v, "field", "notReady");
    expect(showHint).not.toHaveBeenCalled();
  });

  it("does not offer to install pylsp for Python Introduce Field", async () => {
    const prompt = vi.fn();
    const dispose = registerAction({
      id: "tools.promptInstall",
      title: "Install Missing Tool",
      run: ({ arg }) => prompt(arg),
    });
    try {
      introduceFallback.mockImplementationOnce(async () => false);
      query = async () => unavailable;
      const py = editor("class A:\n    def f(self):\n        return price * 2", "python");
      await runRefactoring(py, "extractField");
      expect(introduceFallback).toHaveBeenCalledWith(py, "field", "notReady");
      expect(prompt).not.toHaveBeenCalled();
      expect(showHint).toHaveBeenLastCalledWith(
        py,
        "Cannot perform refactoring. No language server for Python is running",
      );
    } finally {
      dispose();
    }
  });

  it("runs pylsp-rope's Convert local variable to field and renames the field, not self", async () => {
    const text = "class A:\n    def f(self):\n        price = 10\n        return price * 2";
    const v = editor(text, "python", "price");
    const from = text.indexOf("price");
    const use = text.lastIndexOf("price");
    v.dispatch({ selection: { anchor: from, head: from + 5 } });
    query = answer([action("Convert local variable to field", "refactor.rewrite")]);
    onApply = () =>
      v.dispatch({
        changes: [
          { from, to: from + 5, insert: "self.price" },
          { from: use, to: use + 5, insert: "self.price" },
        ],
      });
    await runRefactoring(v, "extractField");
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(v.state.doc.toString()).toBe(
      "class A:\n    def f(self):\n        self.price = 10\n        return self.price * 2",
    );
    await vi.waitFor(() => expect(inplaceSession(v.state)).not.toBeNull());
    const session = inplaceSession(v.state)!;
    expect(session.oldName).toBe("price");
    const spans = [session.primary, ...session.others];
    expect(spans.map((s) => v.state.sliceDoc(s.from, s.to))).toEqual(["price", "price"]);
  });

  it("starts the rename on the field after rope converts a single local variable", async () => {
    const text = "class A:\n    def f(self):\n        price = 10";
    const v = editor(text, "python", "price");
    const from = text.indexOf("price");
    v.dispatch({ selection: { anchor: from, head: from + 5 } });
    query = answer([action("Convert local variable to field", "refactor.rewrite")]);
    onApply = () => v.dispatch({ changes: [{ from, to: from + 5, insert: "self.price" }] });
    await runRefactoring(v, "extractField");
    expect(lspExecuteCodeAction).toHaveBeenCalledOnce();
    expect(v.state.doc.toString()).toBe("class A:\n    def f(self):\n        self.price = 10");
    await vi.waitFor(() => expect(inplaceSession(v.state)).not.toBeNull());
    const session = inplaceSession(v.state)!;
    expect(session.oldName).toBe("price");
    expect(session.others).toHaveLength(0);
    expect(v.state.sliceDoc(session.primary.from, session.primary.to)).toBe("price");
  });

  it("offers pylsp-rope's Convert local variable to field as Introduce Field in Refactor This", async () => {
    prepare = ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } });
    query = answer([action("Convert local variable to field", "refactor.rewrite")]);
    const v = editor("class A:\n    def f(self):\n        price = 10\n        return price * 2", "python");
    await refactorThis(v, vi.fn());
    expect(labels()).toContain("Introduce Field…");
    expect(labels()).not.toContain("Convert local variable to field");
  });

  it("with only a caret, choose the expression first (highlighted while choosing) and ask the server for it", async () => {
    const text = "fn main() { let total = price * 2; }";
    const node = (t: string) => {
      const from = text.indexOf(t);
      return {
        kind: "e",
        range: { start: { line: 0, col: from }, end: { line: 0, col: from + t.length } },
        error: false,
        missing: false,
      };
    };
    candidates = [node("price"), node("price * 2")];
    const v = editor(text);
    await runRefactoring(v, "extractVariable");
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind === "list" && popup.title).toBe("Expressions");
    expect(labels()).toEqual(["price", "price * 2"]);
    expect(lspCodeActionQuery).not.toHaveBeenCalled();
    if (popup?.kind !== "list") return;
    popup.items[1]!.onActive!();
    expect(temporaryHighlights(v)).toEqual([{ from: text.indexOf("price"), to: text.indexOf("2") + 1 }]);

    query = answer([action("Extract into variable", "refactor.extract")]);
    closePopup();
    expect(temporaryHighlights(v)).toEqual([]);
    popup.items[1]!.run();
    await vi.waitFor(() => expect(lspCodeActionQuery).toHaveBeenCalledOnce());
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe("price * 2");
    expect(lspCodeActionQuery.mock.calls[0]![2]).toEqual((candidates[1] as { range: unknown }).range);
  });

  it("offer IDEA's occurrences choice when the server has both variants", async () => {
    const text = "fn f() { g(price); h(price); }";
    const v = editor(text);
    v.dispatch({ selection: { anchor: text.indexOf("price"), head: text.indexOf("price") + 5 } });
    query = answer([
      action("Extract to local variable", "refactor.extract.variable"),
      action("Extract to local variable (replace all occurrences)", "refactor.extract.variable"),
    ]);
    await runRefactoring(v, "extractVariable");
    expect(labels()).toEqual(["Replace this occurrence only", "Replace all 2 occurrences"]);
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "list") return;
    popup.items[1]!.onActive!();
    expect(temporaryHighlights(v)).toHaveLength(2);
  });

  it("run tsserver's Extract to type alias / interface in TypeScript and rename the new type", async () => {
    const text = "function f(p: { a: string }) {}";
    const literal = "{ a: string }";
    const v = editor(text, "typescript");
    v.dispatch({ selection: { anchor: text.indexOf(literal), head: text.indexOf(literal) + literal.length } });
    query = answer([
      action("Extract to interface", "refactor.extract.interface"),
      action("Extract to type alias", "refactor.extract.type"),
    ]);
    onApply = () =>
      v.dispatch({
        changes: [
          { from: 0, insert: "type NewType = { a: string };\n\n" },
          { from: text.indexOf(literal), to: text.indexOf(literal) + literal.length, insert: "NewType" },
        ],
      });
    await runRefactoring(v, "extractTypeAlias");
    expect(lspCodeActionQuery.mock.calls[0]![3]).toEqual(["refactor"]);
    expect(lspResolveCodeAction.mock.calls[0]![1].title).toBe("Extract to type alias");
    await vi.waitFor(() => expect(inplaceSession(v.state)).not.toBeNull());
    expect(inplaceSession(v.state)!.oldName).toBe("NewType");

    lspResolveCodeAction.mockClear();
    onApply = null;
    const w = editor(text, "typescriptreact");
    w.dispatch({ selection: { anchor: text.indexOf(literal), head: text.indexOf(literal) + literal.length } });
    await runRefactoring(w, "extractInterface");
    expect(lspResolveCodeAction.mock.calls[0]![1].title).toBe("Extract to interface");
    expect(startExtractInterface).not.toHaveBeenCalled();
  });

  it("say why when tsserver offers no type extraction, and keep Extract Interface on Java's dialog", async () => {
    query = answer([action("Extract to constant in enclosing scope", "refactor.extract.constant")]);
    const ts = editor("const x = 1;", "typescript");
    await runRefactoring(ts, "extractTypeAlias");
    expect(showHint).toHaveBeenLastCalledWith(ts, "Cannot perform refactoring. Selected block should represent a type");
    await runRefactoring(ts, "extractInterface");
    expect(showHint).toHaveBeenLastCalledWith(
      ts,
      "Cannot perform refactoring. Selected block should represent an object type",
    );
    expect(lspExecuteCodeAction).not.toHaveBeenCalled();

    const rs = editor();
    await runRefactoring(rs, "extractTypeAlias");
    expect(showHint).toHaveBeenLastCalledWith(
      rs,
      "Cannot perform refactoring. Extract Type Alias is not supported for Rust",
    );
    await runRefactoring(rs, "extractInterface");
    expect(showHint).toHaveBeenLastCalledWith(
      rs,
      "Cannot perform refactoring. Extract Interface is not supported for Rust",
    );

    lspCodeActionQuery.mockClear();
    await runRefactoring(editor("class A {}", "java"), "extractInterface");
    expect(startExtractInterface).toHaveBeenCalledOnce();
    expect(lspCodeActionQuery).not.toHaveBeenCalled();
  });

  it("rename the introduced name in place after the server's edit", async () => {
    const text = "fn main() { let total = price * 2; }";
    const v = editor(text);
    v.dispatch({ selection: { anchor: text.indexOf("price"), head: text.indexOf("2") + 1 } });
    query = answer([action("Extract into variable", "refactor.extract")]);
    onApply = () =>
      v.dispatch({
        changes: [
          { from: text.indexOf("let total"), insert: "let var_name = price * 2;\n    " },
          { from: text.indexOf("price"), to: text.indexOf("2") + 1, insert: "var_name" },
        ],
      });
    await runRefactoring(v, "extractVariable");
    await vi.waitFor(() => expect(inplaceSession(v.state)).not.toBeNull());
    const session = inplaceSession(v.state)!;
    expect(session.oldName).toBe("var_name");
    expect(session.others).toHaveLength(1);
  });
});

describe("requested code action kind", () => {
  it("asks typescript-language-server and clangd for all refactorings, other servers for the kind", () => {
    expect(requestKind("refactor.extract", "typescript")).toBe("refactor");
    expect(requestKind("refactor.extract", "javascriptreact")).toBe("refactor");
    expect(requestKind("refactor.extract", "c")).toBe("refactor");
    expect(requestKind("refactor.extract", "cpp")).toBe("refactor");
    expect(requestKind("refactor.extract", "java")).toBe("refactor.extract");
    expect(requestKind("source.organizeImports", "typescript")).toBe("source.organizeImports");
  });
});
