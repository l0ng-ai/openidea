import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { startNewLine, startNewLineBefore } from "@/editor/core/cm/editing";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { tableNewRow } from "./tableNewRow";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

/** An editor on `lines` with the caret at `^`, or the text between two `^` selected. */
function open(lines: string[], extensions: Extension = []) {
  view?.destroy();
  const [before, ...rest] = lines.join("\n").split("^");
  const anchor = before!.length;
  view = new EditorView({
    state: EditorState.create({
      doc: before! + rest.join(""),
      selection: { anchor, head: anchor + (rest.length > 1 ? rest[0]!.length : 0) },
      extensions: [markdownSupport(() => null), history(), tableNewRow, extensions],
    }),
  });
  return view;
}

/** The lines with the caret as `^`. */
function shown(v: EditorView) {
  const { head } = v.state.selection.main;
  const text = v.state.doc.toString();
  return `${text.slice(0, head)}^${text.slice(head)}`.split("\n");
}

function newLine(lines: string[], extensions: Extension = []) {
  const v = open(lines, extensions);
  startNewLine(v);
  return shown(v);
}

describe("Start New Line in a Markdown table", () => {
  it("adds an empty row below the caret's row, wherever the caret is on it", () => {
    const table = ["| name | b   |", "| ---- | --- |", "| 1    | 2   |", "| 3    | 4   |"];
    const added = [...table.slice(0, 3), "| ^     |     |", table[3]];
    for (const row of ["^| 1    | 2   |", "| 1^    | 2   |", "| 1    | 2^   |", "| 1    | 2   |^", "| ^1^    | 2   |"])
      expect(newLine([table[0]!, table[1]!, row, table[3]!]), row).toEqual(added);
  });

  it("adds the first row from the delimiter row", () => {
    expect(newLine(["| a   |", "| ---^ |", "", "text"])).toEqual(["| a   |", "| --- |", "| ^    |", "", "text"]);
  });

  it("adds a row at the end of the document, one after another", () => {
    const v = open(["| a | b |", "|---|---|", "| 1 | 2 |^"]);
    startNewLine(v);
    startNewLine(v);
    expect(shown(v)).toEqual(["| a | b |", "|---|---|", "| 1 | 2 |", "|   |   |", "| ^  |   |"]);
    undo(v);
    expect(v.state.doc.lines).toBe(4);
    undo(v);
    expect(shown(v)).toEqual(["| a | b |", "|---|---|", "| 1 | 2 |^"]);
  });

  it("takes the columns from the header", () => {
    // An escaped pipe, wide characters, a row that is short and one that is long.
    expect(newLine(["| a \\| b | 名前 |", "|---|---|", "| 1^ |"])[3]).toBe("| ^       |      |");
    expect(newLine(["| a | b |", "|---|---|", "| 1^ | 2 | 3 |"])[3]).toBe("| ^  |   |");
    expect(newLine(["|a|b|", "|-|-|", "|1|2^|"])[3]).toBe("| ^| |");
    // Its tabs end at columns 4 and 8.
    expect(newLine(["|\ta\t|", "|---|", "| 1^ |"])[3]).toBe("| ^      |");
    expect(newLine(["|   | b |", "|---|---|", "| 1 | 2^ |"])[3]).toBe("| ^  |   |");
  });

  it("closes the row in a table without outer pipes", () => {
    expect(newLine(["a | bc", "--|--", "1 | 2^"])[3]).toBe("| ^  |    |");
  });

  it("stays in the quote or the list item", () => {
    expect(newLine(["> | a |", "> |---|", "> | 1^ |"])[3]).toBe("> | ^  |");
    expect(newLine(["- | a |", "  |---|", "  | 1^ |"])[3]).toBe("  | ^  |");
  });

  it("keeps the document's line separator", () => {
    const v = open(["^| a |\r\n|---|\r\n| 1 |"], EditorState.lineSeparator.of("\r\n"));
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    startNewLine(v);
    expect(shown(v)).toEqual(["| a |", "|---|", "| 1 |", "| ^  |"]);
    expect(v.state.doc.lines).toBe(4);
  });

  it("starts an ordinary line in the header and outside a table", () => {
    expect(newLine(["| a^ |", "|---|"])).toEqual(["| a |", "^", "|---|"]);
    expect(newLine(["te^xt"])).toEqual(["text", "^"]);
    expect(newLine(["| a |", "|---|", "^", "text"])).toEqual(["| a |", "|---|", "", "^", "text"]);
    expect(newLine(["```", "| a |", "|---|", "| 1^ |", "```"])[4]).toBe("^");
    // No delimiter row, no table.
    expect(newLine(["| a^ |", "| 1 |"])).toEqual(["| a |", "^", "| 1 |"]);
  });

  it("starts ordinary lines at several carets", () => {
    const v = open(["| a |", "|---|", "| 1^ |", "| 2 |"], EditorState.allowMultipleSelections.of(true));
    const { from } = v.state.doc.line(4);
    v.dispatch({
      selection: EditorSelection.create([v.state.selection.main, EditorSelection.cursor(from + 2)]),
    });
    startNewLine(v);
    expect(v.state.doc.toString()).toBe("| a |\n|---|\n| 1 |\n\n| 2 |\n");
  });

  it("leaves a read-only editor and Start New Line Before Current alone", () => {
    const lines = ["| a |", "|---|", "| 1^ |"];
    expect(newLine(lines, EditorState.readOnly.of(true))).toEqual(lines);
    const v = open(lines);
    startNewLineBefore(v);
    expect(shown(v)).toEqual(["| a |", "|---|", "^", "| 1 |"]);
  });
});
