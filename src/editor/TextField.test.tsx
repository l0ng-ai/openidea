/** The editor-based text field: Vim goes first on Escape, the field stays controlled. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { activate as activateVim } from "@/features/vim";
import { useVimSettings } from "@/features/vim/settings";
import { useFormFactor } from "@/platform/formFactor";
import { TextField, type TextFieldHandle } from "./TextField";

const contentOf = (label: string) => {
  const el = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!el) throw new Error("field not rendered");
  return el;
};

const viewOf = (label: string): EditorView => {
  const view = EditorView.findFromDOM(contentOf(label));
  if (!view) throw new Error("not an editor field");
  return view;
};

/** Waits until Vim mode's contribution has reached the field (the engine loads lazily). */
const untilVim = async (label: string): Promise<EditorView> => {
  const view = viewOf(label);
  await vi.waitFor(() => expect(view.dom.getAttribute("data-openidea-vim")).toBeTruthy(), { timeout: 5000 });
  return view;
};

/** Parent stores the text, like the commit message store does. */
function renderControlled(label: string, initial: string) {
  const onChange = vi.fn();
  function Holder() {
    const [text, setText] = useState(initial);
    return (
      <TextField
        path="test://field"
        ariaLabel={label}
        value={text}
        onChange={(t) => {
          onChange(t);
          setText(t);
        }}
      />
    );
  }
  render(<Holder />);
  return { onChange };
}

/** Parent owns the value outright: rerender replaces it from the outside. */
function renderStatic(label: string, initial: string) {
  const onChange = vi.fn();
  function Holder({ text }: { text: string }) {
    return <TextField path="test://field" ariaLabel={label} value={text} onChange={onChange} />;
  }
  const { rerender } = render(<Holder text={initial} />);
  return { rerender: (next: string) => rerender(<Holder text={next} />) };
}

/** A controlled field exposing the handle, for focus and view assertions. */
function renderHandleField(label: string, initial: string) {
  function Holder() {
    const [text, setText] = useState(initial);
    const ref = useRef<TextFieldHandle>(null);
    return (
      <>
        <TextField path="test://field" ariaLabel={label} value={text} onChange={setText} ref={ref} />
        <button onClick={() => ref.current?.focus()}>focus field</button>
      </>
    );
  }
  render(<Holder />);
}

afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  useVimSettings.setState({ enabled: false, handlers: {} }, true);
});

describe("TextField", () => {
  it("is a focusable editor textbox that reports typed text", () => {
    const { onChange } = renderControlled("Field", "");
    const view = viewOf("Field");
    expect(contentOf("Field").getAttribute("role")).toBe("textbox");
    act(() => {
      view.focus();
      view.dispatch(view.state.replaceSelection("typed"), { userEvent: "input.type" });
    });
    expect(view.state.doc.toString()).toBe("typed");
    expect(onChange).toHaveBeenLastCalledWith("typed");
  });

  it("paints its caret in the theme's caret colour, not CodeMirror's black (#7433)", () => {
    renderControlled("Field", "");
    expect(getComputedStyle(contentOf("Field")).caretColor).toBe("var(--caret, var(--fg-strong))");
  });

  it("follows an external value change", () => {
    const { rerender } = renderStatic("Field", "first");
    const view = viewOf("Field");
    expect(view.state.doc.toString()).toBe("first");
    rerender("second");
    expect(view.state.doc.toString()).toBe("second");
  });

  it("keeps the focus in the field while Vim is off and Esc still leaves it", () => {
    renderHandleField("Field", "text");
    const view = viewOf("Field");
    act(() => view.focus());
    expect(document.activeElement).toBe(view.contentDOM);
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(document.activeElement).not.toBe(view.contentDOM);
  });

  it("with Vim mode on, Esc leaves Insert mode and keeps the focus in the field", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const disposeVim = activateVim();
    try {
      renderHandleField("Field", "hello");
      const view = await untilVim("Field");
      act(() => view.focus());
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
      expect(document.activeElement).toBe(view.contentDOM);
    } finally {
      disposeVim();
    }
  });

  it("with Vim mode on, a further Esc in Normal mode returns the focus (explicit)", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const disposeVim = activateVim();
    try {
      renderHandleField("Field", "hello");
      const view = await untilVim("Field");
      act(() => view.focus());
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(document.activeElement).not.toBe(view.contentDOM);
    } finally {
      disposeVim();
    }
  });

  it("with Vim mode on, operators edit the field's text (dd)", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const disposeVim = activateVim();
    try {
      const { onChange } = renderControlled("Field", "subject\nbody");
      const view = await untilVim("Field");
      act(() => {
        view.focus();
        view.dispatch({ selection: { anchor: 0 } });
      });
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      expect(view.state.doc.toString()).toBe("body");
      expect(onChange).toHaveBeenLastCalledWith("body");
    } finally {
      disposeVim();
    }
  });

  it("takes no edits while read-only, and reports caret moves that don't change the text", () => {
    const onSelectionChange = vi.fn();
    function Holder({ readOnly }: { readOnly: boolean }) {
      const [text, setText] = useState("hello");
      return (
        <TextField
          path="test://field"
          ariaLabel="Field"
          value={text}
          onChange={setText}
          readOnly={readOnly}
          onSelectionChange={onSelectionChange}
        />
      );
    }
    const { rerender } = render(<Holder readOnly={false} />);
    const view = viewOf("Field");
    act(() => view.dispatch({ selection: { anchor: 2 } }));
    expect(onSelectionChange).toHaveBeenCalledWith(2, view);
    rerender(<Holder readOnly />);
    expect(view.state.readOnly).toBe(true);
    expect(contentOf("Field").getAttribute("contenteditable")).toBe("false");
    rerender(<Holder readOnly={false} />);
    expect(view.state.readOnly).toBe(false);
  });

  it("with Vim mode on, gives a key to onKeyDownFirst before Vim and to onKeyDown after it", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const disposeVim = activateVim();
    const first = vi.fn((e: KeyboardEvent) => e.key === "ArrowDown");
    const after = vi.fn((_e: KeyboardEvent) => false);
    try {
      function Holder() {
        const [text, setText] = useState("one\ntwo");
        return (
          <TextField
            path="test://field"
            ariaLabel="Field"
            value={text}
            onChange={setText}
            onKeyDownFirst={first}
            onKeyDown={after}
          />
        );
      }
      render(<Holder />);
      const view = await untilVim("Field");
      act(() => view.focus());
      act(() => view.dispatch({ selection: { anchor: 0 } }));
      fireEvent.keyDown(view.contentDOM, { key: "ArrowDown" });
      expect(first).toHaveBeenCalledTimes(1);
      expect(view.state.selection.main.head).toBe(0);
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
      expect(after.mock.calls.some(([e]) => e.key === "Escape" && !e.defaultPrevented)).toBe(false);
    } finally {
      disposeVim();
    }
  });

  it("handles undo and redo from historyBeforeInput events", () => {
    renderControlled("Field", "start");
    const view = viewOf("Field");
    act(() => {
      view.focus();
      view.dispatch({ changes: { from: 5, insert: " edited" }, userEvent: "input.type" });
    });
    expect(view.state.doc.toString()).toBe("start edited");
    act(() => {
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }));
    });
    expect(view.state.doc.toString()).toBe("start");
    act(() => {
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyRedo", cancelable: true }));
    });
    expect(view.state.doc.toString()).toBe("start edited");
  });

  it("enables mobile autocorrect and predictive text only for prose (spellCheck) fields on touch devices", () => {
    function Pair() {
      const [a, setA] = useState("");
      const [b, setB] = useState("");
      return (
        <>
          <TextField path="test://prose" ariaLabel="Commit message" spellCheck value={a} onChange={setA} />
          <TextField path="test://code" ariaLabel="Expression" value={b} onChange={setB} />
        </>
      );
    }
    render(<Pair />);
    const prose = contentOf("Commit message");
    const code = contentOf("Expression");

    // Desktop keeps autocorrect, autocapitalize, and writing suggestions off.
    expect(prose.getAttribute("spellcheck")).toBe("true");
    expect(prose.getAttribute("autocorrect")).toBe("off");
    expect(prose.getAttribute("autocapitalize")).toBe("off");
    expect(prose.getAttribute("writingsuggestions")).toBe("false");
    expect(code.getAttribute("spellcheck")).toBe("false");
    expect(code.getAttribute("autocorrect")).toBe("off");

    // Touch enables them on prose fields while keeping technical fields strictly off.
    act(() => useFormFactor.setState({ formFactor: "phone", touch: true }));
    expect(prose.getAttribute("spellcheck")).toBe("true");
    expect(prose.getAttribute("autocorrect")).toBe("on");
    expect(prose.getAttribute("autocapitalize")).toBe("sentences");
    expect(prose.getAttribute("writingsuggestions")).toBe("true");

    expect(code.getAttribute("spellcheck")).toBe("false");
    expect(code.getAttribute("autocorrect")).toBe("off");
    expect(code.getAttribute("autocapitalize")).toBe("off");
    expect(code.getAttribute("writingsuggestions")).toBe("false");
  });
});
