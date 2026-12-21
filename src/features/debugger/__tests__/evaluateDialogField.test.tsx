/** The Evaluate dialog's expression field is an editor field: Vim works in it (#11691). */
import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { useEditorRegistry } from "@/editor/api";

const { evaluateIn, completions } = vi.hoisted(() => ({ evaluateIn: vi.fn(), completions: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, debugEvaluateIn: evaluateIn, debugCompletions: completions } };
});

import { activate as activateVim } from "@/features/vim";
import { useVimSettings } from "@/features/vim/settings";
import { fieldValue, setFieldText } from "@/test/editorField";
import { useDebug, type DebugSession } from "../state";
import { DebuggerOverlays } from "../ui/Overlays";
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

const open = (expression = "", status: DebugSession["status"] = "paused") => {
  useDebug.setState({ sessions: { 1: { ...session, status } }, active: 1 });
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

  it("selects the seeded text on first focus only", () => {
    const field = open("alpha + beta");
    const view = viewOf(field);
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(12);
    act(() => view.dispatch({ selection: { anchor: 8 } }));
    act(() => field.blur());
    act(() => field.focus());
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBe(8);
  });

  it("takes an expression with CRLF line ends", () => {
    const field = open("int a = 3;\r\na");
    expect(fieldValue(field)).toBe("int a = 3;\na");
  });

  it("keeps the dialog open on the Esc that cancels an IME composition", () => {
    const field = open("count + 1");
    fireEvent.keyDown(field, { key: "Escape", keyCode: 229, isComposing: true });
    expect(isOpen()).toBe(true);
  });

  it("updates its placeholder when the program pauses", () => {
    open("", "running");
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
});
