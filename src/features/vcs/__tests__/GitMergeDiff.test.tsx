import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { acquirePopup } from "@/ui/popupState";
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsFileAt: async (path: string, rev: string) => ({
        status: "ok",
        data: path.endsWith("long.ts")
          ? LINES.map((line, i) =>
              (rev === "left" && i === 1) || (rev === "right" && i === 7) ? `${line} // ${rev}` : line,
            ).join("\n")
          : `const value = ${rev === "merge" ? 3 : rev === "left" ? 1 : 2};\n`,
      }),
    },
  };
});
import { GitMergeDiff } from "../GitMergeDiff";
import { focusedDiffNavigator } from "../diffNavigator";
const LINES = Array.from({ length: 10 }, (_, i) => `const line${i} = ${i};`);
const input = (path: string) => ({
  kind: "git-merge-diff",
  key: `merge:${path}`,
  data: {
    repo: "/repo",
    path,
    revision: "merge",
    parents: [
      { rev: "left", path },
      { rev: "right", path },
    ],
  },
});
describe("historical merge comparison", () => {
  it("handles Escape when another tab hands the keyboard to the merge comparison", async () => {
    const close = vi.fn();
    const { container } = render(
      <div data-editor-focus="" tabIndex={-1}>
        <GitMergeDiff input={input("a.ts")} onClose={close} />
      </div>,
    );
    await waitFor(() => expect(container.querySelectorAll(".cm-content")).toHaveLength(3));
    container.querySelector<HTMLElement>("[data-editor-focus]")!.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes a tab from the navigator or an unclaimed Escape inside a pane", async () => {
    const close = vi.fn();
    const { container, unmount } = render(<GitMergeDiff input={input("a.ts")} onClose={close} />);
    await waitFor(() => expect(container.querySelectorAll(".cm-content")).toHaveLength(3));
    const pane = container.querySelectorAll(".cm-content")[1]!;
    fireEvent.focus(pane);
    fireEvent.keyDown(pane, { key: "Escape", shiftKey: true });
    fireEvent.keyDown(pane, { key: "Escape", isComposing: true });
    pane.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    fireEvent.keyDown(pane, { key: "Escape" });
    const release = acquirePopup();
    try {
      fireEvent.keyDown(pane, { key: "Escape" });
    } finally {
      release();
    }
    expect(close).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(pane, { key: "Escape" })).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(focusedDiffNavigator()!.close()).toBe(true);
    expect(close).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("shows and highlights both parents and the immutable result without an editable worktree pane", async () => {
    const { container, unmount } = render(
      <GitMergeDiff
        input={{
          kind: "git-merge-diff",
          key: "merge:file",
          data: {
            repo: "/repo",
            path: "a.ts",
            revision: "merge",
            parents: [
              { rev: "left", path: "a.ts" },
              { rev: "right", path: "a.ts" },
            ],
          },
        }}
      />,
    );
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    expect(container.querySelectorAll('.cm-content[contenteditable="false"]')).toHaveLength(3);
    expect(container.querySelectorAll(".cm-diffLine-modified").length).toBeGreaterThanOrEqual(3);
    const pane = container.querySelector(".cm-content")!;
    fireEvent.focus(pane);
    expect(fireEvent.keyDown(pane, { key: "Escape" })).toBe(true);
    expect(focusedDiffNavigator()!.close()).toBe(false);
    unmount();
  });

  it("moves between differences from the toolbar and the diff navigator (F7 / Shift+F7)", async () => {
    const { container, unmount } = render(<GitMergeDiff input={input("long.ts")} />);
    await waitFor(() => expect(container.querySelectorAll(".cm-editor")).toHaveLength(3));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 of 2 differences"));
    const middle = () => {
      const view = EditorView.findFromDOM(container.querySelectorAll<HTMLElement>(".cm-editor")[1]!)!;
      return view.state.doc.lineAt(view.state.selection.main.head).number;
    };
    expect(middle()).toBe(2);
    expect(container.contains(document.activeElement)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Next Difference/ }));
    expect(screen.getByRole("status").textContent).toBe("2 of 2 differences");
    expect(middle()).toBe(8);
    fireEvent.focus(container.querySelector(".cm-content")!);
    act(() => focusedDiffNavigator()!.prev());
    expect(screen.getByRole("status").textContent).toBe("1 of 2 differences");
    expect(middle()).toBe(2);
    unmount();
    expect(focusedDiffNavigator()).toBeNull();
  });
});
