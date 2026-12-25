/** The Evaluate dialog's expression field is an editor field: Vim works in it (#11691). */
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { deleteGroupBackward, undo } from "@codemirror/commands";
import { useEditorRegistry } from "@/editor/api";
import { activate as activateEditor } from "@/editor/core";
import { editorController } from "@/editor/core/controller";

const { evaluateIn, completions } = vi.hoisted(() => ({ evaluateIn: vi.fn(), completions: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, debugEvaluateIn: evaluateIn, debugCompletions: completions } };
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
import { openEvaluateDialog, useOverlays } from "../ui/popoverStore";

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

  it("keeps no colours for another session or after the session ends", async () => {
    const field = openAtFrame(1, FRAGMENT);
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    const running: Partial<DebugSession> = { status: "running", frames: [], selectedFrame: null };
    patchSession(running);
    act(() =>
      useDebug.setState((s) => ({ sessions: { ...s.sessions, 2: { ...session, ...running, id: 2 } }, active: 2 })),
    );
    expect(coloured(field)).toEqual([]);
    act(() => useDebug.setState({ active: 1 }));
    patchSession({ status: "paused", frames: FRAMES, selectedFrame: 1 });
    await vi.waitFor(() => expect(keywords(field)).toEqual(JAVA));
    patchSession({ ...running, status: "terminated" });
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
