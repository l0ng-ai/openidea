import { act, fireEvent, render, screen } from "@testing-library/react";
import { codeFolding, foldEffect, foldedRanges } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { changeLane } from "@/editor/core/cm/lanes";
import type { FileCoverage } from "@/platform/ipc";
import { CoveragePopup } from "./CoveragePopup";
import { adjacentCoverageMark, coverageGutter, stepCoverageMark, useCoveragePopup } from "./gutter";
import { addSuite, resetCoverage, setCoverageVisible } from "./store";

const PATH = "/p/a.ts";
type Line = FileCoverage["lines"][number];
const line = (n: number, hits: number, covered = 0, total = 0): Line => ({
  line: n,
  hits,
  branchesCovered: covered,
  branchesTotal: total,
});

/** Lines 1-9: covered 1-2, none 3, uncovered 4-5, partly covered 6, none 7, covered 8-9. */
const LINES = [line(0, 5), line(1, 5), line(3, 0), line(4, 0, 0, 2), line(5, 3, 1, 2), line(7, 1), line(8, 1)];
const DOC = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join("\n");

const show = (lines: Line[]) =>
  addSuite("tests", {
    runner: "t",
    hasBranches: true,
    files: [{ path: PATH, lines, linesTotal: 0, linesCovered: 0, branchesTotal: 0, branchesCovered: 0 }],
  });

let view: EditorView;
async function open(lines = LINES, doc = DOC) {
  show(lines);
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [changeLane, codeFolding(), coverageGutter({ path: PATH } as Parameters<typeof coverageGutter>[0])],
    }),
  });
  await Promise.resolve();
}
const at = (n: number) => view.state.doc.line(n).from;
const lineOf = (pos: number | undefined) => (pos === undefined ? undefined : view.state.doc.lineAt(pos).number);
const next = (n: number) => lineOf(adjacentCoverageMark(view.state, 1, at(n))?.from);
const previous = (n: number) => lineOf(adjacentCoverageMark(view.state, -1, at(n))?.from);
const caretLine = () => lineOf(view.state.selection.main.head);

afterEach(() => {
  act(() => {
    view.destroy();
    resetCoverage();
  });
});

describe("Next / Previous Coverage Mark", () => {
  it("goes to the nearest line covered differently", async () => {
    await open();
    expect([1, 2, 4, 5, 6].map(next)).toEqual([4, 4, 6, 6, 8]);
    expect([9, 8, 6, 5, 4].map(previous)).toEqual([6, 6, 5, 2, 2]);
  });

  it("goes to the nearest mark from a line without coverage", async () => {
    await open();
    expect([next(3), previous(3), next(7), previous(7)]).toEqual([4, 2, 8, 6]);
  });

  it("goes on from the other end of the file", async () => {
    await open();
    expect(next(9)).toBe(4);
    expect(previous(1)).toBe(6);
    await act(async () => view.destroy());
    await open([line(0, 0), line(2, 1), line(4, 0)]);
    expect([next(5), previous(1), next(9)]).toEqual([3, 3, 1]);
  });

  it("stays when every line is covered alike or the file has no coverage", async () => {
    await open([line(0, 1), line(4, 2)]);
    expect([next(1), previous(1)]).toEqual([undefined, undefined]);
    stepCoverageMark(view, 1);
    expect(caretLine()).toBe(1);
    act(() => setCoverageVisible(false));
    expect(next(2)).toBeUndefined();
  });

  it("follows edits, also when two marks end up on one line", async () => {
    await open();
    view.dispatch({ changes: { from: view.state.doc.line(1).to, insert: "\nnew" } });
    expect([next(1), next(2), previous(5)]).toEqual([5, 3, 3]);
    // Joins the last covered line and the first uncovered one.
    view.dispatch({ changes: { from: view.state.doc.line(3).to, to: at(5) } });
    expect([next(1), next(3), previous(4)]).toEqual([4, 4, 3]);
  });

  it("unfolds the code it goes to", async () => {
    await open();
    view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(3).to, to: view.state.doc.line(6).to }) });
    stepCoverageMark(view, 1);
    expect(view.hasFocus).toBe(true);
    expect(caretLine()).toBe(4);
    expect(foldedRanges(view.state).size).toBe(0);
  });
});

describe("the popup of a coverage stripe", () => {
  beforeEach(() => void vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0)));
  afterEach(() => void vi.unstubAllGlobals());

  const click = (n: number, init: MouseEventInit = {}) => {
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(at(n)));
    const bar = view.dom.querySelector(".cm-openidea-laneBar")!;
    return fireEvent.mouseDown(bar, { button: 0, ...init });
  };
  const button = (name: string) => screen.getByRole("button", { name });

  it("shows the counts and steps through the marks", async () => {
    await open();
    render(<CoveragePopup />);
    click(5);
    expect(screen.getByText("Not covered, 0/2 branches covered")).toBeInTheDocument();
    fireEvent.click(button("Next Partially Covered"));
    expect(caretLine()).toBe(6);
    expect(screen.getByText("Hits: 3, 1/2 branches covered")).toBeInTheDocument();
    fireEvent.click(button("Previous Uncovered"));
    expect(caretLine()).toBe(5);
  });

  it("follows the actions, which start at its line while it is open", async () => {
    await open();
    render(<CoveragePopup />);
    click(5);
    act(() => stepCoverageMark(view, 1));
    expect(caretLine()).toBe(6);
    expect(screen.getByText("Hits: 3, 1/2 branches covered")).toBeInTheDocument();
  });

  it("closes when its tab is no longer shown", async () => {
    await open();
    render(<CoveragePopup />);
    const handle = { view, ctx: { path: PATH } } as TextEditorHandle;
    const other = { ...handle, view: {} } as TextEditorHandle;
    act(() => [handle, other].forEach(_addEditor));
    click(5);
    act(() => _removeEditor(other));
    expect(useCoveragePopup.getState().target).not.toBeNull();
    act(() => _removeEditor(handle));
    expect(useCoveragePopup.getState().target).toBeNull();
  });

  it("disables both directions when every line is covered alike", async () => {
    await open([line(0, 1), line(1, 1)]);
    render(<CoveragePopup />);
    click(1);
    expect(screen.getByText("Hits: 1")).toBeInTheDocument();
    expect(button("Next Coverage Mark")).toBeDisabled();
    expect(button("Previous Coverage Mark")).toBeDisabled();
  });

  it("closes on Escape, an edit, hidden coverage and a closed editor", async () => {
    await open();
    render(<CoveragePopup />);
    const opened = () => screen.queryByRole("button", { name: "Next Partially Covered" }) !== null;
    const reopen = () => {
      click(5);
      expect(opened()).toBe(true);
    };
    reopen();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(opened()).toBe(false);
    expect(view.hasFocus).toBe(true);
    reopen();
    act(() => view.dispatch({ changes: { from: 0, insert: "x" } }));
    expect(opened()).toBe(false);
    reopen();
    act(() => setCoverageVisible(false));
    expect(opened()).toBe(false);
    act(() => setCoverageVisible(true));
    reopen();
    act(() => view.destroy());
    expect(opened()).toBe(false);
  });

  it("leaves other clicks alone", async () => {
    await open();
    click(3);
    click(5, { button: 2 });
    click(5, { metaKey: true });
    fireEvent.mouseDown(view.dom.querySelector(".cm-openidea-lane")!);
    expect(useCoveragePopup.getState().target).toBeNull();
  });
});
