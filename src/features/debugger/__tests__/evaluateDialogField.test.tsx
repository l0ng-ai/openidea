/** The Evaluate dialog's expression field is an editor field: Vim works in it (#11691). */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

const { evaluateIn } = vi.hoisted(() => ({ evaluateIn: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, debugEvaluateIn: evaluateIn } };
});

import { activate as activateVim } from "@/features/vim";
import { useVimSettings } from "@/features/vim/settings";
import { setFieldText } from "@/test/editorField";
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

const open = () => {
  useDebug.setState({ sessions: { 1: session }, active: 1 });
  render(<DebuggerOverlays />);
  act(() => openEvaluateDialog());
  const field = screen.getByRole("textbox", { name: "Expression" });
  const view = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
  act(() => view.focus());
  return { field, view };
};

afterEach(() => {
  act(() => useOverlays.setState({ evaluate: null }));
  useVimSettings.setState({ enabled: false, handlers: {} }, true);
  evaluateIn.mockReset();
});

describe("Evaluate dialog field", () => {
  it("evaluates the whole multi-line text on Enter", async () => {
    evaluateIn.mockResolvedValue({
      status: "ok",
      data: { name: "r", value: "2", typeName: "int", variablesReference: 0, evaluateName: null },
    });
    const { field } = open();
    const fragment = "int a = 1;\nif (a > 0) {\n    a++;\n}\na";
    setFieldText(field, fragment);
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(evaluateIn).toHaveBeenCalledWith(1, 7, fragment, "repl");
  });

  it("with Vim mode off, Esc closes the dialog", () => {
    const { field } = open();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(useOverlays.getState().evaluate).toBeNull();
  });

  it("with Vim mode on, Esc leaves Insert mode and keeps the dialog; Esc in Normal mode closes it", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      const { field, view } = open();
      await vi.waitFor(() => expect(view.dom.getAttribute("data-openidea-vim")).toBeTruthy(), { timeout: 5000 });
      fireEvent.keyDown(field, { key: "i" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
      fireEvent.keyDown(field, { key: "Escape" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
      expect(useOverlays.getState().evaluate).not.toBeNull();
      fireEvent.keyDown(field, { key: "Escape" });
      expect(useOverlays.getState().evaluate).toBeNull();
    } finally {
      dispose();
    }
  });
});
