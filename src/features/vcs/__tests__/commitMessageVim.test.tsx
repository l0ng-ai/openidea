/** The commit message field on an editor: Vim works in it, Esc goes to Vim first (#7024). */
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { activate as activateVim } from "@/features/vim";
import { useVimSettings } from "@/features/vim/settings";
import { registerAction } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { installImeKeyGuard } from "@/platform/ime";
import { Dialog } from "@/ui/Dialog";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const runnerOf = (): CommitRunner & { run: (push: boolean) => Promise<void> } => ({
  emptyError: false,
  clearEmptyError: vi.fn(),
  canCommit: true,
  run: vi.fn(async () => {}),
});

const contentOf = () => {
  const el = document.querySelector<HTMLElement>('[aria-label="Commit message"]');
  if (!el) throw new Error("message field not rendered");
  return el;
};

const viewOf = (): EditorView => {
  const view = EditorView.findFromDOM(contentOf());
  if (!view) throw new Error("message field is not an editor");
  return view;
};

/** Waits until Vim mode's contribution has reached the field (the engine loads lazily). */
const untilVim = async (): Promise<EditorView> => {
  const view = viewOf();
  await vi.waitFor(() => expect(view.dom.getAttribute("data-openidea-vim")).toBeTruthy(), { timeout: 5000 });
  return view;
};

describe("Commit message field on an editor (#7024)", () => {
  beforeEach(() => {
    localStorage.clear();
    useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status: [] });
    useCommit.setState({ message: "", amend: false, amendPreview: null, author: "" });
  });
  afterEach(() => {
    useVimSettings.setState({ enabled: false, handlers: {} }, true);
  });

  it("is an editor textbox with the field's name and placeholder", () => {
    render(<CommitMessageField runner={runnerOf()} />);
    expect(contentOf().getAttribute("role")).toBe("textbox");
    expect(contentOf().getAttribute("placeholder")).toBeNull();
    expect(document.querySelector(".cm-placeholder")?.textContent).toBe("Commit Message");
  });

  it("with Vim mode off, Esc leaves the field for the editor, as before", () => {
    const runner = runnerOf();
    render(<CommitMessageField runner={runner} />);
    const view = viewOf();
    act(() => view.focus());
    expect(document.activeElement).toBe(view.contentDOM);
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(document.activeElement).not.toBe(view.contentDOM);
  });

  it.each(["Ctrl", "Meta"])(
    "%s+Enter commits once from a modal message without splitting either editor",
    async (mod) => {
      const runner = runnerOf();
      const split = vi.fn();
      const before = useKeymap.getState().overrides;
      const dispose = registerAction({
        id: "test.splitLine",
        title: "Split Line",
        when: "textEditorActive && popupOpen && !suspendEditorKeys",
        run: split,
      });
      useKeymap.setState({ overrides: { "test.splitLine": [mod + "+Enter"] } });
      setContext("textEditorActive", true);
      const stop = installKeyboardDispatcher(window);
      try {
        render(
          <Dialog open title="Commit" onClose={() => {}}>
            <CommitMessageField runner={runner} />
          </Dialog>,
        );
        const view = viewOf();
        expect(document.activeElement).toBe(view.contentDOM);
        fireEvent.keyDown(view.contentDOM, {
          key: "Enter",
          code: "Enter",
          ctrlKey: mod === "Ctrl",
          metaKey: mod === "Meta",
        });
        await Promise.resolve();
        expect(split).not.toHaveBeenCalled();
        expect(runner.run).toHaveBeenCalledExactlyOnceWith(false);
        expect(view.state.doc.toString()).toBe("");
      } finally {
        stop();
        clearContext("textEditorActive");
        useKeymap.setState({ overrides: before });
        dispose();
      }
    },
  );

  it("Meta+Enter commits from the field", () => {
    const runner = runnerOf();
    render(<CommitMessageField runner={runner} />);
    const view = viewOf();
    act(() => view.focus());
    fireEvent.keyDown(view.contentDOM, { key: "Enter", metaKey: true });
    expect(runner.run).toHaveBeenCalledWith(false);
  });

  it("with Vim mode on, Esc leaves Insert mode in the field and keeps the focus", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      act(() => useCommit.setState({ message: "hello" }));
      render(<CommitMessageField runner={runnerOf()} />);
      const view = await untilVim();
      act(() => view.focus());
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("insert");
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(view.dom.getAttribute("data-vim-mode")).toBe("normal");
      expect(document.activeElement).toBe(view.contentDOM);
      // An operator acts on the message itself (dd deletes the first line).
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      fireEvent.keyDown(view.contentDOM, { key: "d" });
      expect(useCommit.getState().message).toBe("");
    } finally {
      dispose();
    }
  });

  it("with Vim mode on, a further Esc in Normal mode returns the focus to the editor", async () => {
    useVimSettings.setState({ enabled: true, handlers: {} }, true);
    const dispose = activateVim();
    try {
      render(<CommitMessageField runner={runnerOf()} />);
      const view = await untilVim();
      act(() => view.focus());
      fireEvent.keyDown(view.contentDOM, { key: "i" });
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(document.activeElement).toBe(view.contentDOM);
      fireEvent.keyDown(view.contentDOM, { key: "Escape" });
      expect(document.activeElement).not.toBe(view.contentDOM);
    } finally {
      dispose();
    }
  });
  it.each([false, true])(
    "the Esc that cancels an IME composition stays with the input method (Vim mode %s)",
    async (vim) => {
      useVimSettings.setState({ enabled: vim, handlers: {} }, true);
      const disposeVim = activateVim();
      const unguard = installImeKeyGuard();
      try {
        render(<CommitMessageField runner={runnerOf()} />);
        const view = vim ? await untilVim() : viewOf();
        act(() => view.focus());
        if (vim) fireEvent.keyDown(view.contentDOM, { key: "i" });
        fireEvent.compositionStart(view.contentDOM);
        fireEvent.keyDown(view.contentDOM, { key: "Escape", keyCode: 229, isComposing: true });
        expect(document.activeElement).toBe(view.contentDOM);
        if (vim)
          expect(
            view.dom.getAttribute("data-vim-mode") ??
              view.dom.closest("[data-vim-mode]")?.getAttribute("data-vim-mode"),
          ).toBe("insert");
      } finally {
        unguard();
        disposeVim();
      }
    },
  );

  it("Toggle Case changes the selection or the word at the caret, as one undoable edit", () => {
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
      useCommit.setState({ message: "fix fooBar now" });
      render(<CommitMessageField runner={runnerOf()} />);
      const view = viewOf();
      act(() => view.focus());
      act(() => view.dispatch({ selection: { anchor: 6 } }));
      fireEvent.keyDown(view.contentDOM, { key: "U", code: "KeyU", metaKey: true, shiftKey: true });
      expect(view.state.doc.toString()).toBe("fix FOOBAR now");
      expect([view.state.selection.main.from, view.state.selection.main.to]).toEqual([4, 10]);
      expect(useCommit.getState().message).toBe("fix FOOBAR now");
      act(() => void undo(view));
      expect(view.state.doc.toString()).toBe("fix fooBar now");
    } finally {
      uninstall();
      disposeAction();
      useKeymap.setState({ overrides: {} });
    }
  });
});
