import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const runnerOf = (): CommitRunner => ({
  emptyError: false,
  canCommit: true,
  canPush: true,
  run: vi.fn(async () => {}),
});

const viewOf = (): EditorView => {
  const el = document.querySelector<HTMLElement>('[aria-label="Commit message"]');
  if (!el) throw new Error("message field not rendered");
  const view = EditorView.findFromDOM(el);
  if (!view) throw new Error("message field is not an editor");
  return view;
};

describe("Commit message field bracket pair backspace (#14140)", () => {
  beforeEach(() => {
    localStorage.clear();
    useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status: [] });
    useCommit.setState({ message: "", amend: false, amendPreview: null, author: "" });
  });

  it("removes both empty parentheses on Backspace inside fix(|)", () => {
    useCommit.setState({ message: "fix()" });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: 4 } });
    });
    fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
    expect(view.state.doc.toString()).toBe("fix");
    expect(useCommit.getState().message).toBe("fix");
    expect(view.state.selection.main.head).toBe(3);
  });

  it("removes matching empty square and curly brackets on Backspace", () => {
    for (const [initial, pos, expected] of [
      ["chore[]", 6, "chore"],
      ["feat{}", 5, "feat"],
    ] as const) {
      useCommit.setState({ message: initial });
      const { unmount } = render(<CommitMessageField runner={runnerOf()} />);
      const view = viewOf();
      act(() => {
        view.focus();
        view.dispatch({ selection: { anchor: pos } });
      });
      fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
      expect(view.state.doc.toString()).toBe(expected);
      expect(useCommit.getState().message).toBe(expected);
      unmount();
    }
  });

  it("only removes the preceding character when brackets are not an empty pair", () => {
    useCommit.setState({ message: "fix(a)" });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: 5 } });
    });
    fireEvent.keyDown(view.contentDOM, { key: "Backspace" });
    expect(view.state.doc.toString()).toBe("fix()");
    expect(useCommit.getState().message).toBe("fix()");
  });
});
