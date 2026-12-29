/** The Evaluate dialog's expression field is an editor field: Vim works in it (#11691). */
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { deleteGroupBackward, undo } from "@codemirror/commands";
import { useEditorRegistry } from "@/editor/api";
import { activate as activateEditor } from "@/editor/core";
import { editorController } from "@/editor/core/controller";

const { evaluateIn, completions, variables, setVariable, resolveVariable } = vi.hoisted(() => ({
  evaluateIn: vi.fn(),
  completions: vi.fn(),
  variables: vi.fn(),
  setVariable: vi.fn(),
  resolveVariable: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const commands = {
    ...real.commands,
    debugEvaluateIn: evaluateIn,
    debugCompletions: completions,
    debugVariables: variables,
    debugSetVariable: setVariable,
    debugResolveVariable: resolveVariable,
  };
  return { ...real, commands };
});

import { activate as activateVim } from "@/features/vim";
import { useVimSettings } from "@/features/vim/settings";
import { fieldValue, setFieldText } from "@/test/editorField";
import { registerAction } from "@/platform/actions";
import { installImeKeyGuard } from "@/platform/ime";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useDebug, type DebugSession } from "../state";
import { DebuggerOverlays } from "../ui/Overlays";
import { useProject } from "@/platform/project";
import { pushHistory, readHistory } from "../ui/expressionHistory";
import { focusedDebugView } from "../ui/focusedView";
import * as contributions from "@/workbench/contributions";
import { openEvaluateDialog, useOverlays } from "../ui/popoverStore";
import { hideContextMenu, useContextMenuStore, type MenuItem } from "@/ui";
import { isPopupOpen } from "@/ui/popupState";

const session: DebugSession = {
  id: 1,
  name: "main",
  adapter: "java",
  parent: null,
  launch: null,
  process: null,
  status: "paused",
  stoppedThread: 1,
  stopReason: "breakpoint",
  stopDescription: null,
  threads: [{ id: 1, name: "main" }],
  selectedThread: 1,
  frames: [{ id: 7, name: "run", path: "/p/App.java", line: 11, column: 0, presentationHint: null }],
  selectedFrame: 7,
  hits: 1,
  stops: 0,
  exitCode: null,
  caps: null,
};

const ok = (value: string) => ({
  status: "ok",
  data: { name: "r", value, typeName: "int", variablesReference: 0, evaluateName: null },
});

const open = (expression = "", over: Partial<DebugSession> = {}) => {
  useDebug.setState({ sessions: { 1: { ...session, ...over } }, active: 1 });
  // The app renders in StrictMode (windowBoot), which builds the editor twice.
  render(
    <StrictMode>
      <DebuggerOverlays />
    </StrictMode>,
  );
  act(() => openEvaluateDialog(expression));
  const field = screen.getByRole("textbox", { name: "Expression" });
  act(() => field.focus());
  return field;
};
const viewOf = (field: HTMLElement) => EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
const isOpen = () => useOverlays.getState().evaluate !== null;

afterEach(() => {
  act(() => useOverlays.setState({ evaluate: null }));
  useVimSettings.setState({ enabled: false, handlers: {} }, true);
  evaluateIn.mockReset();
  completions.mockReset();
  variables.mockReset();
  setVariable.mockReset();
  resolveVariable.mockReset();
  vi.useRealTimers();
});

const FRAGMENT = 'int a = 1;\nif (a > 0) return "x";';
const coloured = (field: HTMLElement) => [...field.querySelectorAll<HTMLElement>(".cm-line span[class]")];
/** The words coloured like `return`, a keyword in Java and Python; `int` is one only in Java. */
const keywords = (field: HTMLElement) => {
  const spans = coloured(field);
  const keyword = spans.find((s) => s.textContent === "return")?.className;
  return spans.filter((s) => s.className === keyword).map((s) => s.textContent);
};
const frame = (id: number, path: string | null) => ({ ...session.frames[0]!, id, path });
const FRAMES = [frame(1, "/p/App.java"), frame(2, "/p/app.py"), frame(3, null)];
const openAtFrame = (selectedFrame: number, expression: string) => open(expression, { frames: FRAMES, selectedFrame });
const patchSession = (over: Partial<DebugSession>) =>
  act(() => useDebug.setState((s) => ({ sessions: { ...s.sessions, 1: { ...s.sessions[1]!, ...over } } })));
const selectFrame = (selectedFrame: number) => patchSession({ selectedFrame });

describe("Evaluate dialog syntax colours", () => {
  const JAVA = ["int", "if", "return"];
  const PYTHON = ["if", "return"];
  let stopEditor: ReturnType<typeof activateEditor>;
  beforeAll(() => {
    stopEditor = activateEditor();
  });
  afterAll(() => stopEditor?.());

  it("follows the selected frame; one without a file leaves the text plain", async () => {
    const field = openAtFrame(1, FRAGMENT);
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    selectFrame(2);
    await vi.waitFor(() => expect(keywords(field)).toEqual(PYTHON));
    // A Color Scheme's colours for one language go by this attribute.
    expect(viewOf(field).dom.dataset.language).toBe("Python");
    selectFrame(3);
    expect(coloured(field)).toEqual([]);
    expect(viewOf(field).dom.dataset.language).toBeUndefined();
  });

  it("keeps the colours while a step runs", async () => {
    const field = openAtFrame(1, FRAGMENT);
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    patchSession({ status: "running", frames: [], selectedFrame: null });
    expect(keywords(field)).toEqual(JAVA);
    patchSession({ status: "paused" });
    expect(keywords(field)).toEqual(JAVA);
    patchSession({ frames: FRAMES, selectedFrame: 1 });
    expect(keywords(field)).toEqual(JAVA);
  });

  it("drops the colours when a step stops in a frame without a file", async () => {
    const field = openAtFrame(1, FRAGMENT);
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    patchSession({ status: "running", frames: [], selectedFrame: null });
    patchSession({ status: "paused", frames: FRAMES, selectedFrame: 3 });
    expect(coloured(field)).toEqual([]);
    patchSession({ status: "running", frames: [], selectedFrame: null });
    expect(coloured(field)).toEqual([]);
  });

  it("keeps no colours for another session without a file", async () => {
    const field = openAtFrame(1, FRAGMENT);
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    act(() =>
      useDebug.setState((s) => ({
        sessions: { ...s.sessions, 2: { ...session, id: 2, frames: FRAMES, selectedFrame: 2 } },
        active: 2,
      })),
    );
    expect(coloured(field)).toEqual([]);
  });

  it("colours PHP without an opening tag", async () => {
    const field = open('$x ?? "default"', { frames: [frame(1, "/p/app.php")], selectedFrame: 1 });
    await vi.waitFor(() => expect(coloured(field).map((s) => s.textContent)).toContain('"default"'));
  });

  it("leaves a long text plain", async () => {
    const long = `return "${"x".repeat(3000)}";`;
    const field = openAtFrame(1, "return a;");
    await vi.waitFor(() => expect(keywords(field)).toEqual(["return"]));
    setFieldText(field, long);
    expect(coloured(field)).toEqual([]);
    setFieldText(field, "return a;");
    expect(keywords(field)).toEqual(["return"]);
  });

  it("shows neither the previous language nor one that loads late", async () => {
    const { backend } = editorController().manager;
    const languageOf = backend.languageOf;
    const loads = new Map<string, () => void>();
    backend.languageOf = (path) =>
      new Promise((resolve) =>
        loads.set(path, () =>
          resolve(
            path.endsWith(".py") ? { language: "python", uiMode: "Python" } : { language: "java", uiMode: "Java" },
          ),
        ),
      );
    try {
      const field = openAtFrame(1, FRAGMENT);
      loads.get("/p/App.java")?.();
      await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
      selectFrame(2);
      expect(coloured(field)).toEqual([]);
      const python = loads.get("/p/app.py")!;
      selectFrame(1);
      loads.get("/p/App.java")!();
      await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
      python();
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(keywords(field)).toEqual(JAVA);
    } finally {
      backend.languageOf = languageOf;
    }
  });

  it("keeps the colours while another file of the same type loads", async () => {
    const { backend } = editorController().manager;
    const languageOf = backend.languageOf;
    const loads = new Map<string, () => void>();
    backend.languageOf = (path) =>
      new Promise((resolve) => loads.set(path, () => resolve({ language: "java", uiMode: "Java" })));
    try {
      const field = open(FRAGMENT, {
        frames: [...FRAMES, frame(4, "/p/OrderBook.java"), frame(5, "/p/run"), frame(6, "/p/build")],
        selectedFrame: 1,
      });
      loads.get("/p/App.java")!();
      await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
      selectFrame(4);
      expect(keywords(field)).toEqual(JAVA);
      loads.get("/p/OrderBook.java")!();
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(keywords(field)).toEqual(JAVA);
      // Without an extension the type is not known yet.
      selectFrame(5);
      expect(coloured(field)).toEqual([]);
      loads.get("/p/run")!();
      await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
      selectFrame(6);
      expect(coloured(field)).toEqual([]);
    } finally {
      backend.languageOf = languageOf;
    }
  });

  it("deletes the same word as a plain field", async () => {
    // `$` is a word character in JavaScript only.
    const field = open("return $client", { frames: [frame(1, "/p/app.js")], selectedFrame: 1 });
    await vi.waitFor(() => expect(coloured(field)).not.toEqual([]));
    act(() => viewOf(field).dispatch({ selection: { anchor: 14 } }));
    act(() => void deleteGroupBackward(viewOf(field)));
    expect(fieldValue(field)).toBe("return $");
  });
});

describe("Evaluate dialog field", () => {
  it("evaluates the whole multi-line text on Enter", async () => {
    evaluateIn.mockResolvedValue(ok("2"));
    const field = open();
    const fragment = "int a = 1;\nif (a > 0) {\n    a++;\n}\na";
    setFieldText(field, fragment);
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(evaluateIn).toHaveBeenCalledWith(1, 7, fragment, "repl");
  });

  it("with Vim mode off, Esc closes the dialog", () => {
    const field = open();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(isOpen()).toBe(false);
  });

  it("with Vim mode on, Esc leaves Insert mode and keeps the dialog; Esc in Normal mode closes it", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      const field = open();
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      fireEvent.keyDown(field, { key: "i" });
      fireEvent.keyDown(field, { key: "Escape" });
      expect(isOpen()).toBe(true);
      expect(document.activeElement).toBe(field);
      fireEvent.keyDown(field, { key: "Escape" });
      expect(isOpen()).toBe(false);
    } finally {
      dispose();
    }
  });

  it("with Vim mode on, Esc closes an open completion list first; Enter then evaluates what was typed", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      completions.mockResolvedValue({
        status: "ok",
        data: [{ label: "clientId", text: null, kind: "variable", detail: null, sortText: null }],
      });
      evaluateIn.mockResolvedValue(ok("1"));
      const field = open();
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      fireEvent.keyDown(field, { key: "i" });
      vi.useFakeTimers();
      setFieldText(field, "cl");
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(screen.getAllByRole("option")).toHaveLength(1);
      fireEvent.keyDown(field, { key: "Escape" });
      expect(screen.queryByRole("option")).toBeNull();
      expect(isOpen()).toBe(true);
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("insert");
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter" });
      });
      expect(evaluateIn).toHaveBeenCalledWith(1, 7, "cl", "repl");
    } finally {
      dispose();
    }
  });

  it("with Vim mode on, Enter evaluates and ↑ recalls the history in Normal mode too, as in the textarea", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      evaluateIn.mockResolvedValue(ok("3"));
      useProject.setState({ project: { root: "/evaluate-history-test" } as never });
      const field = open("count");
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("normal");
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter" });
      });
      expect(evaluateIn).toHaveBeenCalledWith(1, 7, "count", "repl");
      setFieldText(field, "other");
      fireEvent.keyDown(field, { key: "ArrowUp" });
      expect(fieldValue(field)).toBe("count");
    } finally {
      useProject.setState({ project: null });
      localStorage.clear();
      dispose();
    }
  });

  it("a caret move closes the completion list, so a late Enter doesn't insert into moved text", async () => {
    vi.useFakeTimers();
    completions.mockResolvedValue({
      status: "ok",
      data: [{ label: "clientId", text: null, kind: "variable", detail: null, sortText: null }],
    });
    const field = open();
    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    const view = viewOf(field);
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("selects all on every focus, as the textarea did", () => {
    const field = open("alpha + beta");
    const view = viewOf(field);
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(12);
    act(() => view.dispatch({ selection: { anchor: 8 } }));
    act(() => field.blur());
    act(() => field.focus());
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(12);
  });

  it("with Vim mode on, a search keeps its match instead of selecting all when focus comes back", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      const field = open("alpha + beta");
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      const view = viewOf(field);
      act(() => view.dispatch({ selection: { anchor: 0 } }));
      fireEvent.keyDown(field, { key: "/", code: "Slash" });
      const input = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input");
      expect(input).not.toBeNull();
      act(() => input!.focus());
      fireEvent.input(input!, { target: { value: "beta" } });
      fireEvent.keyDown(input!, { key: "Enter", code: "Enter", keyCode: 13 });
      fireEvent.keyUp(input!, { key: "Enter", code: "Enter", keyCode: 13 });
      expect(document.activeElement).toBe(field);
      expect(view.state.selection.main.head).toBe(8);
    } finally {
      dispose();
    }
  });

  it("takes an expression with CRLF line ends", () => {
    const field = open("int a = 3;\r\na");
    expect(fieldValue(field)).toBe("int a = 3;\na");
  });

  it.each([false, true])(
    "the Esc that cancels an IME composition stays with the input method (Vim mode %s)",
    async (vim) => {
      useVimSettings.setState({ enabled: vim, handlers: {} }, true);
      const disposeVim = activateVim();
      const unguard = installImeKeyGuard();
      try {
        const field = open("count + 1");
        if (vim) {
          await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
            timeout: 5000,
          });
          fireEvent.keyDown(field, { key: "i" });
        }
        fireEvent.compositionStart(field);
        fireEvent.keyDown(field, { key: "Escape", keyCode: 229, isComposing: true });
        expect(isOpen()).toBe(true);
        expect(document.activeElement).toBe(field);
        if (vim) expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("insert");
      } finally {
        unguard();
        disposeVim();
      }
    },
  );

  it("updates its placeholder when the program pauses", () => {
    open("", { status: "running" });
    expect(document.querySelector(".cm-placeholder")?.textContent).toBe("Pause the program to evaluate");
    act(() => useDebug.setState({ sessions: { 1: session } }));
    expect(document.querySelector(".cm-placeholder")?.textContent).toBe("Expression to evaluate in the selected frame");
  });
  const typeAtCaret = (field: HTMLElement, text: string) => {
    const view = viewOf(field);
    const at = view.state.selection.main.head;
    act(() =>
      view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at + text.length },
        userEvent: "input.type",
      }),
    );
  };
  const clientId = () =>
    completions.mockResolvedValue({
      status: "ok",
      data: [{ label: "clientId", text: null, kind: "variable", detail: null, sortText: null }],
    });

  it("accepting a completion is one undo step that keeps what was typed", async () => {
    vi.useFakeTimers();
    clientId();
    const field = open("f()");
    act(() => viewOf(field).dispatch({ selection: { anchor: 2 } }));
    typeAtCaret(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    fireEvent.keyDown(field, { key: "Tab" });
    expect(fieldValue(field)).toBe("f(clientId)");
    expect(viewOf(field).state.selection.main.head).toBe(10);
    act(() => void undo(viewOf(field)));
    expect(fieldValue(field)).toBe("f(cl)");
  });

  it("with Vim mode on, `.` repeats only the text a completion inserted", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      clientId();
      const field = open("f()\ng()");
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      act(() => viewOf(field).dispatch({ selection: { anchor: 2 } }));
      fireEvent.keyDown(field, { key: "i" });
      vi.useFakeTimers();
      typeAtCaret(field, "cl");
      await act(() => vi.advanceTimersByTimeAsync(200));
      fireEvent.keyDown(field, { key: "Tab" });
      for (const key of ["Escape", "j", "$", "."]) fireEvent.keyDown(field, { key });
      expect(fieldValue(field)).toBe("f(clientId)\ng(clientId)");
    } finally {
      dispose();
    }
  });

  it("a click on the Expression label focuses the field", () => {
    const field = open("x");
    act(() => field.blur());
    fireEvent.click(screen.getByText("Expression"));
    expect(document.activeElement).toBe(field);
  });
  it("Option+↑ doesn't move a line of the expression", () => {
    const field = open("total = 1;\ntotal++;\ntotal");
    act(() => viewOf(field).dispatch({ selection: { anchor: 14 } }));
    fireEvent.keyDown(field, { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(field, { key: "ArrowUp", altKey: true, shiftKey: true });
    expect(fieldValue(field)).toBe("total = 1;\ntotal++;\ntotal");
  });

  it("⇧Enter starts the new line flush left", () => {
    const field = open("    a++;");
    act(() => viewOf(field).dispatch({ selection: { anchor: 8 } }));
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(fieldValue(field)).toBe("    a++;\n");
  });

  it("Toggle Case changes the field's selection, as it did in the textarea", () => {
    const disposeAction = registerAction({
      id: "t.toggleCase",
      title: "Toggle Case",
      when: "editorTextFocus",
      run: vi.fn(),
      fieldEdit: { edit: (text) => text.toUpperCase(), word: /\w/ },
    });
    useKeymap.setState({ overrides: { "t.toggleCase": ["Meta+Shift+U"] } });
    const uninstall = installKeyboardDispatcher(window);
    try {
      const field = open("fooBar + 1");
      act(() => viewOf(field).dispatch({ selection: { anchor: 0, head: 6 } }));
      fireEvent.keyDown(field, { key: "U", code: "KeyU", metaKey: true, shiftKey: true });
      expect(fieldValue(field)).toBe("FOOBAR + 1");
    } finally {
      uninstall();
      disposeAction();
      useKeymap.setState({ overrides: {} });
    }
  });
  it("selects all on focus again once Vim is turned off, as the textarea did", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      const field = open("count");
      const view = viewOf(field);
      expect(view.state.selection.main.empty).toBe(true);
      act(() => useVimSettings.setState({ enabled: false }));
      await vi.waitFor(() => expect(view.dom.closest("[data-openidea-vim]")).toBeNull());
      act(() => field.blur());
      act(() => field.focus());
      expect(view.state.selection.main.from).toBe(0);
      expect(view.state.selection.main.to).toBe(5);
    } finally {
      dispose();
    }
  });

  it("with Vim mode on, i enters Insert mode on a seeded expression", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      // Vim is set up before the dialog opens, as in the app.
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      const field = open("count");
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("normal");
      fireEvent.keyDown(field, { key: "i" });
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("insert");
    } finally {
      dispose();
    }
  });
});

/** The Evaluate dialog leaves the IDE usable, as IDEA's does, and Tab indents in its field (#11691). */
describe("Evaluate dialog beside the workbench", () => {
  let stopEditor: ReturnType<typeof activateEditor>;
  beforeAll(() => {
    stopEditor = activateEditor();
  });
  afterAll(() => stopEditor?.());

  const dialog = () => screen.getByRole("dialog", { name: "Evaluate expression" });
  const result = () => screen.queryByRole("tree", { name: "Evaluation result" })?.textContent ?? "";
  const enter = (field: HTMLElement) => act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
  const evaluateButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Evaluate" });
  const frameFlush = () => act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
  let editor: HTMLTextAreaElement;
  beforeEach(() => {
    editor = document.body.appendChild(document.createElement("textarea"));
    editor.focus();
  });
  afterEach(() => editor.remove());

  /** Opens it as the app does: nothing but the dialog itself moves the focus. */
  const openFromEditor = (expression = "") => {
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(
      <StrictMode>
        <DebuggerOverlays />
      </StrictMode>,
    );
    act(() => openEvaluateDialog(expression));
    return screen.getByRole("textbox", { name: "Expression" });
  };

  it("opens focused, lets the editor take the focus and its keys, and gives the focus back on Esc", () => {
    const field = openFromEditor("count");
    expect(document.activeElement).toBe(field);
    expect(dialog().getAttribute("aria-modal")).toBeNull();
    expect(isPopupOpen()).toBe(false);
    act(() => editor.focus());
    expect(document.activeElement).toBe(editor);
    fireEvent.keyDown(editor, { key: "Escape" });
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.keyDown(editor, { key: "Tab" });
    expect(isOpen()).toBe(true);
    expect(evaluateIn).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(editor);
    act(() => field.focus());
    fireEvent.keyDown(field, { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(editor);
  });

  it("leaves the focus in the editor when its session ends, and keeps the expression in the history", () => {
    useProject.setState({ project: { root: "/evaluate-end-test" } as never });
    try {
      const field = openFromEditor();
      setFieldText(field, "total + tax");
      act(() => editor.focus());
      patchSession({ status: "terminated", frames: [], selectedFrame: null });
      expect(isOpen()).toBe(false);
      expect(document.activeElement).toBe(editor);
      expect(readHistory("evaluate")).toEqual(["total + tax"]);
    } finally {
      useProject.setState({ project: null });
      localStorage.clear();
    }
  });

  it("evaluates in the frame selected now, and waits for the frames of a new stop", async () => {
    evaluateIn.mockResolvedValue(ok("1"));
    const field = openFromEditor("count");
    patchSession({ frames: FRAMES, selectedFrame: 2 });
    await enter(field);
    expect(evaluateIn).toHaveBeenLastCalledWith(1, 2, "count", "repl");
    patchSession({ status: "running", frames: [], selectedFrame: null });
    expect(evaluateButton().disabled).toBe(true);
    patchSession({ status: "paused", stops: 1 });
    expect(evaluateButton().disabled).toBe(true);
    await enter(field);
    expect(evaluateIn).toHaveBeenCalledTimes(1);
    // Frames that can't be read don't come: evaluated without one.
    patchSession({ framesError: "no stack" });
    await enter(field);
    expect(evaluateIn).toHaveBeenLastCalledWith(1, null, "count", "repl");
    patchSession({ framesError: null, frames: FRAMES, selectedFrame: 3 });
    expect(evaluateButton().disabled).toBe(false);
    await enter(field);
    expect(evaluateIn).toHaveBeenLastCalledWith(1, 3, "count", "repl");
  });

  const outdated = () => screen.queryByText(/^This result is from an earlier stop, another frame/) !== null;
  const selectSession2 = () =>
    act(() =>
      useDebug.setState((s) => ({
        sessions: {
          ...s.sessions,
          2: { ...session, id: 2, frames: [{ ...session.frames[0]!, id: 9 }], selectedFrame: 9 },
        },
        active: 2,
      })),
    );

  it("evaluates in the session selected now, and closes with the last one", async () => {
    evaluateIn.mockResolvedValue(ok("1"));
    const field = openFromEditor("count");
    await enter(field);
    selectSession2();
    expect(outdated()).toBe(true);
    await enter(field);
    expect(evaluateIn).toHaveBeenLastCalledWith(2, 9, "count", "repl");
    expect(outdated()).toBe(false);
    // The selected one ends: its tab stays selected, and the dialog waits for a session that runs.
    const end = (id: number) =>
      act(() =>
        useDebug.setState((s) => ({ sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, status: "terminated" } } })),
      );
    end(2);
    expect(isOpen()).toBe(true);
    expect(evaluateButton().disabled).toBe(true);
    end(1);
    expect(isOpen()).toBe(false);
  });

  const menuOf = (row: HTMLElement) => {
    fireEvent.contextMenu(row);
    return useContextMenuStore.getState().menu!.items;
  };
  const labelOf = (item: MenuItem) => ("label" in item ? item.label : "|");
  const pick = (items: readonly MenuItem[], label: string) =>
    items.find((i) => labelOf(i) === label) as { run: () => void };

  it("a menu opened before another session stopped asks nothing of the result's session", async () => {
    evaluateIn.mockResolvedValue(ok("11"));
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      await enter(openFromEditor("queue.pop()"));
      const copy = pick(menuOf(screen.getByRole("treeitem")), "Copy Value");
      selectSession2();
      await act(async () => copy.run());
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("11"));
      expect(evaluateIn).toHaveBeenCalledTimes(1);
    } finally {
      act(() => hideContextMenu());
      vi.unstubAllGlobals();
    }
  });

  it("Jump to Source in a menu opened before another frame was selected opens nothing", async () => {
    evaluateIn.mockResolvedValue(ok("11"));
    const openFile = vi.fn();
    const editors = vi.spyOn(contributions, "maybeEditorService").mockReturnValue({ openFile } as never);
    try {
      const field = openFromEditor("count");
      patchSession({ frames: FRAMES, selectedFrame: 1 });
      await enter(field);
      const jump = pick(menuOf(screen.getByRole("treeitem")), "Jump to Source");
      patchSession({ selectedFrame: 2 });
      await act(async () => jump.run());
      expect(openFile).not.toHaveBeenCalled();
    } finally {
      act(() => hideContextMenu());
      editors.mockRestore();
    }
  });

  it("F4 on a result of another session stays where it is", async () => {
    evaluateIn.mockResolvedValue(ok("11"));
    await enter(openFromEditor("count"));
    const tree = screen.getByRole("tree", { name: "Evaluation result" });
    act(() => tree.focus());
    fireEvent.mouseDown(screen.getByRole("treeitem"), { button: 0 });
    const openFile = vi.fn();
    const editors = vi.spyOn(contributions, "maybeEditorService").mockReturnValue({ openFile } as never);
    try {
      await act(async () => focusedDebugView()!.jumpToSource!());
      expect(openFile).toHaveBeenCalledTimes(1);
      selectSession2();
      await act(async () => focusedDebugView()!.jumpToSource!());
      expect(openFile).toHaveBeenCalledTimes(1);
    } finally {
      editors.mockRestore();
    }
  });

  it("copies an outdated result as shown, without evaluating the expression again", async () => {
    evaluateIn.mockResolvedValue({
      status: "ok",
      data: {
        name: "r",
        value: "11",
        typeName: "int",
        variablesReference: 0,
        evaluateName: null,
        memoryReference: "0x1",
      },
    });
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      const field = openFromEditor("queue.pop()");
      const caps = { readMemory: true } as DebugSession["caps"];
      patchSession({ frames: FRAMES, selectedFrame: 1, caps });
      await enter(field);
      expect(outdated()).toBe(false);
      expect(menuOf(screen.getByRole("treeitem")).map(labelOf)).toEqual(
        expect.arrayContaining(["View Memory", "Jump to Source"]),
      );
      act(() => hideContextMenu());
      // Another frame of the same stop is another place too.
      selectFrame(2);
      expect(outdated()).toBe(true);
      fireEvent.contextMenu(screen.getByRole("treeitem"));
      const items = useContextMenuStore.getState().menu!.items;
      const labels = items.map((i) => ("label" in i ? i.label : "|"));
      expect(labels).not.toContain("Evaluate Expression…");
      expect(labels).not.toContain("View Memory");
      expect(labels).not.toContain("Jump to Source");
      const copy = items.find((i) => "label" in i && i.label === "Copy Value") as { run: () => void };
      await act(async () => copy.run());
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("11"));
      expect(evaluateIn).toHaveBeenCalledTimes(1);
      selectFrame(1);
      expect(outdated()).toBe(false);
    } finally {
      act(() => hideContextMenu());
      vi.unstubAllGlobals();
    }
  });

  it("a result of another session stays as text, also when it arrives after the switch", async () => {
    const answers: ((v: unknown) => void)[] = [];
    evaluateIn.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const order = (value: string) => ({
      status: "ok",
      data: { name: "r", value, typeName: "Order", variablesReference: 5, evaluateName: null },
    });
    const field = openFromEditor("order");
    await enter(field);
    await act(async () => answers[0]!(order("Order@1")));
    const row = () => screen.getByRole("treeitem");
    expect(row().getAttribute("aria-expanded")).toBe("false");
    await enter(field);
    selectSession2();
    expect(outdated()).toBe(true);
    expect(row().getAttribute("aria-expanded")).toBeNull();
    await act(async () => answers[1]!(order("Order@2")));
    expect(result()).toContain("Order@2");
    expect(outdated()).toBe(true);
    expect(row().getAttribute("aria-expanded")).toBeNull();
  });

  it("completes and evaluates in the frame of the session switched to, once it is suspended", async () => {
    vi.useFakeTimers();
    evaluateIn.mockResolvedValue(ok("1"));
    completions.mockResolvedValue({ status: "ok", data: [] });
    const field = openFromEditor("");
    const type = (text: string) =>
      act(() =>
        viewOf(field).dispatch({
          changes: { from: 0, to: viewOf(field).state.doc.length, insert: text },
          selection: { anchor: text.length },
          userEvent: "input.type",
        }),
      );
    type("cou");
    await enter(field);
    selectSession2();
    act(() =>
      useDebug.setState((s) => ({
        sessions: { ...s.sessions, 2: { ...s.sessions[2]!, status: "running", selectedFrame: null } },
      })),
    );
    evaluateIn.mockClear();
    completions.mockClear();
    type("coun");
    await act(() => vi.advanceTimersByTimeAsync(300));
    await enter(field);
    expect(evaluateButton().disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain("available while the program is suspended");
    expect(evaluateIn).not.toHaveBeenCalled();
    expect(completions).not.toHaveBeenCalled();
    act(() =>
      useDebug.setState((s) => ({
        sessions: { ...s.sessions, 2: { ...s.sessions[2]!, status: "paused", selectedFrame: 9 } },
      })),
    );
    expect(evaluateButton().disabled).toBe(false);
    type("count");
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(completions.mock.lastCall!.slice(0, 2)).toEqual([2, 9]);
    await enter(field);
    expect(evaluateIn).toHaveBeenLastCalledWith(2, 9, "count", "repl");
  });

  /** Evaluates `order`, whose value has the field `total`, and opens it. */
  const openOrder = async () => {
    let total = "1";
    evaluateIn.mockResolvedValue({
      status: "ok",
      data: { name: "r", value: "Order@1", typeName: "Order", variablesReference: 5, evaluateName: null },
    });
    variables.mockImplementation(async () => ({
      status: "ok",
      data: [
        { name: "total", value: total, typeName: "int", variablesReference: 0, evaluateName: "order.total" },
        { name: "customer", value: "Customer@2", typeName: "Customer", variablesReference: 6, evaluateName: null },
      ],
    }));
    setVariable.mockImplementation(async (...args: unknown[]) => {
      total = args.at(-1) as string;
      return { status: "ok", data: { name: "total", value: total, typeName: "int", variablesReference: 0 } };
    });
    const field = openFromEditor("order");
    await enter(field);
    const tree = screen.getByRole("tree", { name: "Evaluation result" });
    await act(async () => void fireEvent.mouseDown(tree.querySelector("[data-tree-toggle]")!, { button: 0 }));
    await vi.waitFor(() => expect(result()).toContain("total"));
    const row = (name: RegExp) => screen.getByRole("treeitem", { name });
    return { field, tree, row };
  };
  const setValueOf = async (row: HTMLElement) => {
    fireEvent.contextMenu(row);
    const items = useContextMenuStore.getState().menu!.items;
    const set = items.find((i) => "label" in i && i.label?.startsWith("Set Value")) as { run: () => void } | undefined;
    act(() => hideContextMenu());
    return set;
  };

  it("⌘Enter sets a value in the result, which shows it without evaluating the expression again", async () => {
    const { row } = await openOrder();
    const set = await setValueOf(row(/^total/));
    act(() => set!.run());
    const input = screen.getByRole("textbox", { name: "New value of total" });
    fireEvent.change(input, { target: { value: "2" } });
    await act(async () => void fireEvent.keyDown(input, { key: "Enter", metaKey: true }));
    expect(setVariable).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(row(/^total/).textContent).toContain("2"));
    expect(outdated()).toBe(false);
    expect(evaluateIn).toHaveBeenCalledTimes(1);
  });

  /** Evaluates to an object and opens it. */
  const openResult = async (over: object = {}) => {
    evaluateIn.mockResolvedValue({
      status: "ok",
      data: { name: "r", value: "Order@1", typeName: "Order", variablesReference: 5, evaluateName: null, ...over },
    });
    await enter(openFromEditor("order"));
    const toggle = screen.getByRole("tree", { name: "Evaluation result" }).querySelector("[data-tree-toggle]")!;
    await act(async () => void fireEvent.mouseDown(toggle, { button: 0 }));
  };

  it("a late answer of an earlier read doesn't replace what was read after a value changed", async () => {
    const answers: ((v: unknown) => void)[] = [];
    variables.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const total = (value: string) => ({
      status: "ok",
      data: [{ name: "total", value, typeName: "int", variablesReference: 0, evaluateName: null }],
    });
    await openResult();
    act(() => useDebug.setState((s) => ({ stopSeq: s.stopSeq + 1 })));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!(total("22")));
    await act(async () => answers[0]!(total("11")));
    expect(result()).toContain("22");
    expect(variables).toHaveBeenCalledTimes(2);
  });

  it("a step while a lazy value is computed reads nothing by its reference afterwards", async () => {
    let answer!: (v: unknown) => void;
    resolveVariable.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await openResult({ lazy: true });
    expect(resolveVariable).toHaveBeenCalledTimes(1);
    patchSession({ status: "running", frames: [], selectedFrame: null });
    await act(async () =>
      answer({ status: "ok", data: { name: "r", value: "Order@1", typeName: "Order", variablesReference: 6 } }),
    );
    expect(variables).not.toHaveBeenCalled();
  });

  it("History offers what was evaluated elsewhere since the dialog opened", () => {
    const { project } = useProject.getState();
    useProject.setState({ project: { root: "/p" } as never });
    try {
      openFromEditor();
      act(() => editor.focus());
      pushHistory("evaluate", "count");
      fireEvent.click(screen.getByRole("button", { name: "History" }));
      expect(screen.getByRole("menuitem", { name: "count" })).toBeTruthy();
    } finally {
      useProject.setState({ project });
      localStorage.clear();
    }
  });

  it("keeps what was opened after a step, and reads and sets nothing more of it", async () => {
    const { field, row } = await openOrder();
    const set = await setValueOf(row(/^total/));
    expect(row(/^customer/).getAttribute("aria-expanded")).toBe("false");
    const stillThere = () => {
      expect(outdated()).toBe(true);
      expect(result()).toContain("total");
      expect(row(/^customer/).getAttribute("aria-expanded")).toBeNull();
    };
    patchSession({ status: "running", frames: [], selectedFrame: null });
    stillThere();
    patchSession({ status: "paused", stops: 1, frames: FRAMES, selectedFrame: 1 });
    act(() => useDebug.setState((s) => ({ stopSeq: s.stopSeq + 1 })));
    stillThere();
    // From a menu that was already open.
    act(() => set!.run());
    expect(screen.queryByRole("textbox", { name: "New value of total" })).toBeNull();
    expect(await setValueOf(row(/^total/))).toBeUndefined();
    expect(variables).toHaveBeenCalledTimes(1);
    expect(setVariable).not.toHaveBeenCalled();
    await enter(field);
    expect(outdated()).toBe(false);
  });

  it("a result that arrives after a change of frame is marked as from another one", async () => {
    let answer = (_: unknown) => {};
    evaluateIn.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const field = openFromEditor("count");
    patchSession({ frames: FRAMES, selectedFrame: 1 });
    await enter(field);
    selectFrame(3);
    await act(async () => answer(ok("1")));
    expect(outdated()).toBe(true);
  });

  it("a slow result doesn't replace a newer one", async () => {
    const answers: ((v: unknown) => void)[] = [];
    evaluateIn.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const field = openFromEditor("slow");
    await enter(field);
    setFieldText(field, "fast");
    await enter(field);
    await act(async () => answers[1]!(ok("22")));
    await act(async () => answers[0]!(ok("11")));
    expect(result()).toContain("22");
    expect(result()).not.toContain("11");
  });

  it("opening it again shows the new expression in the same dialog; without one, what was typed stays", async () => {
    evaluateIn.mockResolvedValue(ok("41"));
    const field = openFromEditor("count");
    await enter(field);
    act(() => editor.focus());
    act(() => openEvaluateDialog(""));
    await frameFlush();
    expect(document.activeElement).toBe(field);
    expect(fieldValue(field)).toBe("count");
    expect(result()).toContain("41");
    // The shortcut pressed in the field itself: the editor's expression doesn't replace the typed one.
    act(() => openEvaluateDialog("other"));
    await frameFlush();
    expect(fieldValue(field)).toBe("count");
    act(() => editor.focus());
    act(() => openEvaluateDialog("total"));
    await frameFlush();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.activeElement).toBe(field);
    expect(fieldValue(field)).toBe("total");
    expect(viewOf(field).state.selection.main.to).toBe(5);
    expect(result()).toBe("");
    act(() => void undo(viewOf(field)));
    expect(fieldValue(field)).toBe("count");
  });

  const tab = (field: HTMLElement, init: object = {}) => fireEvent.keyDown(field, { key: "Tab", keyCode: 9, ...init });
  const select = (field: HTMLElement, anchor: number, head = anchor) =>
    act(() => viewOf(field).dispatch({ selection: { anchor, head } }));

  it("Tab indents and ⇧Tab unindents, a selection by whole lines", () => {
    const field = openFromEditor("if (a)\nb++;");
    select(field, 7);
    expect(tab(field)).toBe(false);
    expect(fieldValue(field)).toBe("if (a)\n    b++;");
    expect(document.activeElement).toBe(field);
    select(field, 0, 15);
    tab(field);
    expect(fieldValue(field)).toBe("    if (a)\n        b++;");
    tab(field, { shiftKey: true });
    tab(field, { shiftKey: true });
    expect(fieldValue(field)).toBe("if (a)\nb++;");
  });

  it("indents by the project's indent size", () => {
    useProject.setState({ settings: { editor: { tabSize: 2, insertSpaces: true } } as never });
    try {
      const field = openFromEditor("a\nb");
      select(field, 0);
      tab(field);
      expect(fieldValue(field)).toBe("  a\nb");
      act(() => useProject.setState({ settings: { editor: { tabSize: 4, insertSpaces: false } } as never }));
      select(field, 0);
      tab(field);
      expect(fieldValue(field)).toBe("\t  a\nb");
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("indenting lines doesn't ask for completions, which the next Tab would insert", async () => {
    vi.useFakeTimers();
    const field = openFromEditor("a;\ncl");
    select(field, 0, 5);
    tab(field);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(completions).not.toHaveBeenCalled();
  });

  it("an indent drops the completions still on their way, which the next Tab would insert", async () => {
    vi.useFakeTimers();
    let answer = (_: unknown) => {};
    completions.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const field = openFromEditor("x\n");
    act(() =>
      viewOf(field).dispatch({ changes: { from: 2, insert: "cl" }, selection: { anchor: 4 }, userEvent: "input.type" }),
    );
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(1);
    tab(field);
    await act(async () =>
      answer({ status: "ok", data: [{ label: "clientId", text: null, kind: null, sortText: null }] }),
    );
    tab(field);
    expect(fieldValue(field)).toMatch(/^x\ncl +$/);
  });

  const esc = (field: HTMLElement) => fireEvent.keyDown(field, { key: "Escape", keyCode: 27 });

  it("where Tab indents, Escape then Tab moves the focus, and Escape twice closes", () => {
    const field = openFromEditor("if (a)\nb++;");
    esc(field);
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(field);
    tab(field);
    expect(fieldValue(field)).toBe("if (a)\nb++;");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "History" }));
    act(() => field.focus());
    // Another key in between: Tab indents again, and one Escape doesn't close.
    esc(field);
    fireEvent.keyDown(field, { key: "ArrowRight", keyCode: 39 });
    esc(field);
    expect(isOpen()).toBe(true);
    fireEvent.keyDown(field, { key: "ArrowRight", keyCode: 39 });
    select(field, 7);
    tab(field);
    expect(fieldValue(field)).toBe("if (a)\n    b++;");
    esc(field);
    esc(field);
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(editor);
  });

  it("with Vim mode on, Escape leaves Insert mode first, then does as without Vim", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      const field = openFromEditor("a\nb");
      fireEvent.keyDown(field, { key: "i" });
      esc(field);
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("normal");
      esc(field);
      tab(field);
      expect(fieldValue(field)).toBe("a\nb");
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "History" }));
      act(() => field.focus());
      fireEvent.keyDown(field, { key: "l" });
      esc(field);
      expect(isOpen()).toBe(true);
      esc(field);
      expect(isOpen()).toBe(false);
    } finally {
      dispose();
    }
  });

  it("while the completion list is open, Tab inserts and Escape only closes the list", async () => {
    completions.mockResolvedValue({
      status: "ok",
      data: [{ label: "clientId", text: null, kind: null, sortText: null }],
    });
    const field = openFromEditor("x\ncl");
    const complete = async () => {
      select(field, viewOf(field).state.doc.length);
      await act(async () => void fireEvent.keyDown(field, { key: " ", ctrlKey: true }));
      await screen.findByRole("option", { name: /clientId/ });
    };
    await complete();
    esc(field);
    expect(screen.queryByRole("option")).toBeNull();
    expect(isOpen()).toBe(true);
    tab(field);
    expect(fieldValue(field)).toMatch(/^x\ncl +$/);
    setFieldText(field, "x\ncl");
    await complete();
    tab(field);
    expect(fieldValue(field)).toBe("x\nclientId");
    expect(document.activeElement).toBe(field);
  });

  it("in one line, Tab moves the focus round the dialog", () => {
    const field = openFromEditor("a");
    tab(field, { shiftKey: true });
    expect(fieldValue(field)).toBe("a");
    const before = document.activeElement as HTMLElement;
    expect(before).not.toBe(field);
    expect(dialog().contains(before)).toBe(true);
    tab(before);
    expect(document.activeElement).toBe(field);
    // Round the ends, never out of the dialog.
    let at = document.activeElement as HTMLElement;
    const seen = new Set<Element>();
    while (!seen.has(at)) {
      seen.add(at);
      tab(at);
      at = document.activeElement as HTMLElement;
      expect(dialog().contains(at)).toBe(true);
    }
    expect(at).toBe(field);
    expect(seen).toContain(evaluateButton());
  });

  it("with Vim mode on, Tab indents in every mode, as in the project's other Vim editors", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      await vi.waitFor(() => expect(useEditorRegistry.getState().contributions.has("vim")).toBe(true), {
        timeout: 5000,
      });
      const field = openFromEditor("a\nb");
      tab(field);
      expect(fieldValue(field)).toBe("    a\nb");
      tab(field, { shiftKey: true });
      expect(fieldValue(field)).toBe("a\nb");
      for (const key of ["g", "g", "V", "j"]) fireEvent.keyDown(field, { key });
      tab(field);
      expect(fieldValue(field)).toBe("    a\n    b");
      fireEvent.keyDown(field, { key: "Escape" });
      for (const key of ["g", "g", "0", "i"]) fireEvent.keyDown(field, { key });
      tab(field);
      expect(fieldValue(field)).toBe("        a\n    b");
      expect(field.closest("[data-vim-mode]")?.getAttribute("data-vim-mode")).toBe("insert");
    } finally {
      dispose();
    }
  });
});
