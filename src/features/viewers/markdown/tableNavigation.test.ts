import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeBrackets } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { tabKeymap, tabOut } from "@/editor/core/cm/smartKeys";
import { useProject } from "@/platform/project";
import { tableNavigationKeys } from "./tableNavigation";

let view: EditorView | null = null;
const settings = useProject.getState().settings;
beforeEach(() => useProject.setState({ settings: null }));
afterEach(() => {
  view?.destroy();
  view = null;
  useProject.setState({ settings });
});

/** An editor on `lines` with the caret at `^`, or the text between two `^` selected. */
function open(lines: string[], extensions: Extension = []) {
  view?.destroy();
  const [before, ...rest] = lines.join("\n").split("^");
  const selection = rest.length > 1 ? { anchor: before!.length, head: before!.length + rest[0]!.length } : undefined;
  view = new EditorView({
    state: EditorState.create({
      doc: before! + rest.join(""),
      selection: selection ?? { anchor: before!.length },
      extensions: [tabKeymap, markdownSupport(() => null), history(), tableNavigationKeys, extensions],
    }),
  });
  return view;
}

const press = (v: EditorView, shiftKey = false) =>
  runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Tab", keyCode: 9, shiftKey }), "editor");

/** The lines with the caret as `^`. */
function shown(v: EditorView) {
  const { head } = v.state.selection.main;
  const text = v.state.doc.toString();
  return `${text.slice(0, head)}^${text.slice(head)}`.split("\n");
}

/** The lines after each of `count` presses, starting at `lines`. */
function walk(lines: string[], count: number, shiftKey = false) {
  const v = open(lines);
  return Array.from({ length: count }, () => (press(v, shiftKey), shown(v)));
}

describe("Tab in a Markdown table", () => {
  it("goes to the start of the next cell, past the delimiter row, and out of the last row", () => {
    expect(walk(["| n^ame | b |", "|---|---|", "| 1 | 22 |"], 4)).toEqual([
      ["| name | ^b |", "|---|---|", "| 1 | 22 |"],
      ["| name | b |", "|---|---|", "| ^1 | 22 |"],
      ["| name | b |", "|---|---|", "| 1 | ^22 |"],
      ["| name | b |", "|---|---|", "| 1 | 22 |^"],
    ]);
    expect(walk(["| a | b^ |", "|---|---|"], 1)).toEqual([["| a | b |^", "|---|---|"]]);
  });

  it("goes back to the end of the previous cell with Shift, and stays in the first one", () => {
    const first = ["| name^ | b |", "|---|---|", "| 1 | 22 |"];
    expect(walk(["| name | b |", "|---|---|", "| 1 | 2^2 |"], 4, true)).toEqual([
      ["| name | b |", "|---|---|", "| 1^ | 22 |"],
      ["| name | b^ |", "|---|---|", "| 1 | 22 |"],
      first,
      first,
    ]);
    const nested = ["- item", "  - | a^ | b |", "    |---|---|"];
    expect(walk(nested, 1, true)).toEqual([nested]);
  });

  it("stops in empty cells after their first space", () => {
    expect(walk(["| a^ |   ||", "|---|---|---|"], 2)).toEqual([
      ["| a | ^  ||", "|---|---|---|"],
      ["| a |   |^|", "|---|---|---|"],
    ]);
    expect(walk(["| a |   | c^ |", "|---|---|---|"], 1, true)).toEqual([["| a | ^  | c |", "|---|---|---|"]]);
  });

  it("keeps escaped pipes and pipes in quoted tables apart from the borders", () => {
    expect(walk(["| a^ \\| b | c |", "|---|---|"], 1)[0]![0]).toBe("| a \\| b | ^c |");
    expect(walk(["> | a | b^ |", "> |---|---|", "> | 1 | 2 |"], 1)[0]![2]).toBe("> | ^1 | 2 |");
    expect(walk(["- | a | b^ |", "  |---|---|", "  | 1 | 2 |"], 1)[0]![2]).toBe("  | ^1 | 2 |");
  });

  it("follows rows without outer pipes, short rows and long rows", () => {
    expect(walk(["a^ | b", "--|--", "1", "1 | 2 | 3"], 6).map((lines) => lines.find((l) => l.includes("^")))).toEqual([
      "a | ^b",
      "^1",
      "^1 | 2 | 3",
      "1 | ^2 | 3",
      "1 | 2 | ^3",
      "1 | 2 | 3^",
    ]);
  });

  it("only moves the caret", () => {
    const v = open(["| a^ | b |", "|---|---|"]);
    press(v);
    expect(undo(v)).toBe(false);
  });

  it("leaves a pair typed in the cell first", () => {
    const v = open(["| ^ | b |", "|---|---|"], [closeBrackets(), tabOut]);
    const { head } = v.state.selection.main;
    v.dispatch({ changes: { from: head, insert: "()" }, selection: { anchor: head + 1 }, userEvent: "input.type" });
    press(v);
    expect(shown(v)[0]).toBe("| ()^ | b |");
    press(v);
    expect(shown(v)[0]).toBe("| () | ^b |");
  });

  it("indents as before outside the cells", () => {
    for (const lines of [
      ["te^xt"],
      ["^| a | b |", "|---|---|"],
      ["| a | b |^", "|---|---|"],
      ["| a | b |", "|-^--|---|"],
      ["```", "| a^ | b |", "|---|---|", "```"],
      ["| a | b |", "|---|---|", "", "| a^ | b |"],
    ]) {
      const v = open(lines);
      const before = v.state.doc.length;
      press(v);
      expect(v.state.doc.length, lines.join("\n")).toBeGreaterThan(before);
    }
  });

  it("indents a selection and several carets", () => {
    let v = open(["| ^a^ | b |", "|---|---|"]);
    press(v);
    expect(v.state.doc.line(1).text).toMatch(/^ +\| a \| b \|$/);
    v = open(["| a^ | b |", "|---|---|"], EditorState.allowMultipleSelections.of(true));
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(7)]) });
    press(v);
    expect(v.state.doc.line(1).text).toMatch(/^\| a +\| b +\|$/);
    expect(v.state.doc.line(1).text).not.toBe("| a | b |");
  });

  it("does nothing in a read-only editor or when turned off in Smart Keys", () => {
    const lines = ["| a^ | b |", "|---|---|"];
    const readOnly = open(lines, EditorState.readOnly.of(true));
    expect(press(readOnly)).toBe(false);
    expect(shown(readOnly)).toEqual(lines);
    useProject.setState({ settings: { editor: { smartKeys: { markdownTableNavigation: false } } } as never });
    const off = open(lines);
    press(off);
    expect(off.state.doc.line(1).text).not.toBe("| a | b |");
    expect(press(open(lines), true)).toBe(false);
  });
});
