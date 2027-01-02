import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction } from "@/bindings";
import { executeAction, getAction } from "@/platform/actions";
import { evaluateWhen, getContext, setContext, useContextKeys } from "@/platform/context";
import { _setFocusedCellEditor } from "@/editor/api";
import { registerLspActions } from "./actions";
import { registerInlineCompletionActions } from "./inlineCompletion";
import { editorController, useEditorStatus, useTabs } from "@/editor/core/controller";
import { initialTabsState } from "@/editor/core/model/tabs";
import { formatAsFile } from "./format";
import { lspDoc } from "./lsp";

const { formatDocument, showIntentions, runKindAction, refactorThis, requestInline, showHint } = vi.hoisted(() => ({
  formatDocument: vi.fn(),
  showIntentions: vi.fn(),
  runKindAction: vi.fn<typeof import("./intentions").runKindAction>(),
  refactorThis: vi.fn(),
  requestInline: vi.fn(),
  showHint: vi.fn(),
}));
vi.mock("./format", async (original) => ({
  ...(await original<typeof import("./format")>()),
  formatDocument,
  // Reformat Code's scope is covered in format tests; here only its target matters.
  reformatCode: (view: unknown) => formatDocument(view, { explicit: true }),
}));
vi.mock("./intentions", async (original) => ({
  ...(await original<typeof import("./intentions")>()),
  showIntentions,
  runKindAction,
}));
vi.mock("@/editor/refactor", async (original) => ({
  ...(await original<typeof import("@/editor/refactor")>()),
  refactorThis,
}));
vi.mock("./inlineCompletion", async (original) => ({
  ...(await original<typeof import("./inlineCompletion")>()),
  requestInline,
}));
vi.mock("./hint", async (original) => ({
  ...(await original<typeof import("./hint")>()),
  showHint,
}));

const ctrl = editorController();
let dispose: () => void;
beforeAll(() => {
  const lsp = registerLspActions();
  const inline = registerInlineCompletionActions();
  dispose = () => {
    inline();
    lsp();
  };
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  dispose();
});
afterEach(() => {
  useTabs.setState(initialTabsState(), true);
  useEditorStatus.setState({ status: null });
  useContextKeys.setState({}, true);
  _setFocusedCellEditor(null);
  vi.clearAllMocks();
});

it("registers External Documentation next to Quick Documentation", () => {
  expect(getAction("code.externalDocumentation")).toMatchObject({
    title: "External Documentation",
    category: "Code",
  });
  expect(getAction("code.externalDocumentation")?.keywords).toContain("shift+f1");
});

it("offers Rearrange Code for Java documents", () => {
  const when = getAction("code.rearrange")?.when;
  expect(when).toContain("editorLangId == java");
  expect(evaluateWhen(when, { textEditorActive: true, editorFocus: true, editorLangId: "java" })).toBe(true);
  expect(evaluateWhen(when, { textEditorActive: true, editorFocus: true, editorLangId: "kotlin" })).toBe(false);
});

/** Mounts the text editor of an open tab (a background text tab, as in a split with a notebook). */
async function mountTextEditor(path = "/p/a.ts"): Promise<EditorView> {
  await ctrl.openFile(path, { focus: false });
  const slot = ctrl.activeSlot!;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = slot.mount(host);
  ctrl.onMounted(slot);
  return view;
}

/** A bare editor standing in for a focused notebook cell (the fact CellEditor publishes). */
function focusedCell(): { view: EditorView; clear: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({ doc: "x = 1\nprint(x)\n", parent: host });
  view.focus();
  if (!view.hasFocus) throw new Error("the jsdom view did not take focus");
  _setFocusedCellEditor(view);
  return {
    view,
    clear: () => {
      _setFocusedCellEditor(null);
      view.destroy();
      view.dom.remove();
    },
  };
}

describe("editor actions with a focused notebook cell", () => {
  it("run in the focused cell, not the last text tab", async () => {
    const textView = await mountTextEditor();
    const cell = focusedCell();
    setContext("projectOpen", true);
    try {
      ctrl.publishContext();
      expect(getContext().editorTextFocus).toBe(true);
      await executeAction("code.reformat");
      await executeAction("code.showIntentions");
      await executeAction("refactor.thisMenu");
      expect(formatDocument).toHaveBeenCalledWith(cell.view, { explicit: true });
      expect(showIntentions).toHaveBeenCalledWith(cell.view);
      expect(refactorThis).toHaveBeenCalledWith(cell.view, expect.any(Function));
      expect(showHint).not.toHaveBeenCalled();
      // The background text editor was not acted on (it is the view `activeEditor()` holds).
      expect(formatDocument).not.toHaveBeenCalledWith(textView, { explicit: true });
      expect(showIntentions).toHaveBeenCalledOnce();
    } finally {
      cell.clear();
      hostRemove(textView);
    }
  });

  it("keep running in the focused text editor when no cell editor is focused", async () => {
    const view = await mountTextEditor();
    setContext("projectOpen", true);
    view.focus();
    await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));
    await executeAction("code.reformat");
    expect(formatDocument).toHaveBeenCalledWith(view, { explicit: true });
    expect(formatDocument).toHaveBeenCalledOnce();
  });

  it("target the focused cell for inline completion", async () => {
    const textView = await mountTextEditor();
    const cell = focusedCell();
    try {
      ctrl.publishContext();
      await executeAction("editor.inlineCompletion.trigger");
      await vi.waitFor(() => expect(showHint).toHaveBeenCalled());
      expect(showHint).toHaveBeenCalledWith(cell.view, expect.any(String));
      expect(showHint).not.toHaveBeenCalledWith(textView, expect.anything());
    } finally {
      cell.clear();
      hostRemove(textView);
    }
  });
});

function hostRemove(view: EditorView): void {
  const host = view.dom.parentElement;
  view.destroy();
  host?.remove();
}

describe("formatters and lint fixes in a focused diff pane or preview", () => {
  const FILE = { doc: 7, path: "/p/b.ts", language: "typescript", uiMode: null };
  const FORMATTERS = [
    ["code.reformatWithPrettier", "prettier"],
    ["code.reformatWithOxfmt", "oxfmt"],
    ["code.reformatWithBiome", "biome"],
    ["code.reformatWithDprint", "dprint"],
    ["code.reformatWithRuff", "ruff"],
    ["code.reformatWithBlack", "black"],
  ] as const;
  const FIXES = [
    ["code.fixEslintProblems", "source.fixAll.eslint"],
    ["code.fixStylelintProblems", "source.fixAll.stylelint"],
  ] as const;
  const FOCUSES = ["diffEditorFocus", "embeddedEditorFocus"] as const;
  const editableSide = lspDoc.of({ ...FILE, readOnly: false });
  const revisionSide = EditorState.readOnly.of(true);
  const mergeResult = formatAsFile.of("/p/b.ts");

  /** A focused diff pane (`diffEditorFocus`) or Find in Files preview (`embeddedEditorFocus`) over a text tab. */
  async function focusedPane(focus: "diffEditorFocus" | "embeddedEditorFocus", extensions: Extension) {
    const textView = await mountTextEditor();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const pane = new EditorView({ doc: "const a = 1\n", extensions, parent: host });
    pane.focus();
    if (!pane.hasFocus) throw new Error("the jsdom view did not take focus");
    setContext("projectOpen", true);
    ctrl.publishContext();
    setContext(focus, true);
    return {
      pane,
      textView,
      clear: () => {
        hostRemove(pane);
        hostRemove(textView);
      },
    };
  }

  it.each(FORMATTERS)("%s formats the editable side of a diff, not the tab behind it", async (id, tool) => {
    const { pane, textView, clear } = await focusedPane("diffEditorFocus", editableSide);
    try {
      expect(await executeAction(id)).toBe(true);
      expect(formatDocument).toHaveBeenCalledExactlyOnceWith(pane, { explicit: true, tool });
      expect(formatDocument).not.toHaveBeenCalledWith(textView, expect.anything());
    } finally {
      clear();
    }
  });

  it.each(FORMATTERS)("%s formats the focused Find in Files preview", async (id, tool) => {
    const { pane, textView, clear } = await focusedPane("embeddedEditorFocus", editableSide);
    try {
      expect(await executeAction(id)).toBe(true);
      expect(formatDocument).toHaveBeenCalledExactlyOnceWith(pane, { explicit: true, tool });
      expect(formatDocument).not.toHaveBeenCalledWith(textView, expect.anything());
    } finally {
      clear();
    }
  });

  it("formats a merge result as the file it will be", async () => {
    const { pane, clear } = await focusedPane("diffEditorFocus", mergeResult);
    try {
      expect(await executeAction("code.reformatWithPrettier")).toBe(true);
      expect(formatDocument).toHaveBeenCalledExactlyOnceWith(pane, { explicit: true, tool: "prettier" });
    } finally {
      clear();
    }
  });

  it.each(FOCUSES.flatMap((focus) => FIXES.map(([id, kind]) => [id, focus, kind] as const)))(
    "%s runs its fix-all on the pane with %s",
    async (id, focus, kind) => {
      const { pane, textView, clear } = await focusedPane(focus, editableSide);
      try {
        expect(await executeAction(id)).toBe(true);
        expect(runKindAction).toHaveBeenCalledExactlyOnceWith(pane, kind, expect.objectContaining({ whole: true }));
        expect(runKindAction).not.toHaveBeenCalledWith(textView, expect.anything(), expect.anything());
      } finally {
        clear();
      }
    },
  );

  it.each(
    [...FORMATTERS, ...FIXES].flatMap(([id]) =>
      FOCUSES.flatMap((focus) => [
        [id, focus, "a revision", revisionSide] as const,
        [id, focus, "a read-only file", lspDoc.of({ ...FILE, readOnly: true })] as const,
      ]),
    ),
  )("%s with %s says %s is read-only", async (id, focus, _side, side) => {
    const { pane, clear } = await focusedPane(focus, side);
    try {
      expect(await executeAction(id)).toBe(true);
      expect(showHint).toHaveBeenCalledExactlyOnceWith(pane, "This view is read-only");
      expect(formatDocument).not.toHaveBeenCalled();
      expect(runKindAction).not.toHaveBeenCalled();
    } finally {
      clear();
    }
  });

  it.each([...FORMATTERS, ...FIXES].flatMap(([id]) => FOCUSES.map((focus) => [id, focus] as const)))(
    "%s stays off on an editable pane of no file (TODO preview, staged pane) with %s",
    async (id, focus) => {
      const { textView, clear } = await focusedPane(focus, []);
      try {
        expect(await executeAction(id)).toBe(false);
        expect(showHint).not.toHaveBeenCalled();
        expect(formatDocument).not.toHaveBeenCalled();
        expect(runKindAction).not.toHaveBeenCalledWith(textView, expect.anything(), expect.anything());
      } finally {
        clear();
      }
    },
  );

  it.each(FIXES)("%s stays off in a merge result, which has no document to fix", async (id) => {
    const { clear } = await focusedPane("diffEditorFocus", mergeResult);
    try {
      expect(await executeAction(id)).toBe(false);
      expect(runKindAction).not.toHaveBeenCalled();
      expect(showHint).not.toHaveBeenCalled();
    } finally {
      clear();
    }
  });

  it.each([...FORMATTERS.map(([id]) => id), ...FIXES.map(([id]) => id)])(
    "%s still runs in the focused text editor",
    async (id) => {
      const view = await mountTextEditor();
      setContext("projectOpen", true);
      view.focus();
      await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));
      try {
        expect(await executeAction(id)).toBe(true);
        expect([...formatDocument.mock.calls, ...runKindAction.mock.calls].map((c) => c[0])).toEqual([view]);
      } finally {
        hostRemove(view);
      }
    },
  );
});

describe("Implement Methods and Override Methods", () => {
  /** Titles of `actions` that the editor action `id` offers. */
  async function offered(id: string, actions: CodeAction[]): Promise<string[]> {
    const cell = focusedCell();
    setContext("projectOpen", true);
    try {
      ctrl.publishContext();
      await executeAction(id);
      const { title, predicate } = runKindAction.mock.calls[0]![2];
      return actions.filter((a) => (title?.test(a.title) ?? true) && (predicate?.(a) ?? true)).map((a) => a.title);
    } finally {
      cell.clear();
    }
  }
  const action = (title: string, kind: string, data: unknown = null) => ({ title, kind, data }) as CodeAction;

  // As answered by java-analyzer 0.3.25 with the `zh-CN` locale, then `en`.
  it.each([
    ["把类 `Circle` 改成 abstract", "实现 2 个抽象方法", "生成构造器"],
    ["Make class `Circle` abstract", "Implement 2 abstract method(s)", "Generate constructor"],
  ])("finds java-analyzer's action among %s, %s, %s", async (makeAbstract, implement, constructor) => {
    const actions = [
      action(makeAbstract, "quickfix", { id: "make_class_abstract" }),
      action(implement, "quickfix", { id: "implement_methods" }),
      action(constructor, "source.generate", { id: "generate_constructor" }),
    ];
    expect(await offered("code.implementMethods", actions)).toEqual([implement]);
  });

  it("finds it on an abstract class, where it is a source.generate action", async () => {
    const actions = [action("实现 1 个抽象方法", "source.generate", { id: "implement_methods" })];
    expect(await offered("code.implementMethods", actions)).toEqual(["实现 1 个抽象方法"]);
  });

  it("keeps matching other servers by title", async () => {
    const actions = [
      action("Add unimplemented methods", "quickfix", { pid: "0", rid: "0" }),
      action("Implement missing members", "quickfix", { id: "add_impl_missing_members:QuickFix:0" }),
      action("Implement interface 'Shape'", "quickfix"),
      action("Add missing imports", "source.addMissingImports"),
      action("Add all missing imports", "quickfix"),
      action("Organize imports", "source.organizeImports", "opaque"),
    ];
    expect(await offered("code.implementMethods", actions)).toEqual([
      "Add unimplemented methods",
      "Implement missing members",
      "Implement interface 'Shape'",
    ]);
  });

  it("does not offer Add missing imports in Generate", async () => {
    const actions = [
      action("Add missing imports", "source.addMissingImports"),
      action("Add missing imports", "quickfix"),
      action("Implement members", "quickfix"),
    ];
    expect(await offered("code.generate", actions)).toEqual(["Implement members"]);
  });

  it("does not offer implementing as overriding", async () => {
    const actions = [action("实现 2 个抽象方法", "quickfix", { id: "implement_methods" })];
    expect(await offered("code.overrideMethods", actions)).toEqual([]);
  });
});
