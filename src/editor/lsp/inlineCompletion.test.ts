import { afterEach, describe, expect, it, vi } from "vitest";
import { autocompletion, completionStatus, startCompletion } from "@codemirror/autocomplete";
import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { InlineCompletionItem } from "@/bindings";

const ipc = vi.hoisted(() => ({
  lspInlineCompletion: vi.fn(),
  lspExecuteCommand: vi.fn(async () => ({ status: "ok" as const, data: null })),
  cancelRequest: vi.fn(async () => ({ status: "ok" as const, data: null })),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const {
  acceptInline,
  cycleInline,
  dismissInline,
  ghostField,
  ghostText,
  inlineCompletionExtension,
  nextWord,
  registerInlineCompletionActions,
  requestInline,
  toSuggestions,
} = await import("./inlineCompletion");
const { lspDoc } = await import("./lsp");
const { clearBackoffs } = await import("./availability");
const { useAiPolicy } = await import("@/platform/aiPolicy");

const item = (insertText: string, extra: Partial<InlineCompletionItem> = {}): InlineCompletionItem => ({
  insertText,
  range: null,
  filterText: null,
  command: null,
  server: 1,
  ...extra,
});

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.clearAllMocks();
  clearBackoffs();
  useAiPolicy.setState({ projectNoai: false });
});

function editor(doc: string, caret = doc.length) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(caret),
      extensions: [
        lspDoc.of({ doc: 3, path: "/p/a.rs", language: "rust", virtual: false } as never),
        inlineCompletionExtension(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const ghostDom = (v: EditorView) => v.dom.querySelector(".cm-inline-ghost")?.textContent ?? null;

async function suggest(view: EditorView, ...items: InlineCompletionItem[]) {
  ipc.lspInlineCompletion.mockResolvedValueOnce({ status: "ok", data: items });
  return requestInline(view, true);
}

describe("inline completion", () => {
  it("shows the server's suggestion as ghost text at the caret", async () => {
    const view = editor("let x = fo");
    expect(
      await suggest(view, item("foo(1);", { range: { start: { line: 0, col: 8 }, end: { line: 0, col: 10 } } })),
    ).toBe(true);
    expect(ipc.lspInlineCompletion.mock.calls[0]!.slice(1)).toEqual([3, { line: 0, col: 10 }, true]);
    expect(ghostDom(view)).toBe("o(1);");
  });

  it("is suppressed by the project's .noai marker", async () => {
    const view = editor("let x = ");
    useAiPolicy.setState({ projectNoai: true });
    expect(await requestInline(view, true)).toBe(false);
    expect(ipc.lspInlineCompletion).not.toHaveBeenCalled();

    useAiPolicy.setState({ projectNoai: false });
    expect(await suggest(view, item("foo()"))).toBe(true);
    expect(ipc.lspInlineCompletion).toHaveBeenCalledOnce();
    expect(ghostDom(view)).toBe("foo()");
  });

  it.each(["before", "after"])("hides a suggestion arriving %s the lookup opens", async (when) => {
    const view = editor("let x = ");
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        autocompletion({ override: [() => ({ from: 8, options: [{ label: "foo" }] })] }),
      ),
    });
    if (when === "before") {
      await suggest(view, item("bar"));
      expect(ghostDom(view)).toBe("bar");
    }
    startCompletion(view);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    if (when === "after") await suggest(view, item("bar"));
    expect(ghostDom(view)).toBeNull();
    expect(acceptInline(view)).toBe(false);
    expect(completionStatus(view.state)).toBe("active");
  });

  it("stays while the typed text matches it and goes when it doesn't", async () => {
    const view = editor("let x = ");
    await suggest(view, item("foo()"));
    view.dispatch({ changes: { from: 8, insert: "f" }, selection: EditorSelection.cursor(9), userEvent: "input.type" });
    expect(ghostDom(view)).toBe("oo()");
    view.dispatch({
      changes: { from: 9, insert: "x" },
      selection: EditorSelection.cursor(10),
      userEvent: "input.type",
    });
    expect(view.state.field(ghostField)).toBeNull();
    expect(ghostDom(view)).toBeNull();
  });

  it("requests suggestions after a line break and after paste, but not after accepting", async () => {
    const view = editor("if (flag) {");
    // Enter: a newline (with auto-indent) counts as an input.
    view.dispatch({
      changes: { from: 11, insert: "\n    " },
      selection: EditorSelection.cursor(16),
      userEvent: "input",
    });
    ipc.lspInlineCompletion.mockResolvedValueOnce({ status: "ok", data: [] });
    await new Promise((r) => setTimeout(r, 120));
    expect(ipc.lspInlineCompletion).toHaveBeenCalledTimes(1);
    // Multi-line paste counts too.
    ipc.lspInlineCompletion.mockClear();
    view.dispatch({
      changes: { from: 16, insert: "foo()\n" },
      selection: EditorSelection.cursor(22),
      userEvent: "input.paste",
    });
    ipc.lspInlineCompletion.mockResolvedValueOnce({ status: "ok", data: [] });
    await new Promise((r) => setTimeout(r, 120));
    expect(ipc.lspInlineCompletion).toHaveBeenCalledTimes(1);
    // Accepting a suggestion must not trigger another request.
    ipc.lspInlineCompletion.mockClear();
    const accepting = editor("let x = fo");
    await suggest(accepting, item("foo()"));
    acceptInline(accepting);
    await new Promise((r) => setTimeout(r, 120));
    expect(ipc.lspInlineCompletion).toHaveBeenCalledTimes(1);
  });

  it("drops the ghost when typed text is deleted and re-requests the shorter prefix", async () => {
    const view = editor("let x = ");
    await suggest(view, item("foo()"));
    view.dispatch({ changes: { from: 8, insert: "f" }, selection: EditorSelection.cursor(9), userEvent: "input.type" });
    expect(ghostDom(view)).toBe("oo()");
    // Backspace over `f`: the old suggestion must go away at once...
    view.dispatch({
      changes: { from: 7, to: 8, insert: "" },
      selection: EditorSelection.cursor(7),
      userEvent: "delete",
    });
    expect(view.state.field(ghostField)).toBeNull();
    expect(ghostDom(view)).toBeNull();
    // ...and a fresh request for the shorter prefix goes out after the debounce.
    ipc.lspInlineCompletion.mockResolvedValueOnce({ status: "ok", data: [] });
    await new Promise((r) => setTimeout(r, 120));
    expect(ipc.lspInlineCompletion).toHaveBeenCalledTimes(2);
  });

  it("accepts the whole suggestion or its next word, and runs its command", async () => {
    const view = editor("x = ");
    const command = { title: "accepted", command: "ghost.accepted", arguments: [] };
    await suggest(view, item("compute(a, b)", { command }));
    expect(acceptInline(view, true)).toBe(true);
    expect(view.state.doc.toString()).toBe("x = compute");
    expect(ghostDom(view)).toBe("(a, b)");
    expect(acceptInline(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("x = compute(a, b)");
    expect(view.state.selection.main.head).toBe(17);
    expect(view.state.field(ghostField)).toBeNull();
    expect(ipc.lspExecuteCommand).toHaveBeenCalledWith(3, command);
    expect(acceptInline(view)).toBe(false);
  });

  it("cycles through variants and dismisses", async () => {
    const view = editor("a");
    const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } };
    await suggest(view, item("abc", { range }), item("axe", { range }));
    expect(ghostDom(view)).toBe("bc");
    cycleInline(view, 1);
    expect(ghostDom(view)).toBe("xe");
    cycleInline(view, 1);
    expect(ghostDom(view)).toBe("bc");
    cycleInline(view, -1);
    expect(ghostDom(view)).toBe("xe");
    expect(dismissInline(view)).toBe(true);
    expect(ghostDom(view)).toBeNull();
    expect(dismissInline(view)).toBe(false);
  });

  it("drops suggestions that don't fit the caret, and trims text the suggestion replaces", () => {
    const state = EditorState.create({ doc: "f()", selection: EditorSelection.cursor(2) });
    const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } };
    const found = toSuggestions(state, 2, [item("f(a)", { range }), item("g(b)", { range }), item("f(a)", { range })]);
    expect(found).toHaveLength(1);
    // `)` follows the caret and ends the suggestion: only `a` is new.
    expect(ghostText(state, found[0]!)).toBe("a");
    expect(ghostText(state, { ...found[0]!, text: "f(a, b) + 1" })).toBe("a, b) + 1");
  });

  it("splits the next word like IDEA", () => {
    expect(nextWord("foo(bar)")).toBe("foo");
    expect(nextWord("(bar)")).toBe("(");
    expect(nextWord("  bar baz")).toBe("  bar");
    expect(nextWord("   ")).toBe("   ");
  });
});

describe("inline completion without a provider", () => {
  const unavailable = (message: string) => ({
    status: "error" as const,
    error: { kind: "unavailable" as const, message },
  });
  const hintText = () => document.querySelector(".cm-lsp-hint")?.textContent ?? null;

  async function invoke(view: EditorView) {
    const { useEditorRegistry } = await import("@/editor/api");
    const { getAction } = await import("@/platform/actions");
    useEditorRegistry.setState({ active: { view, ctx: view.state.facet(lspDoc)! } as never });
    const off = registerInlineCompletionActions();
    void getAction("editor.inlineCompletion.trigger")!.run({ ctx: {} } as never);
    off();
  }

  it.each([
    [
      "names the running server that lacks it",
      "jdtls doesn't support inline completion",
      "jdtls doesn't support inline completion",
    ],
    [
      "says no server runs when none does",
      "no running language server supports inline completion",
      "No language server available",
    ],
  ])("on explicit invocation %s", async (_, message, shown) => {
    const view = editor("String s = ");
    ipc.lspInlineCompletion.mockResolvedValueOnce(unavailable(message));
    await invoke(view);
    await vi.waitFor(() => expect(hintText()).toBe(shown));
  });

  it("stays silent while typing", async () => {
    const view = editor("String s = ");
    ipc.lspInlineCompletion.mockResolvedValue(unavailable("jdtls doesn't support inline completion"));
    expect(await requestInline(view, true)).toBe(false);
    view.dispatch({ changes: { from: 11, insert: "x" }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 120));
    expect(hintText()).toBeNull();
    expect(ghostDom(view)).toBeNull();
    ipc.lspInlineCompletion.mockReset();
  });

  it("inserts } from the trigger shortcut and stays silent when no provider supports it", async () => {
    const view = editor('x = "test{');
    ipc.lspInlineCompletion.mockResolvedValue(unavailable("basedpyright, pylsp doesn't support inline completion"));
    const { useEditorRegistry } = await import("@/editor/api");
    const { getAction } = await import("@/platform/actions");
    useEditorRegistry.setState({ active: { view, ctx: view.state.facet(lspDoc)! } as never });
    const off = registerInlineCompletionActions();
    try {
      await getAction("editor.inlineCompletion.trigger")!.run({ ctx: {}, arg: { typedKey: "}" } } as never);
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe('x = "test{}'));
      expect(hintText()).toBeNull();
      expect(ghostDom(view)).toBeNull();
    } finally {
      off();
    }
  });

  it("lets a later } through the same shortcut after the provider was already unavailable", async () => {
    const { setContext } = await import("@/platform/context");
    const { installKeyboardDispatcher } = await import("@/platform/keymap");
    const { useEditorRegistry } = await import("@/editor/api");
    const view = editor('x = "a');
    ipc.lspInlineCompletion.mockResolvedValue(unavailable("No language server available"));
    expect(await requestInline(view, true)).toBe(false);
    useEditorRegistry.setState({ active: { view, ctx: view.state.facet(lspDoc)! } as never });
    setContext("editorTextFocus", true);
    const off = registerInlineCompletionActions();
    const uninstall = installKeyboardDispatcher(window);
    const typeBrace = () => {
      const e = new KeyboardEvent("keydown", {
        key: "}",
        code: "Backslash",
        altKey: true,
        bubbles: true,
        composed: true,
        cancelable: true,
      });
      view.contentDOM.dispatchEvent(e);
      if (!e.defaultPrevented) {
        const caret = view.state.selection.main.head;
        view.dispatch({
          changes: { from: caret, insert: "}" },
          selection: { anchor: caret + 1 },
          userEvent: "input.type",
        });
      }
      return e;
    };
    try {
      const e = typeBrace();
      expect(e.defaultPrevented).toBe(false);
      expect(view.state.doc.toString()).toBe('x = "a}');
      expect(hintText()).toBeNull();
      expect(ipc.lspInlineCompletion).toHaveBeenCalledOnce();
    } finally {
      uninstall();
      off();
    }
  });
});
