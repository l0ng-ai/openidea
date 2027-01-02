import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getChunks } from "@codemirror/merge";
import { EditorView } from "@codemirror/view";
import { provideEditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { DiffEditor } from "../DiffEditor";
import { diffInput, withChain, type DiffData } from "../diffInput";
import { focusedDiffNavigator } from "../diffNavigator";
import { loadDiffOptions, saveDiffOptions } from "../diffOptions";

const openInput = vi.fn(async (_input: { data: unknown }) => undefined);
provideEditorService({ openInput, openFile: vi.fn() } as never);

/** Twelve lines, without `skip` and with `edited` changed. */
const text = (skip: number[] = [], edited: number[] = []) =>
  Array.from({ length: 12 }, (_, i) => i + 1)
    .filter((n) => !skip.includes(n))
    .map((n) => (edited.includes(n) ? `edited line ${n}` : `line ${n}`))
    .join("\n");

const PREVIOUS_FILE = "Press again to go to the previous file";

/** Shows a diff of `before` and `after`, the second of two files, with the caret at `caret`. */
async function open(before: string, after: string, caret: readonly [number, number], side: "left" | "right" = "right") {
  const files = ["/p/a.ts", "/p/b.ts"].map((path): DiffData => ({
    path,
    left: { type: "text", text: before, label: "Before" },
    right: { type: "text", text: after, label: "After" },
  }));
  const { container } = render(<DiffEditor input={diffInput(withChain(files, 1))} />);
  let view!: EditorView;
  await waitFor(() => {
    const editors = [...container.querySelectorAll<HTMLElement>(".cm-editor")];
    view = EditorView.findFromDOM(editors[side === "left" ? 0 : editors.length - 1]!)!;
    expect(getChunks(view.state)?.chunks.length).toBeGreaterThan(0);
  });
  act(() => {
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(caret[0]).from + caret[1] } });
  });
  return view;
}
const caretLine = (view: EditorView) => view.state.doc.lineAt(view.state.selection.main.head).number;
const previous = () => act(() => focusedDiffNavigator()!.prev());

describe("Previous Difference", () => {
  beforeEach(() => {
    localStorage.clear();
    saveDiffOptions({ ...loadDiffOptions(), mode: "split", collapse: false });
    useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
    openInput.mockClear();
  });

  it.each([
    ["split", "left"],
    ["split", "right"],
    ["unified", "right"],
  ] as const)("leaves a file from inside its only change (%s, %s pane)", async (mode, side) => {
    saveDiffOptions({ ...loadDiffOptions(), mode });
    const view = await open(text(), text([], [5, 6]), [6, 4], side);
    previous();
    expect(caretLine(view)).toBe(6);
    expect(screen.getByText(PREVIOUS_FILE)).toBeInTheDocument();
    expect(openInput).not.toHaveBeenCalled();
    previous();
    await waitFor(() => expect(openInput).toHaveBeenCalledOnce());
    expect(openInput.mock.calls[0]![0].data).toMatchObject({ path: "/p/a.ts", reveal: "last" });
  });

  it.each([
    { at: "inside the first of two changes", after: text([], [3, 9]), caret: [3, 4], to: null },
    { at: "at the end of the first of two changes", after: text([], [3, 4, 9]), caret: [4, 13], to: null },
    { at: "inside the second change", after: text([], [3, 9]), caret: [9, 4], to: 3 },
    { at: "inside the second of two close changes", after: text([], [5, 7]), caret: [7, 6], to: 5 },
    { at: "on the first unchanged line", after: text([], [5, 6]), caret: [7, 0], to: 5 },
    { at: "inside the first unchanged line", after: text([], [5, 6]), caret: [7, 3], to: 5 },
    { at: "inside the line after a deletion", after: text([5, 6]), caret: [5, 4], to: null },
    { at: "on the second line after a deletion", after: text([5, 6]), caret: [6, 0], to: 5 },
    { at: "before the first change", after: text([], [5]), caret: [2, 0], to: null },
  ] as const)("goes back from a caret $at", async ({ after, caret, to }) => {
    const view = await open(text(), after, caret);
    previous();
    expect(caretLine(view)).toBe(to ?? caret[0]);
    expect(screen.queryByText(PREVIOUS_FILE) !== null).toBe(to === null);
  });
});

it.each(["left", "right"] as const)("Next Difference stops at lines added at the end (%s pane)", async (side) => {
  localStorage.clear();
  saveDiffOptions({ ...loadDiffOptions(), mode: "split", collapse: false });
  const view = await open(text(), `${text()}\nadded`, [1, 0], side);
  act(() => focusedDiffNavigator()!.next());
  expect(caretLine(view)).toBe(side === "left" ? 12 : 13);
  act(() => focusedDiffNavigator()!.next());
  expect(caretLine(view)).toBe(side === "left" ? 12 : 13);
});
