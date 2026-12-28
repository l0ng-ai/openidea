import { afterEach, describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { closePopup, useLspPopup } from "@/editor/lsp/popupStore";
import { reformatTableIntentions } from "./reformatTable";
import { tableEditIntentions } from "./tableEdits";

const LEFT = "Insert column to the left";
const RIGHT = "Insert column to the right";
const ALIGN = "Set column alignment";
const MOVE_LEFT = "Move column left";
const MOVE_RIGHT = "Move column right";
const COLUMN = "Remove column";
const ABOVE = "Insert row above";
const BELOW = "Insert row below";
const UP = "Move row up";
const DOWN = "Move row down";
const ROW = "Remove row";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  closePopup();
});

/** An editor on `lines` with the caret at `^`. */
function open(lines: string[], extensions: Extension = []) {
  view?.destroy();
  const text = lines.join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("^", ""),
      selection: { anchor: text.indexOf("^") },
      extensions: [markdownSupport(() => null), history(), extensions],
    }),
  });
  return view;
}

const offered = (lines: string[], extensions?: Extension) =>
  tableEditIntentions(open(lines, extensions)).map((i) => i.label);

/** The lines after the action, with the caret as `^`. */
function apply(label: string, ...lines: string[]) {
  const v = open(lines);
  run(v, label);
  return result(v);
}

function run(v: EditorView, label: string) {
  void tableEditIntentions(v)
    .find((i) => i.label === label)!
    .run();
}

/** The rows of the alignment chooser. */
function alignments() {
  const { popup } = useLspPopup.getState();
  return popup?.kind === "list" ? popup.items : [];
}

/** The lines after choosing `label` for the alignment. */
function align(label: string, ...lines: string[]) {
  const v = open(lines);
  run(v, ALIGN);
  void alignments()
    .find((item) => item.label === label)!
    .run();
  return result(v);
}

function result(v: EditorView) {
  const { head } = v.state.selection.main;
  const text = v.state.doc.toString();
  return `${text.slice(0, head)}^${text.slice(head)}`.split("\n");
}

describe("Markdown table edits", () => {
  it("inserts an empty column on either side and keeps the caret in its cell", () => {
    const lines = ["| a   |   b |", "| :-- | --: |", "| 1^   |   2 |"];
    expect(apply(LEFT, ...lines)).toEqual(["|     | a   |   b |", "| --- | :-- | --: |", "|     | 1^   |   2 |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(apply(RIGHT, ...lines)).toEqual(["| a   |     |   b |", "| :-- | --- | --: |", "| 1^   |     |   2 |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
  });

  it("keeps a caret next to a pipe in its cell", () => {
    expect(apply(LEFT, "|a|^b|", "|-|-|")).toEqual(["|a|     |^b|", "|-| --- |-|"]);
    expect(apply(RIGHT, "|a|b^|", "|-|-|")).toEqual(["|a|b^|     |", "|-|-| --- |"]);
  });

  it("removes a column and leaves the caret in the next cell, or the previous one from the last", () => {
    const [head, line] = ["|a|b|c|", "|:-|:-:|-:|"];
    expect(apply(COLUMN, head, line, "|^1|2|3|")).toEqual(["|b|c|", "|:-:|-:|", "|^2|3|"]);
    expect(apply(COLUMN, head, line, "|1|2^|3|")).toEqual(["|a|c|", "|:-|-:|", "|1|^3|"]);
    expect(apply(COLUMN, head, line, "|1|2|^3|")).toEqual(["|a|b|", "|:-|:-:|", "|1|2^|"]);
  });

  it("works from the header and the delimiter row", () => {
    expect(apply(COLUMN, "|^a|b|", "|-|-|", "|1|2|")).toEqual(["|^b|", "|-|", "|2|"]);
    expect(apply(COLUMN, "|a|b|", "|-|^-|", "|1|2|")).toEqual(["|a|", "|-^|", "|1|"]);
  });

  it("changes short and long rows without moving a value to another column", () => {
    const lines = ["|a|b^|c|", "|-|-|-|", "|1|", "|1|2|", "|1|2|3|4|", "||"];
    expect(apply(LEFT, ...lines).slice(2)).toEqual(["|1|     |", "|1|     |2|", "|1|     |2|3|4|", "||     |"]);
    expect(apply(RIGHT, ...lines).slice(2)).toEqual(["|1|", "|1|2|     |", "|1|2|     |3|4|", "||"]);
    expect(apply(COLUMN, ...lines).slice(2)).toEqual(["|1|", "|1|", "|1|3|4|", "||"]);
    expect(apply(COLUMN, "|^a|b|", "|-|-|", "|1|", "|1|2|").slice(2)).toEqual(["| |", "|2|"]);
  });

  it("finds columns where Markdown does: not at an escaped pipe, but inside code", () => {
    expect(apply(COLUMN, "|a|b|", "|-|-|", "|x\\|^y|z|")[2]).toBe("|^z|");
    expect(apply(COLUMN, "|a|b|", "|-|-|", "|`r|^s`|")[2]).toBe("|`r^|");
  });

  it("removes a row with the caret in the same place of the next one, or the one above", () => {
    const table = ["|a|b|", "|-|-|"];
    expect(apply(ROW, ...table, "|1|^2|", "|3|4|", "", "text")).toEqual([...table, "|3|^4|", "", "text"]);
    expect(apply(ROW, ...table, "|1|2|", "|3|4^|", "", "text")).toEqual([...table, "|1|2^|", "", "text"]);
    expect(apply(ROW, ...table, "|long|row^|")).toEqual(["|a|b|", "|-|-|^"]);
    expect(apply(ROW, "a|b", "-|-", "^1|2", "3|4")).toEqual(["a|b", "-|-", "^3|4"]);
  });

  it("inserts an empty row as wide as the header and keeps the caret in its cell", () => {
    const [head, line, empty] = ["| name | b   |", "| ---- | :-: |", "|      |     |"];
    for (const row of ["| 1    | ^2   |", "^| 1    | 2   |", "| 1    | 2   |^"]) {
      expect(apply(ABOVE, head, line, row, "", "text")).toEqual([head, line, empty, row, "", "text"]);
      expect(apply(BELOW, head, line, row, "", "text")).toEqual([head, line, row, empty, "", "text"]);
      expect(apply(BELOW, head, line, row)).toEqual([head, line, row, empty]);
    }
  });

  it("inserts the first row from the header and the delimiter row", () => {
    expect(apply(BELOW, "|a^|", "|-|", "|1|")).toEqual(["|a^|", "|-|", "| |", "|1|"]);
    expect(apply(BELOW, "|a|", "|-|^")).toEqual(["|a|", "|-|^", "| |"]);
    expect(offered(["|^a|", "|-|", "|1|"])).not.toContain(ABOVE);
    expect(offered(["|a|", "|^-|", "|1|"])).not.toContain(ABOVE);
  });

  it("moves a row with the caret in it, short and long rows as they are", () => {
    const table = ["|a|b|", "|-|-|"];
    for (const row of ["^|long|2|", "|lo^ng|2|", "|long|2|^", "|1^|", "|1|2|3^|"]) {
      expect(apply(DOWN, ...table, row, "|3|4|", "|5|6|")).toEqual([...table, "|3|4|", row, "|5|6|"]);
      expect(apply(DOWN, ...table, row, "|3|4|")).toEqual([...table, "|3|4|", row]);
      expect(apply(UP, ...table, "|3|4|", row, "|5|6|")).toEqual([...table, row, "|3|4|", "|5|6|"]);
      expect(apply(UP, ...table, "|3|4|", row)).toEqual([...table, row, "|3|4|"]);
    }
  });

  it("moves no row past the header or the end of the table", () => {
    const table = ["|a|b|", "|-|-|"];
    expect(offered([...table, "|^1|2|", "|3|4|"])).not.toContain(UP);
    expect(offered([...table, "|1|2|", "|^3|4|", "", "text"])).not.toContain(DOWN);
    expect(offered([...table, "|1|2|", "|^3|4|", "    x = p | q"])).not.toContain(DOWN);
    for (const lines of [
      ["|^a|b|", "|-|-|"],
      ["|a|b|", "|^-|-|"],
    ]) {
      const labels = offered([...lines, "|1|2|", "|3|4|"]);
      expect(labels).not.toContain(UP);
      expect(labels).not.toContain(DOWN);
    }
  });

  it("keeps the selected text of a moved row selected", () => {
    for (const label of [UP, DOWN]) {
      const v = open(["|a|", "|-|", "|1|", "|^word|", "|2|"]);
      const { head } = v.state.selection.main;
      v.dispatch({ selection: { anchor: head + 4, head } });
      run(v, label);
      const { from, to, anchor } = v.state.selection.main;
      expect(v.state.sliceDoc(from, to)).toBe("word");
      expect(anchor).toBe(to);
    }
  });

  it("doesn't put the caret inside an emoji or a combined character", () => {
    const table = ["|a|b|", "|-|-|"];
    for (const text of ["🚀", "e\u0301", "👩‍💻"]) {
      expect(apply(ROW, ...table, "|a^bc|", `|${text}x|`).at(-1)).toBe(`|^${text}x|`);
    }
    expect(apply(ROW, ...table, "^|1|2|", "|3|4|").at(-1)).toBe("^|3|4|");
  });

  it("works with a selection in one cell or row only", () => {
    const labels = (anchor: number, head: number) => {
      const v = open(["^|a|b|", "|-|-|", "|1|2|", "|3|4|"]);
      v.dispatch({ selection: { anchor, head } });
      return tableEditIntentions(v).map((i) => i.label);
    };
    expect(labels(13, 14)).toEqual([ALIGN, LEFT, RIGHT, MOVE_RIGHT, COLUMN, ABOVE, BELOW, DOWN, ROW]);
    expect(labels(14, 13)).toEqual([ALIGN, LEFT, RIGHT, MOVE_RIGHT, COLUMN, ABOVE, BELOW, DOWN, ROW]);
    // Two cells, then the whole line with its line break, then two rows from either end.
    expect(labels(13, 16)).toEqual([ABOVE, BELOW, DOWN, ROW]);
    expect(labels(12, 18)).toEqual([]);
    expect(labels(13, 19)).toEqual([]);
    expect(labels(19, 13)).toEqual([]);
  });

  it("keeps the markers of quotes and lists", () => {
    const quote = ["> |a|b|", "> |-|-|", "> |1|^2|", "> |3|4|"];
    expect(apply(COLUMN, ...quote)).toEqual(["> |a|", "> |-|", "> |1^|", "> |3|"]);
    expect(apply(ROW, ...quote)).toEqual(["> |a|b|", "> |-|-|", "> |3|^4|"]);
    expect(apply(ABOVE, ...quote)).toEqual([quote[0], quote[1], "> | | |", quote[2], quote[3]]);
    expect(apply(BELOW, ...quote)).toEqual([quote[0], quote[1], quote[2], "> | | |", quote[3]]);
    expect(apply(DOWN, ...quote)).toEqual([quote[0], quote[1], quote[3], quote[2]]);
    expect(apply(UP, "> |a|", "> |-|", "> |1|", ">|^2|")).toEqual(["> |a|", "> |-|", "> |^2|", ">|1|"]);
    expect(apply(BELOW, "- |^a|", "  |-|", "  |1|")).toEqual(["- |^a|", "  |-|", "  | |", "  |1|"]);
    expect(apply(LEFT, "- |^a|", "  |-|", "  |1|")).toEqual(["- |     |^a|", "  | --- |-|", "  |     |1|"]);
  });

  it("changes only the table when text follows it without a blank line", () => {
    const code = "    x = p | q";
    expect(apply(COLUMN, "|a|^b|", "|-|-|", "|1|2|", code)).toEqual(["|a^|", "|-|", "|1|", code]);
    expect(apply(ROW, "|a|b|", "|-|-|", "|1|^2|", code)).toEqual(["|a|b|", "|-|^-|", code]);
    expect(offered(["|a|b|", "|-|-|", "    x = p ^| q"])).toEqual([]);
  });

  it("is offered only where it applies", () => {
    expect(offered(["|a|b|", "|-|-|", "|^1|2|"])).toEqual([ALIGN, LEFT, RIGHT, MOVE_RIGHT, COLUMN, ABOVE, BELOW, ROW]);
    expect(offered(["|a|b|", "|-|-|", "|1|^2|"])).toEqual([ALIGN, LEFT, RIGHT, MOVE_LEFT, COLUMN, ABOVE, BELOW, ROW]);
    expect(offered(["|a|b|c|", "|-|-|-|", "|1|^2|3|"])).toEqual([
      ALIGN,
      LEFT,
      RIGHT,
      MOVE_LEFT,
      MOVE_RIGHT,
      COLUMN,
      ABOVE,
      BELOW,
      ROW,
    ]);
    expect(offered(["|^a|b|", "|-|-|", "|1|2|"])).toEqual([ALIGN, LEFT, RIGHT, MOVE_RIGHT, COLUMN, BELOW]);
    // The last column stays.
    expect(offered(["|a|", "|-|", "|^1|"])).toEqual([ALIGN, LEFT, RIGHT, ABOVE, BELOW, ROW]);
    // Outside the outer pipes and past the last column there is no column.
    expect(offered(["|a|b|", "|-|-|", "^|1|2|"])).toEqual([ABOVE, BELOW, ROW]);
    expect(offered(["|a|b|", "|-|-|", "|1|2|^"])).toEqual([ABOVE, BELOW, ROW]);
    expect(offered(["|a|b|", "|-|-|", "|1|2|^3|"])).toEqual([ABOVE, BELOW, ROW]);
    // Without the outer pipes, Reformat table comes first.
    expect(offered(["a|b", "-|-", "^1|2"])).toEqual([ABOVE, BELOW, ROW]);
    expect(offered(["|a|b|", "|-|-|", "|^1|2|", "3|4"])).toEqual([ABOVE, BELOW, DOWN, ROW]);
    expect(offered(["^text", "", "|a|b|", "|-|-|"])).toEqual([]);
    expect(offered(["```", "|^a|b|", "|-|-|", "```"])).toEqual([]);
    expect(offered(["|a|b|", "|-|-|", "|^1|2|"], EditorState.readOnly.of(true))).toEqual([]);
  });

  it("moves a column with its alignment and keeps the caret in its cell", () => {
    const lines = ["| a   |   b |  c  |", "| :-- | --: | :-: |", "| 1   |  ^ 2 |  3  |"];
    expect(apply(MOVE_LEFT, ...lines)).toEqual(["|   b | a   |  c  |", "| --: | :-- | :-: |", "|  ^ 2 | 1   |  3  |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(apply(MOVE_RIGHT, ...lines)).toEqual(["| a   |  c  |   b |", "| :-- | :-: | --: |", "| 1   |  3  |  ^ 2 |"]);
    expect(reformatTableIntentions(view!)).toEqual([]);
  });

  it("moves a column from the header, the delimiter row and next to a pipe", () => {
    expect(apply(MOVE_RIGHT, "|^a|b|", "|:-|-:|", "|1|2|")).toEqual(["|b|^a|", "|-:|:-|", "|2|1|"]);
    expect(apply(MOVE_RIGHT, "|a^|b|", "|:-|-:|", "|1|2|")).toEqual(["|b|a^|", "|-:|:-|", "|2|1|"]);
    expect(apply(MOVE_LEFT, "|a|b|", "|:-|^-:|", "|1|2|")).toEqual(["|b|a|", "|^-:|:-|", "|2|1|"]);
    expect(apply(MOVE_LEFT, "|a|b^|", "|:-|-:|", "|1|2|")).toEqual(["|b^|a|", "|-:|:-|", "|2|1|"]);
  });

  it("moves the values of short and long rows to the right column", () => {
    const rows = ["|1|", "|1|2|", "|1|2|3|4|", "||", "|x\\|y|`p|q`|"];
    const moved = ["| |1|", "|2|1|", "|2|1|3|4|", "||", "|`p|x\\|y|q`|"];
    expect(apply(MOVE_RIGHT, "|^a|b|c|", "|-|-|-|", ...rows).slice(2)).toEqual(moved);
    expect(apply(MOVE_LEFT, "|a|^b|c|", "|-|-|-|", ...rows).slice(2)).toEqual(moved);
    expect(apply(MOVE_RIGHT, "|a|b|c|", "|-|-|-|", "|1|2^|")).toEqual(["|a|c|b|", "|-|-|-|", "|1| |2^|"]);
    // A blank last cell stays, unless the caret is in it.
    expect(apply(MOVE_RIGHT, "|a|b|c|", "|-|-|-|", "|1| ^|", "|1| |")).toEqual([
      "|a|c|b|",
      "|-|-|-|",
      "|1| | ^|",
      "|1| |",
    ]);
    expect(apply(MOVE_LEFT, "> |a|^b|", "> |-|:-:|", "> |1|2|")).toEqual(["> |^b|a|", "> |:-:|-|", "> |2|1|"]);
  });

  it("aligns a column, delimiter row and padding together", () => {
    const lines = ["| long | value |", "| ---- | ----- |", "| 1    | 2^     |", "|      |       |"];
    const last = lines[3];
    expect(align("Align right", ...lines)).toEqual(["| long | value |", "| ---- | ----: |", "| 1    |     2^ |", last]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(align("Align center", ...lines)).toEqual([
      "| long | value |",
      "| ---- | :---: |",
      "| 1    |   2^   |",
      last,
    ]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(align("Align left", ...lines)).toEqual(["| long | value |", "| ---- | :---- |", "| 1    | 2^     |", last]);
    expect(reformatTableIntentions(view!)).toEqual([]);
    expect(align("Align left", "| b   |", "| --: |", "|  ^ 1 |")).toEqual(["| b   |", "| :-- |", "|^ 1   |"]);
  });

  it("aligns a table that isn't formatted without spacing it out", () => {
    const table = ["|a|b|", "|-|-|", "|^1| 2 |3|", "|1|"];
    expect(align("Align center", ...table)).toEqual(["|a|b|", "|:-:|-|", "|^1| 2 |3|", "|1|"]);
    expect(align("Align right", ...table)[1]).toBe("|-:|-|");
    expect(align("Align left", ...table)[1]).toBe("|:-|-|");
    expect(align("Align right", "|a|", "|:-:|", "|^1|")[1]).toBe("|--:|");
    expect(align("Align center", "| id |", "| -- |", "| ^1  |")).toEqual(["| id |", "| :-: |", "| ^1  |"]);
    expect(align("Align right", "|a|b|", "|-|-|", "|1|^b|", "|1|").slice(1)).toEqual(["|-|-:|", "|1|^b|", "|1|"]);
  });

  it("offers the alignments the column doesn't have", () => {
    const labels = (delimiter: string) => {
      run(open(["|a|", `|${delimiter}|`, "|^1|"]), ALIGN);
      return alignments().map((item) => item.label);
    };
    expect(labels("---")).toEqual(["Align left", "Align center", "Align right"]);
    expect(labels(":--")).toEqual(["Align center", "Align right"]);
    expect(labels(":-:")).toEqual(["Align left", "Align right"]);
    expect(labels("--:")).toEqual(["Align left", "Align center"]);
  });

  it("undoes an alignment in one step", () => {
    const lines = ["| long |", "| ---- |", "| 1^    |"];
    align("Align right", ...lines);
    undo(view!);
    expect(view!.state.doc.toString()).toBe("| long |\n| ---- |\n| 1    |");
  });

  it("is undone in one step", () => {
    for (const label of [LEFT, RIGHT, MOVE_RIGHT, COLUMN, ABOVE, BELOW, DOWN, ROW]) {
      apply(label, "|a|b|", "|-|-|", "|^1|2|", "|3|4|");
      undo(view!);
      expect(view!.state.doc.toString()).toBe("|a|b|\n|-|-|\n|1|2|\n|3|4|");
    }
  });

  it("edits the table as it is when the action runs", () => {
    const v = open(["|a|b|", "|-|-|", "|^1|2|"]);
    const remove = tableEditIntentions(v).find((i) => i.label === COLUMN)!;
    v.dispatch({ changes: { from: 1, insert: "long " } });
    void remove.run();
    expect(v.state.doc.toString()).toBe("|b|\n|-|\n|2|");
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "text" } });
    void remove.run();
    expect(v.state.doc.toString()).toBe("text");
  });
});
